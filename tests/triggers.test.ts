// Triggers: the schedule, the inbound webhook, and the rules that keep both honest.
//
// The two properties worth defending are not "does the timer fire". They are:
// a missed window is not replayed (a closed app must not spend twelve rounds catching
// up), and a secret is never written down (a database, a backup or an export must not
// contain a working credential). Everything else here — pausing after repeated
// failures, refusing an interval shorter than a minute, surviving a restart — follows
// from the same instinct: a scheduler that nobody is watching has to fail quietly and
// correctly rather than loudly and forever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_FAILURES, MIN_INTERVAL_MS, TriggerError, TriggerStore, digestSecret,
} from '../src/core/triggers/trigger-store.ts';
import { AppHost } from '../src/host/app-host.ts';
import { LOCAL_API_CHANNELS, WebServer, HOOK_SECRET_HEADER, hookTarget } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { AgentAdapter, AgentInvocation, AgentReply } from '../src/core/adapters/agent-adapter.ts';

const HOUR = 60 * 60 * 1000;
const emptyUsage = { tokensIn: 1, tokensOut: 1, cost: 0, costEstimated: true };

/** A store with a clock a test can move, and secrets it can predict. */
function store(start = 1_700_000_000_000) {
  let tick = start;
  let n = 0;
  let s = 0;
  return {
    store: new TriggerStore({
      clock: () => tick,
      idFactory: (prefix) => `${prefix}-${++n}`,
      secretFactory: () => `secret-${++s}`,
    }),
    advance: (ms: number) => { tick += ms; return tick; },
    at: () => tick,
  };
}

class AnsweringAdapter implements AgentAdapter {
  id = 'answering';
  calls = 0;
  throws = false;

  capabilities(): string[] { return ['chat']; }

  async invoke(request: AgentInvocation): Promise<AgentReply> {
    this.calls += 1;
    if (this.throws) throw new Error('provider unreachable');
    return { body: `did ${request.prompt}`.slice(0, 80), usage: emptyUsage, blocked: false };
  }

  cancel(): void {}
}

/** Holds the first turn open so a second caller can collide with it. */
class HoldingAdapter implements AgentAdapter {
  id = 'holding';
  calls = 0;
  private open!: () => void;

  capabilities(): string[] { return ['chat']; }

  async invoke(): Promise<AgentReply> {
    this.calls += 1;
    if (this.calls === 1) await new Promise<void>((resolve) => { this.open = resolve; });
    return { body: 'held then answered', usage: emptyUsage, blocked: false };
  }

  release(): void { this.open?.(); }
  cancel(): void { this.open?.(); }
}

/** A server on an ephemeral port, with a host that already has a room in it. */
async function serve(adapter: AgentAdapter = new AnsweringAdapter()) {
  const dir = mkdtempSync(join(tmpdir(), 'looma-hooks-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>x</body></html>');
  const host = new AppHost({ dbPath: ':memory:', adapter });
  const server = new WebServer(host, { staticDir, port: 0, localToken: 'TOKEN' });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const created = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
  const other = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'Room', agentIds: [created.id, other.id],
  }) as { id: string };
  return {
    host, base, groupId: group.id,
    async close() { await server.stop(); host.close(); },
  };
}

// --- the store ---------------------------------------------------------------

test('trigger: a schedule is validated, and a webhook never becomes due on its own', () => {
  const s = store();
  assert.throws(() => s.store.create({ groupId: 'g', prompt: '', kind: 'interval', intervalMs: HOUR }), TriggerError);
  assert.throws(() => s.store.create({ groupId: '', prompt: 'x', kind: 'interval', intervalMs: HOUR }), TriggerError);
  // Ten seconds is a loop, not a schedule: it would spend a round every ten seconds
  // against whatever provider the group is bound to.
  assert.throws(() => s.store.create({ groupId: 'g', prompt: 'x', kind: 'interval', intervalMs: 10_000 }), TriggerError);
  assert.throws(() => s.store.create({ groupId: 'g', prompt: 'x', kind: 'interval', intervalMs: 48 * HOUR }), TriggerError);

  const interval = s.store.create({ groupId: 'g', prompt: 'p', kind: 'interval', intervalMs: HOUR }).trigger;
  assert.equal(interval.nextRunAt, s.at() + HOUR, 'the first window is a full interval away');
  assert.equal(interval.secretHash, null);
  assert.deepEqual(s.store.due(s.at()), [], 'nothing is due before its slot');

  const hook = s.store.create({ groupId: 'g', prompt: 'p', kind: 'webhook' }).trigger;
  assert.equal(hook.nextRunAt, null, 'a webhook has no schedule');
  assert.equal(s.store.due(s.at() + 365 * 24 * HOUR).length, 1, 'only the interval trigger is ever due');
});

