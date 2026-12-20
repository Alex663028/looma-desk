// Trigger scheduling: the timer, the tick walk and the failure rules around one
// firing. The scheduler is tested here with a fake store and engine so each
// branch — missing group, busy round, failed round, failed persist, failed tick —
// is reached directly rather than through a real conversation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TriggerScheduler } from '../src/host/trigger-scheduler.ts';
import { RoundBusyError } from '../src/core/conversation/group-engine.ts';
import type { GroupEngine } from '../src/core/conversation/group-engine.ts';
import type { TriggerStore } from '../src/core/triggers/trigger-store.ts';
import type { Message, Trigger } from '../src/contracts/domain.ts';

function trigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 't1',
    groupId: 'g1',
    kind: 'interval',
    prompt: 'Check in',
    intervalMs: 60_000,
    nextRunAt: 1_000,
    secretHash: null,
    enabled: true,
    lastRunAt: null,
    failures: 0,
    lastError: null,
    runs: 0,
    createdAt: 0,
    ...overrides,
  };
}

const agentMessage = { author: { kind: 'agent', agentId: 'a1' } } as Message;
const humanMessage = { author: { kind: 'human' } } as Message;

interface Harness {
  scheduler: TriggerScheduler;
  store: {
    require: (id: string) => Trigger;
    recordRun: (id: string, input: { at?: number; error?: string | null }) => Trigger;
    due: (at: number) => Trigger[];
  };
  state: {
    runs: { id: string; at?: number; error?: string | null }[];
    persisted: number;
    errors: string[];
    prompts: string[];
  };
}

function harness(options: {
  groups?: string[];
  runRound?: (groupId: string, message: { body: string }, opts: object) => Promise<unknown>;
  triggers?: Trigger[];
  due?: Trigger[];
  persist?: () => void;
} = {}): Harness {
  const groups = new Set(options.groups ?? ['g1']);
  const state: Harness['state'] = { runs: [], persisted: 0, errors: [], prompts: [] };
  const records = new Map<string, Trigger>();
  for (const entry of options.triggers ?? [trigger()]) records.set(entry.id, entry);
  const store = {
    require: (id: string): Trigger => {
      const found = records.get(id);
      if (!found) throw new Error(`Trigger not found: ${id}`);
      return found;
    },
    recordRun: (id: string, input: { at?: number; error?: string | null }): Trigger => {
      const before = records.get(id);
      if (!before) throw new Error(`Trigger not found: ${id}`);
      const after: Trigger = {
        ...before,
        runs: before.runs + 1,
        lastError: input.error ?? null,
        failures: input.error ? before.failures + 1 : 0,
      };
      records.set(id, after);
      state.runs.push({ id, ...input });
      return after;
    },
    due: (): Trigger[] => options.due ?? [],
  };
  const engine = {
    groups: { has: (id: string) => groups.has(id) },
    runRound: async (groupId: string, message: { body: string }, opts: object) => {
      state.prompts.push(message.body);
      if (options.runRound) return options.runRound(groupId, message, opts);
      return { messages: [humanMessage, agentMessage], stopReason: 'completed', stopDetail: null };
    },
  };
  const scheduler = new TriggerScheduler({
    triggers: store as unknown as TriggerStore,
    engine: engine as unknown as GroupEngine,
    clock: () => 5_000,
    persist: options.persist ?? (() => { state.persisted += 1; }),
    recordError: (message) => state.errors.push(message),
  });
  return { scheduler, store, state };
}

test('scheduler: a trigger whose group is gone records the failure instead of throwing', async () => {
  const h = harness({ groups: [] });
  const result = await h.scheduler.fire('t1');
  assert.equal(result.reason, 'failed');
  assert.match(result.detail ?? '', /no longer exists/);
  assert.equal(result.messages.length, 0);
  assert.equal(h.state.runs.length, 1);
  assert.match(h.state.runs[0]?.error ?? '', /no longer exists/);
  assert.equal(h.state.persisted, 1);
  assert.match(result.trigger.lastError ?? '', /no longer exists/);
});

