import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AppHost, HostError } from '../src/host/app-host.ts';
import { HostError as ClassifierHostError } from '../src/host/host-error.ts';
import { AgentInstaller, type CommandRunner } from '../src/core/agents/agent-installer.ts';
import { platformFor, runtimePaths } from '../src/core/agents/runtime.ts';
import { runHeadlessSmoke } from '../src/host/main.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import type { TrustedDevice } from '../src/contracts/domain.ts';
import type { AgentAdapter, AgentReply } from '../src/core/adapters/agent-adapter.ts';

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'looma-host-')), 'state.sqlite');
}

test('HostError re-exported from the composition root is the classifier class', () => {
  assert.equal(HostError, ClassifierHostError);
});

test('M2: dispatch implements the typed IPC contract', async () => {
  const h = new AppHost();
  const info = await h.dispatch(IPC_CHANNELS.appInfo, undefined) as { name: string; localOnly: boolean };
  assert.equal(info.localOnly, true);
  const created = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'writes' }) as { id: string };
  assert.ok(created.id);
  const list = await h.dispatch(IPC_CHANNELS.agentList, undefined) as unknown[];
  assert.equal(list.length, 1);
  await assert.rejects(
    () => h.dispatch('not-a-channel' as never, {} as never),
    HostError,
  );
  h.close();
});

test('M2: full workflow through dispatch (agent → group → round → usage)', async () => {
  const h = new AppHost();
  const ids: string[] = [];
  for (const name of ['A', 'B', 'C']) {
    const a = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: name, persona: name }) as { id: string };
    ids.push(a.id);
  }
  const g = await h.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: ids }) as { id: string };
  const r = await h.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'e1', body: 'Ship it',
  }) as { messages: unknown[]; reason: string };
  assert.equal(r.messages.length, 4);
  assert.equal(r.reason, 'completed');
  const history = await h.dispatch(IPC_CHANNELS.groupHistory, { groupId: g.id }) as unknown[];
  assert.equal(history.length, 4);
  const usage = await h.dispatch(IPC_CHANNELS.usageSummary, undefined) as { total: { tokensIn: number } };
  assert.ok(usage.total.tokensIn > 0);
  h.close();
});

test('activity: dispatch reports who is mid-turn, and clears once the round ends', async () => {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const gated: AgentAdapter = {
    id: 'gated',
    capabilities: () => [],
    cancel: () => {},
    invoke: async (invocation): Promise<AgentReply> => {
      enter();
      await gate;
      return {
        body: `from ${invocation.agentId}`,
        blocked: false,
        usage: { tokensIn: 1, tokensOut: 1, cost: 0 },
      };
    },
  };
  const h = new AppHost({ adapter: gated });
  const ids: string[] = [];
  for (const name of ['A', 'B']) {
    const a = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: name, persona: name }) as { id: string };
    ids.push(a.id);
  }
  const g = await h.dispatch(IPC_CHANNELS.groupCreate, { title: 'Live', agentIds: ids }) as { id: string };

  const round = h.dispatch(IPC_CHANNELS.groupRunRound, { groupId: g.id, eventId: 'e1', body: 'Go' });
  await entered;
  const during = await h.dispatch(IPC_CHANNELS.agentActivity, undefined) as { active: string[] };
  assert.deepEqual(during.active, [ids[0]], 'the first speaker is reported while its call is open');

  release();
  await round;
  const after = await h.dispatch(IPC_CHANNELS.agentActivity, undefined) as { active: string[] };
  assert.deepEqual(after.active, [], 'no agent stays reported after the round returns');
  h.close();
});