test('trigger: a missed window is not replayed, and the phase survives', () => {
  const s = store();
  const t = s.store.create({ groupId: 'g', prompt: 'p', kind: 'interval', intervalMs: HOUR }).trigger;
  // The app was closed for three and a half windows. Firing three times would spend
  // three rounds on questions nobody is waiting for.
  const firedAt = s.at() + 3.5 * HOUR;
  const after = s.store.recordRun(t.id, { at: firedAt });
  assert.equal(after.runs, 1);
  assert.equal(after.nextRunAt, s.at() + 4 * HOUR, 'the next slot keeps the original phase and is in the future');
  assert.deepEqual(s.store.due(firedAt).map((x) => x.id), [], 'the trigger is not immediately due again');
});

test('trigger: a webhook secret is stored as a digest and compared in constant time', () => {
  const s = store();
  const { trigger, secret } = s.store.create({ groupId: 'g', prompt: 'p', kind: 'webhook' });
  assert.equal(secret, 'secret-1');
  assert.equal(trigger.secretHash, digestSecret('secret-1'));
  assert.notEqual(trigger.secretHash, secret, 'the stored value is not the secret');
  // A database row, a backup and an export all carry exactly this object.
  assert.equal(JSON.stringify(trigger).includes('secret-1'), false, 'the plaintext never reaches the record');

  assert.equal(s.store.verifyWebhook(trigger.id, 'secret-1').status, 200);
  const wrong = s.store.verifyWebhook(trigger.id, 'secret-2');
  assert.equal(wrong.status, 401);
  const missing = s.store.verifyWebhook(trigger.id, '');
  assert.equal(missing.status, 401);
  // The failure for an id that does not exist must be indistinguishable from a wrong
  // secret: a different status or reason would let a caller map which hooks exist.
  const unknown = s.store.verifyWebhook('nope', 'secret-1');
  assert.deepEqual(unknown, wrong, 'an unknown id answers exactly like a wrong secret');
  assert.deepEqual(missing, wrong, 'missing secret is the same verdict');

  s.store.update(trigger.id, { enabled: false });
  assert.equal(s.store.verifyWebhook(trigger.id, 'secret-1').status, 403, 'switched off is refused, not run after the secret matched');
  // An interval trigger has no secret to present.
  const interval = s.store.create({ groupId: 'g', prompt: 'p', kind: 'interval', intervalMs: HOUR }).trigger;
  assert.deepEqual(s.store.verifyWebhook(interval.id, 'secret-1'), unknown);
});

test('trigger: switching one back on restarts the clock instead of firing for a passed window', () => {
  const s = store();
  const t = s.store.create({ groupId: 'g', prompt: 'p', kind: 'interval', intervalMs: HOUR }).trigger;
  s.advance(30 * 60 * 1000);
  const off = s.store.update(t.id, { enabled: false });
  assert.equal(off.nextRunAt, null, 'a switched-off schedule has no slot');
  s.advance(5 * HOUR);
  const on = s.store.update(t.id, { enabled: true });
  assert.equal(on.nextRunAt, s.at() + HOUR, 're-enabling starts a fresh window');
  assert.equal(on.enabled, true);

  // Changing the period of a running trigger moves its slot too.
  const slower = s.store.update(t.id, { intervalMs: 2 * HOUR });
  assert.equal(slower.nextRunAt, s.at() + 2 * HOUR);
  assert.throws(() => s.store.update(t.id, { intervalMs: 1_000 }), TriggerError, 'the floor still applies');
});

test('trigger: repeated failures pause it, with the reason kept', () => {
  const s = store();
  const t = s.store.create({ groupId: 'g', prompt: 'p', kind: 'interval', intervalMs: HOUR }).trigger;
  let current = t;
  for (let i = 0; i < MAX_FAILURES; i += 1) {
    current = s.store.recordRun(t.id, { at: s.at() + (i + 1) * HOUR, error: `attempt ${i + 1} failed` });
  }
  assert.equal(current.failures, MAX_FAILURES);
  assert.equal(current.enabled, false, 'a schedule that can never work stops asking');
  assert.equal(current.nextRunAt, null);
  assert.match(current.lastError ?? '', /Paused after 3 failures/);
  assert.deepEqual(s.store.due(s.at() + 100 * HOUR), [], 'a paused trigger is never due');

  // A person turning it back on clears the count: they have decided it is fixed.
  const again = s.store.update(t.id, { enabled: true });
  assert.equal(again.failures, 0);
  assert.equal(again.lastError, null);
});

