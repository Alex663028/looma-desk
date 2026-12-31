// Agent catalog and private-runtime channels through the host dispatch.
//
// The installer and runtime manager are injected as fakes so no test spawns a
// process or downloads anything: what is defended here is the handler boundary —
// confirmation gates, unknown ids and the refresh call after a runtime change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppHost, HostError } from '../src/host/app-host.ts';
import { AgentInstaller, type CommandRunner, type CommandResult } from '../src/core/agents/agent-installer.ts';
import type { AgentPackage } from '../src/core/agents/catalog.ts';
import type { InstallResult, RuntimeManager } from '../src/core/agents/runtime-manager.ts';
import type { RuntimeStatus } from '../src/core/agents/runtime.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const testPkg: AgentPackage = {
  id: 'test',
  name: 'Test',
  publisher: 'T',
  description: 'd',
  kind: 'npm',
  packageName: 'test-cli',
  binary: 'test-cli',
  versionArgs: ['--version'],
  license: 'MIT',
  homepage: null,
  verified: true,
  notes: null,
};

/** Answers toolchain probes and package commands without spawning anything. */
function fakeRunner(): CommandRunner {
  return {
    async run(command: string, args: string[]): Promise<CommandResult> {
      if ((command === 'node' || command === 'npm') && args[0] === '--version') {
        return { code: 0, stdout: command === 'node' ? '20.11.0' : '10.2.0', stderr: '', notFound: false };
      }
      return { code: 0, stdout: '2.0.0', stderr: '', notFound: false };
    },
  };
}

test('agents channels: preflight, plan, install, update and remove pass through the host', async () => {
  const installer = new AgentInstaller({ runner: fakeRunner(), catalog: [testPkg], env: {} });
  const h = new AppHost({ dbPath: ':memory:', agentInstaller: installer });
  try {
    const listed = await h.dispatch(IPC_CHANNELS.agentCatalogList, undefined) as { entries: { id: string }[] };
    assert.deepEqual(listed.entries.map((entry) => entry.id), ['test']);

    const plan = await h.dispatch(IPC_CHANNELS.agentCatalogPlan, { id: 'test' }) as {
      install: string; needsConfirmation: boolean;
    };
    assert.match(plan.install, /npm install --global test-cli/);
    assert.equal(plan.needsConfirmation, true);

    const preflight = await h.dispatch(IPC_CHANNELS.agentCatalogPreflight, undefined) as {
      checks: unknown[]; canProceed: boolean; summary: string;
    };
    assert.ok(preflight.checks.length > 0, 'the preflight reports its checks');
    assert.equal(typeof preflight.canProceed, 'boolean');
    assert.equal(typeof preflight.summary, 'string');

    await assert.rejects(h.dispatch(IPC_CHANNELS.agentCatalogPlan, { id: 'ghost' }), HostError);

    // Confirmation is required before anything is installed, updated or removed.
    await assert.rejects(h.dispatch(IPC_CHANNELS.agentCatalogInstall, { id: 'test' } as never), HostError);
    await assert.rejects(h.dispatch(IPC_CHANNELS.agentCatalogUpdate, { id: 'test' } as never), HostError);
    await assert.rejects(h.dispatch(IPC_CHANNELS.agentCatalogRemove, { id: 'test' } as never), HostError);

    const installed = await h.dispatch(IPC_CHANNELS.agentCatalogInstall, { id: 'test', confirm: true }) as { ok: boolean };
    assert.equal(installed.ok, true);
    const updated = await h.dispatch(IPC_CHANNELS.agentCatalogUpdate, { id: 'test', confirm: true }) as { ok: boolean };
    assert.equal(updated.ok, true);
    const removed = await h.dispatch(IPC_CHANNELS.agentCatalogRemove, { id: 'test', confirm: true }) as { ok: boolean };
    assert.equal(removed.ok, true);

    await assert.rejects(h.dispatch(IPC_CHANNELS.agentCatalogInstall, { id: 'ghost', confirm: true }), HostError);
    await assert.rejects(h.dispatch(IPC_CHANNELS.agentCatalogUpdate, { id: 'ghost', confirm: true }), HostError);
  } finally {
    h.close();
  }
});

test('agents channels: without a runtime manager the runtime channels answer unsupported', async () => {
  const installer = new AgentInstaller({ runner: fakeRunner(), catalog: [testPkg] });
  const h = new AppHost({ dbPath: ':memory:', agentInstaller: installer });
  try {
    const status = await h.dispatch(IPC_CHANNELS.runtimeStatus, undefined) as {
      kind: string; version: null; latestLts: null; detail: string;
    };
    assert.equal(status.kind, 'none');
    assert.equal(status.version, null);
    assert.equal(status.latestLts, null);
    assert.ok(status.detail.length > 0);

    const install = await h.dispatch(IPC_CHANNELS.runtimeInstall, { version: 'v24.0.0', confirm: true }) as { ok: boolean };
    assert.equal(install.ok, false);
    const remove = await h.dispatch(IPC_CHANNELS.runtimeRemove, { version: 'v24.0.0' }) as { ok: boolean };
    assert.equal(remove.ok, false);
  } finally {
    h.close();
  }
});