test('M2: save → close → reopen → restore keeps state', async () => {
  const path = tempDb();
  const h1 = new AppHost({ dbPath: path });
  const ids: string[] = [];
  for (const name of ['A', 'B', 'C']) {
    const a = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: name, persona: name }) as { id: string };
    ids.push(a.id);
  }
  const g = await h1.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: ids }) as { id: string };
  await h1.dispatch(IPC_CHANNELS.groupRunRound, { groupId: g.id, eventId: 'e1', body: 'Ship it' });
  await h1.dispatch(IPC_CHANNELS.memoryWrite, { text: 'Deploy window is Tuesday', scope: 'long-term' });
  // Mutations already persisted incrementally, so an explicit save() may legitimately
  // write nothing. What matters is that the rows are on disk.
  h1.save();
  assert.equal(h1.db.count('agents'), 3, 'agents are on disk before close');
  assert.equal(h1.db.count('messages'), 4, 'messages are on disk before close');
  assert.equal(h1.db.count('memory_records'), 1, 'memory is on disk before close');
  h1.close();

  const h2 = new AppHost({ dbPath: path });
  const restored = h2.restore();
  assert.ok(restored > 0);
  assert.equal(h2.roster.list().length, 3);
  assert.equal(h2.engine.history(g.id).length, 4);
  assert.equal(h2.memory.list().length, 1);
  // Idempotency keys survive restore.
  const replay = await h2.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'e1', body: 'different',
  }) as { messages: unknown[]; reason: string; replayed?: boolean };
  assert.equal(replay.messages.length, 4, 'the restored replay returns the original human prompt and replies');
  assert.equal(replay.reason, 'completed');
  assert.equal(replay.replayed, true);
  h2.close();
  rmSync(path, { force: true });
});

test('host: restore adopts every device row so the first save prunes invalid and duplicate records', async () => {
  const path = tempDb();
  const h = new AppHost({ dbPath: path, clock: () => 1_000_000 });
  try {
    const keyA = generateIdentity(() => 0).publicKey;
    const keyB = generateIdentity(() => 0).publicKey;
    const base: Omit<TrustedDevice, 'id' | 'publicKey'> = {
      label: 'legacy phone', pairedAt: 10, lastSeenAt: 10, revoked: false, grants: ['roster.read'],
    };
    // Legacy row ids and the device id inside data could differ. Keep them
    // distinct so restore must adopt every on-disk row id, not just logical ids.
    const rows: { rowId: string; data: TrustedDevice }[] = [
      { rowId: 'row-shared-old', data: { ...base, id: 'dev-shared', publicKey: keyA } },
      // This row collides with the older key-A record in restore's id pass.
      { rowId: 'row-shared-new', data: { ...base, id: 'dev-shared', publicKey: keyB, pairedAt: 20, lastSeenAt: 20 } },
      { rowId: 'row-key-a', data: { ...base, id: 'dev-key-a', publicKey: keyA } },
      { rowId: 'row-invalid', data: { ...base, id: 'dev-invalid', publicKey: `${keyA}=` } },
      // A legacy revoked duplicate is not exposed by trustedDevices(), but its
      // row id must still be adopted so the first save removes it.
      { rowId: 'row-revoked', data: { ...base, id: 'dev-revoked', publicKey: keyB, pairedAt: 5, lastSeenAt: 5, revoked: true } },
    ];
    for (const row of rows) h.db.put('paired_devices', row.rowId, row.data);

    h.restore();
    assert.deepEqual(h.remote.trustedDevices().map((d) => d.id), ['dev-shared', 'dev-key-a']);
    assert.equal(h.db.count('paired_devices'), rows.length, 'restore validates in memory before changing disk');
    h.save();
    assert.equal(h.db.count('paired_devices'), 2, 'the first save removes every discarded legacy row');
    assert.deepEqual(
      h.db.list<TrustedDevice>('paired_devices').map((d) => d.id).sort(),
      ['dev-key-a', 'dev-shared'],
      'the first save deletes discarded rows without deleting the surviving devices',
    );
  } finally {
    h.close();
    rmSync(path, { force: true });
  }
});