test('trigger: a successful run clears the failure count and advances the slot', () => {
  const s = store();
  const t = s.store.create({ groupId: 'g', prompt: 'p', kind: 'interval', intervalMs: HOUR }).trigger;
  s.store.recordRun(t.id, { at: s.at() + HOUR, error: 'one bad turn' });
  const ok = s.store.recordRun(t.id, { at: s.at() + 2 * HOUR });
  assert.equal(ok.failures, 0);
  assert.equal(ok.lastError, null);
  assert.equal(ok.runs, 2);
  assert.equal(ok.nextRunAt, s.at() + 3 * HOUR);
});

test('trigger: restore applies today\'s rules and moves a passed slot forward', () => {
  const s = store(1_700_000_000_000);
  const at = s.at();
  const rows = [
    // keep: a valid hourly schedule whose slot passed while the app was closed
    { id: 't1', groupId: 'g', kind: 'interval', prompt: 'p', intervalMs: HOUR, nextRunAt: at - 5 * HOUR,
      secretHash: null, enabled: true, lastRunAt: null, failures: 0, lastError: null, runs: 2, createdAt: at - 10 * HOUR },
    // drop: an interval today's floor refuses
    { id: 't2', groupId: 'g', kind: 'interval', prompt: 'p', intervalMs: 5_000, nextRunAt: at + HOUR,
      secretHash: null, enabled: true, lastRunAt: null, failures: 0, lastError: null, runs: 0, createdAt: at },
    // drop: a webhook with no digest would accept an unauthenticated caller
    { id: 't3', groupId: 'g', kind: 'webhook', prompt: 'p', intervalMs: null, nextRunAt: null,
      secretHash: null, enabled: true, lastRunAt: null, failures: 0, lastError: null, runs: 0, createdAt: at },
    // drop: unknown kind and a missing prompt
    { id: 't4', groupId: 'g', kind: 'cron', prompt: 'p', intervalMs: HOUR, nextRunAt: null,
      secretHash: null, enabled: true, lastRunAt: null, failures: 0, lastError: null, runs: 0, createdAt: at },
    { id: 't5', groupId: 'g', kind: 'webhook', prompt: '  ', intervalMs: null, nextRunAt: null,
      secretHash: digestSecret('s'), enabled: true, lastRunAt: null, failures: 0, lastError: null, runs: 0, createdAt: at },
  ] as never[];
  const restored = s.store.restore(rows);
  assert.equal(restored, 1);
  assert.deepEqual(s.store.list().map((t) => t.id), ['t1']);
  const kept = s.store.require('t1');
  assert.ok((kept.nextRunAt ?? 0) > at, 'a passed window becomes the next future one');
  assert.equal(kept.runs, 2, 'the history is kept, not reset');
  assert.equal(kept.lastRunAt, null, 'a trigger that never ran still reports null, not the epoch');
});

// --- the host ----------------------------------------------------------------

test('trigger: running one by hand answers in the conversation and moves the schedule', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-triggers-'));
  const adapter = new AnsweringAdapter();
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const created = await host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: group.id, prompt: 'Post a status line', kind: 'interval', intervalMs: HOUR,
    }) as { trigger: { id: string; nextRunAt: number }; secret: null; hookPath: string };
    assert.equal(created.secret, null);
    assert.equal(created.hookPath, '', 'an interval trigger has no endpoint');

    const result = await host.dispatch(IPC_CHANNELS.triggerRun, { triggerId: created.trigger.id }) as {
      trigger: { runs: number; lastRunAt: number; nextRunAt: number; failures: number };
      reason: string; messages: { author: { kind: string } }[];
    };
    assert.equal(result.reason, 'completed');
    assert.equal(result.trigger.runs, 1);
    assert.equal(result.trigger.failures, 0);
    assert.ok(result.trigger.lastRunAt !== null);
    assert.ok(result.trigger.nextRunAt > result.trigger.lastRunAt, 'the next window is in the future');
    assert.ok(result.messages.some((m) => m.author.kind === 'agent'), 'the round really ran');
    // The round's own turn policy decides how many members speak; the trigger only
    // decides that a round happens at all.
    assert.ok(adapter.calls >= 1, 'the provider was actually asked');
  } finally { host.close(); }
});