test('scheduler: a failed round is recorded and persisted; a busy round changes nothing', async () => {
  let mode: 'fail' | 'busy' = 'fail';
  const h = harness({
    runRound: async () => {
      if (mode === 'busy') throw new RoundBusyError();
      throw new Error('provider unreachable');
    },
  });

  const failed = await h.scheduler.fire('t1');
  assert.equal(failed.reason, 'failed');
  assert.equal(failed.detail, 'provider unreachable');
  assert.equal(h.state.runs.length, 1);
  assert.equal(h.state.persisted, 1);
  assert.equal(failed.trigger.failures, 1);

  mode = 'busy';
  const busy = await h.scheduler.fire('t1');
  assert.equal(busy.reason, 'busy');
  assert.equal(busy.detail, null);
  assert.equal(busy.messages.length, 0);
  assert.equal(h.state.runs.length, 1, 'a busy round leaves the slot due');
  assert.equal(h.state.persisted, 1);
});

test('scheduler: a completed round reports the answer, and a silent round records why', async () => {
  const answered = harness();
  const ok = await answered.scheduler.fire('t1', '  hello  ');
  assert.equal(ok.reason, 'completed');
  assert.equal(ok.detail, null);
  assert.equal(ok.messages.length, 2);
  assert.equal(answered.state.prompts[0], 'Check in\n\n[external payload]\nhello');
  assert.equal(answered.state.runs[0]?.error, null);
  assert.equal(answered.state.persisted, 1);

  const silent = harness({
    runRound: async () => ({ messages: [humanMessage], stopReason: 'completed', stopDetail: null }),
  });
  const quiet = await silent.scheduler.fire('t1');
  assert.equal(quiet.reason, 'completed');
  assert.equal(quiet.detail, null);
  assert.equal(silent.state.runs[0]?.error, 'no agent answered');
});

test('scheduler: tick walks the due list once and refuses to overlap itself', async () => {
  let release: () => void = () => {};
  let hold = true;
  const dueTriggers = [trigger({ id: 't1' }), trigger({ id: 't2' })];
  const h = harness({
    triggers: dueTriggers,
    due: dueTriggers,
    runRound: async () => {
      if (hold) {
        hold = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return { messages: [agentMessage], stopReason: 'completed', stopDetail: null };
    },
  });

  const first = h.scheduler.tick(5_000);
  const overlapping = await h.scheduler.tick(5_000);
  assert.deepEqual(overlapping, [], 'a tick in flight is not re-entered');
  assert.equal(h.state.prompts.length, 1, 'the first firing is waiting on the round');
  release();
  const results = await first;
  assert.deepEqual(results, [
    { triggerId: 't1', reason: 'completed' },
    { triggerId: 't2', reason: 'completed' },
  ]);
  assert.equal(h.state.runs.length, 2);
});

test('scheduler: a failing due list rejects the tick and releases the guard', async () => {
  const h = harness({ due: [trigger()] });
  let explode = true;
  h.store.due = () => {
    if (explode) throw new Error('database closed');
    return [trigger()];
  };

  await assert.rejects(h.scheduler.tick(5_000), /database closed/);
  explode = false;
  const results = await h.scheduler.tick(5_000);
  assert.deepEqual(results, [{ triggerId: 't1', reason: 'completed' }]);
});

test('scheduler: a failed persist is reported, not thrown out of the firing', async () => {
  const h = harness({
    persist: () => { throw new Error('disk full'); },
  });
  const result = await h.scheduler.fire('t1');
  assert.equal(result.reason, 'completed');
  assert.deepEqual(h.state.errors, ['persist after trigger failed: disk full']);
});

test('scheduler: start arms one timer, ticks on it, reports tick failures and stops cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = harness({ due: [trigger()] });
  let dueCalls = 0;
  let dueError: Error | null = null;
  h.store.due = () => {
    dueCalls += 1;
    if (dueError) throw dueError;
    return [trigger()];
  };

  h.scheduler.start(10);
  h.scheduler.start(10);
  t.mock.timers.tick(999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dueCalls, 0, 'the interval is clamped to at least one second');

  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dueCalls, 1, 'the timer drives one tick per interval');

  dueError = new Error('database closed');
  t.mock.timers.tick(1_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dueCalls, 2);
  assert.deepEqual(h.state.errors, ['trigger tick failed: database closed']);

  h.scheduler.stop();
  h.scheduler.stop();
  t.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dueCalls, 2, 'a stopped timer does not fire');
});