test('budget: usage summary exposes group usage and hard stops across restart', async () => {
  const path = tempDb();
  const h1 = new AppHost({ dbPath: path });
  try {
    const ids: string[] = [];
    for (const name of ['A', 'B']) {
      const a = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: name, persona: name }) as { id: string };
      ids.push(a.id);
    }
    const g = await h1.dispatch(IPC_CHANNELS.groupCreate, { title: 'Capped', agentIds: ids }) as { id: string };
    const updated = await h1.dispatch(IPC_CHANNELS.groupUpdateBudget, {
      groupId: g.id, timeoutMs: 12_345,
    }) as { timeoutMs: number; blocked: boolean };
    assert.equal(updated.timeoutMs, 12_345, 'the timeout cap is applied, not silently dropped');
    assert.equal(updated.blocked, false);

    h1.ledger.record(g.id, { tokensIn: 10, tokensOut: 5, cost: 0.25 });
    h1.ledger.hardStopped.add(g.id);
    // A mutating dispatch persists both ledger tables immediately. Updating this
    // group's budget would deliberately re-evaluate (and release) the hard stop.
    await h1.dispatch(IPC_CHANNELS.groupSubmit, { groupId: g.id, eventId: 'note', body: 'note' });

    const before = await h1.dispatch(IPC_CHANNELS.usageSummary, undefined) as {
      total: { tokensIn: number; cost: number };
      byAgent: Record<string, { tokensIn: number }>;
      byGroup: Record<string, { tokensIn: number }>;
      hardStops: string[];
    };
    assert.equal(before.total.tokensIn, 10);
    assert.equal(before.total.cost, 0.25);
    assert.equal(before.byGroup[g.id]?.tokensIn, 10);
    // `byAgent` answers a different question — per-agent totals from committed
    // messages — so a ledger entry keyed by group must not appear there. It used to
    // be a copy of `byGroup` under a name that promised the opposite.
    assert.deepEqual(before.byAgent, {}, 'group-keyed ledger rows are not agents');
    assert.deepEqual(before.hardStops, [g.id]);
    h1.close();

    const h2 = new AppHost({ dbPath: path });
    try {
      h2.restore();
      const restored = await h2.dispatch(IPC_CHANNELS.usageSummary, undefined) as {
        byGroup: Record<string, { tokensIn: number }>;
        hardStops: string[];
      };
      assert.equal(restored.byGroup[g.id]?.tokensIn, 10);
      assert.deepEqual(restored.hardStops, [g.id]);
      assert.equal(h2.engine.require(g.id).budget.timeoutMs, 12_345);

      const stopped = await h2.dispatch(IPC_CHANNELS.groupRunRound, {
        groupId: g.id, eventId: 'after-restart', body: 'must not run',
      }) as { reason: string };
      assert.equal(stopped.reason, 'budget', 'the restored hard stop is enforced by the host');
    } finally {
      h2.close();
    }
  } finally {
    rmSync(path, { force: true });
  }
});

test('M2: headless smoke entry runs end to end', async () => {
  const lines = await runHeadlessSmoke();
  assert.equal(lines.length, 5);
  assert.match(lines[0] ?? '', /localOnly/);
  assert.match(lines[3] ?? '', /saved:/);
  assert.match(lines[4] ?? '', /restored: 3 agents, 4 messages/);
});

test('host: toolchain status names the manager that answered, not a guessed npm', async () => {
  // A machine with pnpm but no npm must report pnpm; labelling it as npm would
  // send the person looking for an npm that was never there.
  let npmProbeCount = 0;
  const runner: CommandRunner = {
    run: async (command: string, args: string[]) => {
      if (command === 'node' && args[0] === '--version') return { code: 0, notFound: false, stdout: 'v20.11.0', stderr: '' };
      if (command === 'npm' && args[0] === '--version') {
        npmProbeCount += 1;
        return { code: 127, notFound: true, stdout: '', stderr: 'not found' };
      }
      if (command === 'pnpm' && args[0] === '--version') return { code: 0, notFound: false, stdout: '9.0.0', stderr: '' };
      return { code: 1, notFound: false, stdout: '', stderr: '' };
    },
  };
  const h = new AppHost({ agentInstaller: new AgentInstaller({ runner, platform: process.platform }) });
  const status = await h.dispatch(IPC_CHANNELS.toolchainStatus, undefined) as {
    managerId: string | null; managerLabel: string | null; npm: string | null; npmVersion: string | null;
  };
  assert.equal(status.managerId, 'pnpm', 'the manager that answered is named');
  assert.equal(status.managerLabel, 'pnpm');
  assert.equal(npmProbeCount, 1, 'npm is still probed, it is just not chosen');
  h.close();
});