test('trigger: a schedule that collides with a running round is deferred, not failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-triggers-'));
  const adapter = new HoldingAdapter();
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const created = await host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: group.id, prompt: 'hourly', kind: 'interval', intervalMs: HOUR,
    }) as { trigger: { id: string } };

    const person = host.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'human-1', body: 'a person is typing',
    });
    while (adapter.calls === 0) await new Promise((r) => setTimeout(r, 5));

    const blocked = await host.dispatch(IPC_CHANNELS.triggerRun, { triggerId: created.trigger.id }) as {
      reason: string; trigger: { runs: number; failures: number; nextRunAt: number };
    };
    assert.equal(blocked.reason, 'busy');
    assert.equal(blocked.trigger.runs, 0, 'a deferred trigger has not run');
    assert.equal(blocked.trigger.failures, 0, 'and has not failed');
    adapter.release();
    await person;
  } finally { host.close(); }
});

test('trigger: a trigger that keeps failing pauses and says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-triggers-'));
  const adapter = new AnsweringAdapter();
  adapter.throws = true;
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const created = await host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: group.id, prompt: 'hourly', kind: 'interval', intervalMs: HOUR,
    }) as { trigger: { id: string } };

    type RunResult = { reason: string; trigger: { failures: number; enabled: boolean; lastError: string | null } };
    const runs: RunResult[] = [];
    for (let i = 0; i < MAX_FAILURES; i += 1) {
      runs.push(await host.dispatch(IPC_CHANNELS.triggerRun, { triggerId: created.trigger.id }) as RunResult);
    }
    const last = runs[runs.length - 1]!;
    assert.notEqual(last.reason, 'completed');
    assert.equal(last.trigger.failures, MAX_FAILURES);
    assert.equal(last.trigger.enabled, false);
    assert.match(last.trigger.lastError ?? '', /Paused after 3 failures/);
  } finally { host.close(); }
});

test('trigger: a trigger survives a restart, and a slot that passed is not replayed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-triggers-'));
  const dbPath = join(dir, 'state.sqlite');
  const host = new AppHost({ dbPath, adapter: new AnsweringAdapter() });
  let triggerId = '';
  let secret = '';
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const created = await host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: group.id, prompt: 'nightly', kind: 'webhook',
    }) as { trigger: { id: string }; secret: string };
    triggerId = created.trigger.id;
    secret = created.secret;
    await host.dispatch(IPC_CHANNELS.triggerRun, { triggerId });
    assert.equal(host.db.count('triggers'), 1, 'the row is on disk');
    const raw = host.db.list<{ secretHash: string | null }>('triggers')[0];
    assert.equal(JSON.stringify(raw).includes(secret), false, 'the database holds no working secret');
  } finally { host.close(); }

  const reopened = new AppHost({ dbPath, adapter: new AnsweringAdapter() });
  try {
    assert.ok(reopened.restore() > 0);
    const restored = reopened.triggers.require(triggerId);
    assert.equal(restored.runs, 1);
    assert.equal(restored.kind, 'webhook');
    assert.equal(reopened.triggers.verifyWebhook(triggerId, secret).status, 200, 'the digest still matches');
  } finally { reopened.close(); }
});

// --- the inbound endpoint ----------------------------------------------------

test('webhook: the secret is the credential, and the answer carries no conversation text', async () => {
  const s = await serve();
  try {
    const created = await s.host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: s.groupId, prompt: 'Report the deploy status', kind: 'webhook',
    }) as { trigger: { id: string }; secret: string; hookPath: string };
    assert.equal(created.hookPath, `/api/hooks/${created.trigger.id}`);

    const res = await fetch(`${s.base}${created.hookPath}`, {
      method: 'POST',
      headers: { [HOOK_SECRET_HEADER]: created.secret, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'deploy 42 finished' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ran: true }, 'the caller learns that it ran, not what was said');

    const history = s.host.engine.history(s.groupId);
    const posted = history.find((m) => m.author.kind === 'human');
    assert.ok(posted, 'the instruction arrived in the conversation');
    assert.match(posted!.body, /Report the deploy status/);
    assert.match(posted!.body, /\[external payload\]\s*deploy 42 finished/, 'the caller text is marked as data');
  } finally { await s.close(); }
});