test('agents channels: runtime status, install and remove use the manager and refresh the toolchain', async () => {
  const installer = new AgentInstaller({ runner: fakeRunner(), catalog: [testPkg] });
  const h = new AppHost({ dbPath: ':memory:', agentInstaller: installer });
  try {
    const calls: string[] = [];
    const emptyStatus: RuntimeStatus = { kind: 'none', version: null, path: null, detail: 'not yet' };
    const stub = {
      status: async (): Promise<RuntimeStatus> => emptyStatus,
      latestLts: async (): Promise<string | null> => { calls.push('latestLts'); return 'v24.11.0'; },
      install: async (version?: string): Promise<InstallResult> => {
        calls.push(`install:${version ?? 'lts'}`);
        return { ok: true, detail: 'done', version: 'v24.11.0', path: '/runtimes/v24.11.0' };
      },
      remove: (version: string): { ok: boolean; detail: string } => {
        calls.push(`remove:${version}`);
        return { ok: true, detail: 'removed' };
      },
    };
    h.runtimeManager = stub as unknown as RuntimeManager;

    let refreshed = 0;
    const originalRefresh = installer.refreshRuntime.bind(installer);
    installer.refreshRuntime = () => {
      refreshed += 1;
      originalRefresh();
    };

    const reported = await h.dispatch(IPC_CHANNELS.runtimeStatus, undefined) as { kind: string; latestLts: string | null };
    assert.equal(reported.kind, 'none');
    assert.equal(reported.latestLts, 'v24.11.0');
    assert.deepEqual(calls, ['latestLts'], 'an absent runtime asks which LTS to offer');

    const installed = await h.dispatch(IPC_CHANNELS.runtimeInstall, { version: 'v24.11.0', confirm: true }) as {
      ok: boolean; version: string | null;
    };
    assert.equal(installed.ok, true);
    assert.equal(installed.version, 'v24.11.0');
    assert.equal(refreshed, 1, 'the search path is refreshed after an install');

    const removed = await h.dispatch(IPC_CHANNELS.runtimeRemove, { version: 'v24.11.0' }) as { ok: boolean };
    assert.equal(removed.ok, true);
    assert.equal(refreshed, 2, 'the search path is refreshed after a removal');

    // A present runtime is reported as is, with no latest-LTS lookup.
    calls.length = 0;
    h.runtimeManager = {
      status: async (): Promise<RuntimeStatus> => ({
        kind: 'downloaded', version: 'v24.11.0', path: '/runtimes/v24.11.0', detail: 'ready',
      }),
      latestLts: async (): Promise<string | null> => { calls.push('latestLts'); return 'v24.11.0'; },
    } as unknown as RuntimeManager;
    const ready = await h.dispatch(IPC_CHANNELS.runtimeStatus, undefined) as { kind: string; latestLts: string | null };
    assert.equal(ready.kind, 'downloaded');
    assert.equal(ready.latestLts, null);
    assert.deepEqual(calls, []);

    await assert.rejects(
      h.dispatch(IPC_CHANNELS.runtimeRemove, {} as never),
      (error: unknown) => error instanceof Error && /"version" must be a non-empty string/.test(error.message),
    );
  } finally {
    h.close();
  }
});

test('catalog: an installed package gets a roster agent, deletion sticks, reinstall restores', async () => {
  // The reported bug: Pi installed from the store, but the agents page still
  // showed only the seeded Hermes — the store put the CLI on disk and never
  // created the roster entry.
  const piPkg: AgentPackage = {
    ...testPkg, id: 'pi', name: 'Pi', packageName: '@mariozechner/pi-coding-agent', binary: 'pi',
  };
  const hermesPkg: AgentPackage = {
    ...testPkg, id: 'hermes-agent', name: 'Hermes Agent', kind: 'manual', packageName: null, binary: 'hermes',
  };
  const installer = new AgentInstaller({ runner: fakeRunner(), catalog: [piPkg, hermesPkg], env: {} });
  const h = new AppHost({ dbPath: ':memory:', agentInstaller: installer });
  try {
    h.restore();
    assert.deepEqual(h.roster.list().map((a) => a.displayName), ['Hermes'], 'seeded default only');

    // Startup sync (and store listing) backfills Pi; Hermes is not duplicated.
    const created = await h.syncInstalledCatalogAgents();
    assert.deepEqual(created, ['Pi']);
    assert.deepEqual(
      h.roster.list().map((a) => a.displayName).sort(),
      ['Hermes', 'Pi'],
    );
    const pi = h.roster.list().find((a) => a.displayName === 'Pi')!;
    assert.match(pi.persona, /Pi/);

    // Idempotent, and deleting Pi is respected by both sync and listing.
    assert.deepEqual(await h.syncInstalledCatalogAgents(), []);
    await h.dispatch(IPC_CHANNELS.agentRemove, { agentId: pi.id });
    assert.deepEqual(await h.syncInstalledCatalogAgents(), [], 'deleted Pi stays deleted');
    await h.dispatch(IPC_CHANNELS.agentCatalogList, undefined);
    assert.deepEqual(h.roster.list().map((a) => a.displayName), ['Hermes']);

    // An explicit install click is asking for the agent again.
    const installed = await h.dispatch(IPC_CHANNELS.agentCatalogInstall, { id: 'pi', confirm: true }) as { ok: boolean };
    assert.equal(installed.ok, true);
    assert.deepEqual(
      h.roster.list().map((a) => a.displayName).sort(),
      ['Hermes', 'Pi'],
      'install puts Pi back in the agents list',
    );
  } finally {
    h.close();
  }
});