test('host: setting toolchain dirs re-probes the manager and clears the saved list', async () => {
  // The cached detection is against the old directories; keeping it would report a
  // stale version. An empty list must also clear what was remembered.
  const calls: string[] = [];
  const runner: CommandRunner = {
    run: async (command: string, args: string[]) => {
      calls.push(`${command} ${args.join(' ')}`);
      if (command === 'node' && args[0] === '--version') return { code: 0, notFound: false, stdout: 'v20.11.0', stderr: '' };
      if (command === 'npm' && args[0] === '--version') return { code: 0, notFound: false, stdout: '10.0.0', stderr: '' };
      return { code: 1, notFound: false, stdout: '', stderr: '' };
    },
  };
  const h = new AppHost({
    dbPath: tempDb(),
    agentInstaller: new AgentInstaller({ runner, platform: process.platform }),
  });
  await h.dispatch(IPC_CHANNELS.toolchainSetDirs, { dirs: [], confirm: true });
  const cleared = await h.dispatch(IPC_CHANNELS.toolchainStatus, undefined) as { dirs: string[]; managerId: string | null };
  assert.deepEqual(cleared.dirs, [], 'an empty list clears the remembered directories');
  // One probe inside the first set-dirs, which repopulates the cache that the
  // status read then reuses. The second set-dirs must probe again.
  assert.equal(calls.filter((c) => c === 'npm --version').length, 1, 'the first set-dirs re-probes after the cache was dropped');
  await h.dispatch(IPC_CHANNELS.toolchainSetDirs, { dirs: ['D:\\'], confirm: true });
  const remembered = await h.dispatch(IPC_CHANNELS.toolchainStatus, undefined) as { dirs: string[] };
  assert.deepEqual(remembered.dirs, ['D:\\'], 'a saved list is kept');
  h.close();
  rmSync(dirname(tempDb()), { recursive: true, force: true });
});

test('host: both toolchain channels return the same ToolchainStatus shape', async () => {
  // The card renders the manager location from the `npm` field. When set-dirs
  // listed its own fields instead of reusing the status shape, it dropped `reason`,
  // and the renderer was left reading a `npmPath` neither channel ever sent, so the
  // location row showed "not found" on a machine that has npm.
  const runner: CommandRunner = {
    run: async (command: string, args: string[]) => {
      if (command === 'node' && args[0] === '--version') return { code: 0, notFound: false, stdout: 'v20.11.0', stderr: '' };
      if (command === 'npm' && args[0] === '--version') return { code: 0, notFound: false, stdout: '10.0.0', stderr: '' };
      return { code: 1, notFound: false, stdout: '', stderr: '' };
    },
  };
  const h = new AppHost({
    dbPath: tempDb(),
    agentInstaller: new AgentInstaller({ runner, platform: process.platform }),
  });
  const status = await h.dispatch(IPC_CHANNELS.toolchainStatus, undefined) as unknown as Record<string, unknown>;
  const afterSet = await h.dispatch(IPC_CHANNELS.toolchainSetDirs, { dirs: ['D:\\'], confirm: true }) as unknown as Record<string, unknown>;

  const expected = ['dirs', 'node', 'nodeVersion', 'managerId', 'managerLabel', 'npm', 'npmVersion', 'reason'];
  for (const key of expected) {
    assert.ok(key in status, `toolchainStatus carries ${key}`);
    assert.ok(key in afterSet, `toolchainSetDirs carries ${key}`);
  }
  assert.equal(afterSet.ok, true);
  // Neither channel invents a second name for the same path: one field, one meaning.
  assert.ok(!('npmPath' in status) && !('npmPath' in afterSet), 'no npmPath alias exists to drift');
  // The manager path must be an absolute path or null, never a version string.
  assert.ok(afterSet.npm === null || /[\\/]/.test(String(afterSet.npm)), 'npm names a path');
  assert.notEqual(afterSet.npm, afterSet.npmVersion, 'path and version are different values');
  h.close();
});