test('webhook: a wrong, missing, unknown or switched-off caller is refused without an oracle', async () => {
  const s = await serve();
  try {
    const created = await s.host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: s.groupId, prompt: 'p', kind: 'webhook',
    }) as { trigger: { id: string }; secret: string; hookPath: string };
    const post = (path: string, headers: Record<string, string>) => fetch(`${s.base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
    });

    const missing = await post(created.hookPath, {});
    assert.equal(missing.status, 401, 'no secret at all');
    const wrong = await post(created.hookPath, { [HOOK_SECRET_HEADER]: 'wrong' });
    assert.equal(wrong.status, 401);
    const unknown = await post('/api/hooks/trigger-nope', { [HOOK_SECRET_HEADER]: created.secret });
    assert.equal(unknown.status, 401, 'an unknown hook answers like a wrong secret');
    const [unknownBody, wrongBody, missingBody] = await Promise.all([
      unknown.json(), wrong.json(), missing.json(),
    ]);
    assert.deepEqual(unknownBody, wrongBody, 'and with the same body');
    assert.deepEqual(missingBody, wrongBody, 'a missing secret answers with the same body too');
    // A bearer token is accepted too: that is what most senders know how to produce.
    assert.equal((await post(created.hookPath, { authorization: `Bearer ${created.secret}` })).status, 200);

    await s.host.dispatch(IPC_CHANNELS.triggerUpdate, { triggerId: created.trigger.id, enabled: false });
    assert.equal((await post(created.hookPath, { [HOOK_SECRET_HEADER]: created.secret })).status, 403,
      'a switched-off trigger does not accept a caller');
  } finally { await s.close(); }
});

test('webhook: an oversized body is refused before it becomes a prompt', async () => {
  const s = await serve();
  try {
    const created = await s.host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: s.groupId, prompt: 'p', kind: 'webhook',
    }) as { secret: string; hookPath: string };
    const res = await fetch(`${s.base}${created.hookPath}`, {
      method: 'POST',
      headers: { [HOOK_SECRET_HEADER]: created.secret, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(16 * 1024) }),
    });
    assert.equal(res.status, 413);
    assert.equal(s.host.engine.history(s.groupId).length, 0, 'nothing was posted');
  } finally { await s.close(); }
});

test('webhook: repeated attempts are rate limited, and a GET is not a route', async () => {
  const s = await serve();
  try {
    const created = await s.host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: s.groupId, prompt: 'p', kind: 'webhook',
    }) as { secret: string; hookPath: string };
    // Thirty wrong guesses fill the window; the thirty-first is refused without the
    // secret ever being compared again.
    for (let i = 0; i < 30; i += 1) {
      const res = await fetch(`${s.base}${created.hookPath}`, {
        method: 'POST', headers: { [HOOK_SECRET_HEADER]: `guess-${i}`, 'content-type': 'application/json' }, body: '{}',
      });
      assert.equal(res.status, 401, `guess ${i} must be refused as a wrong secret`);
    }
    const limited = await fetch(`${s.base}${created.hookPath}`, {
      method: 'POST', headers: { [HOOK_SECRET_HEADER]: created.secret, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(limited.status, 429, 'even the right secret waits for the window');
    // The budget belongs to the caller, not to one hook: naming a second trigger
    // does not hand the same source a fresh allowance.
    const second = await s.host.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: s.groupId, prompt: 'p2', kind: 'webhook',
    }) as { secret: string; hookPath: string };
    const other = await fetch(`${s.base}${second.hookPath}`, {
      method: 'POST', headers: { [HOOK_SECRET_HEADER]: second.secret, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(other.status, 429, 'the limit is shared across hooks by source address');

    assert.equal(await (await fetch(`${s.base}${created.hookPath}`)).status, 405, 'the path exists; the method does not');
    assert.equal(await (await fetch(`${s.base}/api/hooks/`)).status, 404);
    assert.equal(await (await fetch(`${s.base}/api/hooks/..%2fsecret`)).status, 404, 'a path shape is not an id');
    assert.equal(hookTarget('/api/hooks/'), null);
    assert.equal(hookTarget('/api/hooks/trigger-1'), 'trigger-1');
  } finally { await s.close(); }
});

test('webhook: the trigger channels are reachable over the local API', () => {
  for (const channel of [
    IPC_CHANNELS.triggerList, IPC_CHANNELS.triggerCreate, IPC_CHANNELS.triggerUpdate,
    IPC_CHANNELS.triggerRemove, IPC_CHANNELS.triggerRun,
  ]) {
    assert.ok(LOCAL_API_CHANNELS.has(channel), `${channel} must be reachable over the local API`);
  }
});