test('host: a downloaded private runtime is on the installer search path', async () => {
  // The host used to assign `agentInstaller.runtime` directly, which made the
  // runtime visible to detection (an absolute-path probe) while every install
  // still spawned a bare `node`/`npm` resolved only through PATH. On a machine
  // with no system Node the downloaded runtime was therefore useless.
  const root = mkdtempSync(join(tmpdir(), 'looma-runtime-'));
  const spec = platformFor(process.platform, process.arch);
  assert.ok(spec, `no runtime spec for ${process.platform}/${process.arch}`);
  const paths = runtimePaths(root, 'v22.14.0', spec!, join);
  mkdirSync(dirname(paths.node), { recursive: true });
  writeFileSync(paths.node, '', 'utf8');

  const h = new AppHost({ dbPath: join(root, 'state.sqlite'), runtimeDir: root });
  const dirs = h.agentInstaller.searchDirs();
  assert.equal(dirs[0], paths.binDir, 'the runtime bin directory leads the search path');
  assert.ok(
    (h.agentInstaller.runner as { extraDirs?: string[] }).extraDirs?.includes(paths.binDir),
    'the auto-built runner searches the runtime bin directory',
  );

  // Removing it through the host must also drop the directory from the search
  // path — it may have been the only toolchain, and a stale entry would point at
  // a deleted folder.
  await h.dispatch(IPC_CHANNELS.runtimeRemove, { version: 'v22.14.0' });
  assert.ok(!h.agentInstaller.searchDirs().includes(paths.binDir), 'the removed runtime is dropped');
  h.close();
  rmSync(root, { recursive: true, force: true });
});

test('host: a manager probe that finishes after setExtraDirs is not cached', async () => {
  // Two dispatches overlap: status starts probing, the person saves new directories
  // mid-probe, then the old probe lands. Storing it would report a manager found by
  // searching directories that are no longer in force.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let probes = 0;
  const runner: CommandRunner = {
    run: async (command: string, args: string[]) => {
      if (command === 'node' && args[0] === '--version') return { code: 0, notFound: false, stdout: 'v20.11.0', stderr: '' };
      if (args[0] === '--version') {
        probes += 1;
        await held;
        return { code: 0, notFound: false, stdout: '10.0.0', stderr: '' };
      }
      return { code: 1, notFound: false, stdout: '', stderr: '' };
    },
  };
  const installer = new AgentInstaller({ runner, platform: process.platform });
  const inFlight = installer.manager();
  installer.setExtraDirs(['D:\\node']);
  release();
  await inFlight;

  // The stale result must not be sitting in the cache: the next call re-probes.
  const before = probes;
  await installer.manager();
  assert.ok(probes > before, 'a detection gathered against old directories is not reused');
});

test('M2: pairing is an explicit desktop action and produces an auditable device', async () => {
  const h = new AppHost({ pairingCodeFactory: () => 'PAIR1234' });
  assert.equal((await h.dispatch(IPC_CHANNELS.remoteStatus, undefined) as { enabled: boolean }).enabled, false);
  const challenge = h.beginPairing();
  assert.ok(challenge);
  const paired = await h.dispatch(IPC_CHANNELS.remotePair, {
    code: 'PAIR1234', label: 'phone', publicKey: generateIdentity(() => 0).publicKey,
  }) as { deviceId: string };
  assert.ok(paired.deviceId);
  assert.equal((await h.dispatch(IPC_CHANNELS.remoteStatus, undefined) as { devices: number }).devices, 1);
  const revoked = await h.dispatch(IPC_CHANNELS.remoteRevoke, { deviceId: paired.deviceId }) as { revoked: boolean };
  assert.equal(revoked.revoked, true);
  const audits = await h.dispatch(IPC_CHANNELS.remoteAudit, undefined) as unknown[];
  assert.ok(audits.length >= 1);
  h.close();
});
