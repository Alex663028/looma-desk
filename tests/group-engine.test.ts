import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GroupEngine,
  GroupEngineError,
  MAX_ROUND_TURNS,
  MAX_SEEN_EVENT_IDS_PER_GROUP,
} from '../src/core/conversation/group-engine.ts';
import { MockAgentAdapter, type AgentAdapter, type AgentInvocation, type AgentReply } from '../src/core/adapters/agent-adapter.ts';
import { CollectingEventSink } from '../src/core/events.ts';
import { selectNextSpeaker } from '../src/core/conversation/turn-policy.ts';

const agents = ['a1', 'a2', 'a3'];

function makeEngine(opts: { maxTokens?: number | null; maxTurns?: number | null; timeoutMs?: number | null } = {}) {
  const adapter = new MockAgentAdapter();
  const sink = new CollectingEventSink();
  const engine = new GroupEngine({ adapter, sink });
  const group = engine.createGroup({
    title: 'Product room',
    agentIds: agents,
    turnPolicy: { kind: 'round-robin', maxTurnsPerRound: 3, maxRelayDepth: 3, hostAgentId: null },
    budget: {
      maxTokens: opts.maxTokens ?? null,
      maxCost: null,
      maxTurns: opts.maxTurns ?? null,
      timeoutMs: opts.timeoutMs ?? null,
    },
  });
  return { engine, group, adapter, sink };
}

const human = { eventId: 'evt-1', author: { kind: 'human' } as const, body: 'Ship it', mentions: [] };

test('F2: requires 1-6 distinct agents (duplicates are de-duplicated)', () => {
  const e = new GroupEngine({ adapter: new MockAgentAdapter() });
  assert.throws(() => e.createGroup({ title: 'x', agentIds: [] }), GroupEngineError);
  const single = e.createGroup({ title: 'solo', agentIds: ['only-one'] });
  assert.equal(single.members.length, 1);
  const dedup = e.createGroup({ title: 'x', agentIds: ['a', 'a', 'b'] });
  assert.equal(dedup.members.length, 2);
  assert.throws(() => e.createGroup({ title: 'x', agentIds: ['1', '2', '3', '4', '5', '6', '7'] }), GroupEngineError);
});

test('F2: round-robin produces distinct replies from each agent', async () => {
  const { engine, group } = makeEngine();
  const result = await engine.runRound(group.id, human);
  assert.equal(result.turns, 3);
  assert.equal(result.stopReason, 'completed');
  const bodies = result.messages.filter((m) => m.author.kind === 'agent').map((m) => m.body);
  assert.equal(new Set(bodies).size, 3);
  assert.ok(bodies.some((b) => b.includes('a1')));
  assert.ok(bodies.some((b) => b.includes('a2')));
  assert.ok(bodies.some((b) => b.includes('a3')));
});

test('F2: duplicate eventId is idempotent (no second message, no second inference)', async () => {
  const { engine, group, adapter } = makeEngine();
  const a = await engine.runRound(group.id, human);
  const callsAfterFirst = adapter.calls;
  const b = await engine.runRound(group.id, human);
  assert.equal(adapter.calls, callsAfterFirst, 'no extra inference on replay');
  assert.equal(b.turns, a.turns, 'replay reports the committed round, not a synthetic zero-turn result');
  assert.deepEqual(b.messages.map((m) => m.id), a.messages.map((m) => m.id));
  assert.equal(b.replayed, true);
  assert.equal(engine.history(group.id).length, a.messages.length);
});

test('F2: an in-flight retry joins the original round instead of returning a synthetic completion', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const startedP = new Promise<void>((resolve) => { started = resolve; });
  const adapter: AgentAdapter = {
    id: 'gated-replay',
    capabilities: () => ['chat'],
    async invoke() {
      started();
      await gate;
      return {
        body: 'the real answer',
        usage: { tokensIn: 2, tokensOut: 2, cost: 0, costEstimated: true },
        blocked: false,
      };
    },
    cancel() {},
  };
  const engine = new GroupEngine({ adapter });
  const group = engine.createGroup({ title: 'replay', agentIds: ['a', 'b'], budget: { maxTurns: 1 } });
  const first = engine.runRound(group.id, human);
  await startedP;
  const second = engine.runRound(group.id, human);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.stopReason, 'turn-limit');
  assert.equal(b.stopReason, a.stopReason);
  assert.equal(b.replayed, true);
  assert.equal(b.turns, a.turns);
  assert.deepEqual(b.messages.map((m) => m.id), a.messages.map((m) => m.id));
});

test('F2: tiny token cap stops the round before another inference', async () => {
  const { engine, group, adapter, sink } = makeEngine({ maxTokens: 20 });
  const result = await engine.runRound(group.id, human);
  assert.equal(result.stopReason, 'budget');
  assert.equal(adapter.calls, 0);
  assert.ok(sink.ofType('group.budget-exceeded').length > 0);
});

test('F2: turn cap is enforced', async () => {
  const { engine, group } = makeEngine({ maxTurns: 2 });
  const result = await engine.runRound(group.id, human);
  assert.equal(result.turns, 2);
  assert.equal(result.stopReason, 'turn-limit');
});

test('F2: timeout stops the round', async () => {
  let t = 0;
  const clock = () => (t += 1000);
  const adapter = new MockAgentAdapter();
  const e = new GroupEngine({ adapter, clock });
  const g = e.createGroup({
    title: 'timeout',
    agentIds: agents,
    budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: 500 },
  });
  const result = await e.runRound(g.id, human);
  assert.equal(result.stopReason, 'timeout');
});

test('F2: stop() cancels work', () => {
  const { engine, group } = makeEngine();
  engine.stop(group.id);
  assert.equal(engine.cancelled.has(group.id), true);
});

test('F2: export/restore preserves history and idempotency keys', async () => {
  const { engine, group } = makeEngine();
  await engine.runRound(group.id, human);
  const snapshot = engine.export(group.id);
  const e2 = new GroupEngine({ adapter: new MockAgentAdapter() });
  e2.restore(snapshot);
  assert.equal(e2.history(group.id).length, snapshot.messages.length);
  const replay = e2.submit(group.id, { eventId: 'evt-1', author: { kind: 'human' }, body: 'different' });
  assert.equal(replay.body, 'Ship it', 'restored event returns the original message');
});

test('F2: mention policy only addresses mentioned agents', () => {
  const policy = { kind: 'mention' as const, hostAgentId: null, maxTurnsPerRound: 6, maxRelayDepth: 3 };
  const members = agents.map((agentId) => ({ agentId, joinedAt: 0, role: 'member' as const }));
  assert.equal(selectNextSpeaker({ policy, members, turnIndex: 0, mentions: ['a2'], lastSpeakerId: null, relayDepth: 0 }), 'a2');
  assert.equal(selectNextSpeaker({ policy, members, turnIndex: 1, mentions: ['a2'], lastSpeakerId: 'a2', relayDepth: 1 }), null);
});

test('F2: context window mentions-only filters other agents messages', async () => {
  const adapter = new MockAgentAdapter();
  const e = new GroupEngine({ adapter });
  const g = e.createGroup({ title: 'ctx', agentIds: agents, contextWindow: 'mentions-only' });
  e.submit(g.id, { eventId: 'e1', author: { kind: 'human' }, body: 'for a2', mentions: ['a2'] });
  e.submit(g.id, { eventId: 'e2', author: { kind: 'agent', agentId: 'a3' }, body: 'private to a3', mentions: [] });
  const ctxA2 = e.buildContext(g.id, 'a2').text;
  const ctxA1 = e.buildContext(g.id, 'a1').text;
  assert.ok(ctxA2.includes('for a2'));
  assert.ok(!ctxA2.includes('private to a3'));
  assert.ok(!ctxA1.includes('private to a3'));
});

test('budget: unknown pricing fails closed only when a cost cap exists', async () => {
  const adapter = new MockAgentAdapter();
  const unknownPrice = new GroupEngine({ adapter, priceFor: () => null });
  const capped = unknownPrice.createGroup({
    title: 'cost unknown', agentIds: agents,
    budget: { maxTokens: null, maxCost: 1, maxTurns: null, timeoutMs: null },
  });
  const stopped = await unknownPrice.runRound(capped.id, human);
  assert.equal(stopped.stopReason, 'budget');
  assert.equal(adapter.calls, 0, 'no request is sent when its cost cannot be bounded');

  // Without a cost cap the same provider remains usable. This is deliberate: the
  // token estimate is still enforced, and actual usage is recorded after the reply.
  const uncapped = unknownPrice.createGroup({ title: 'uncapped', agentIds: agents });
  const completed = await unknownPrice.runRound(uncapped.id, { ...human, eventId: 'uncapped' });
  assert.equal(completed.stopReason, 'completed');
  assert.equal(adapter.calls, 3);
});

test('budget: a paid reply above the estimate is retained and counted before stopping', async () => {
  const adapter: AgentAdapter = {
    id: 'underestimating',
    capabilities: () => ['chat'],
    cancel: () => {},
    invoke: async (): Promise<AgentReply> => ({
      body: 'paid answer', blocked: false,
      usage: { tokensIn: 10, tokensOut: 10_000, cost: 2 },
    }),
  };
  const e = new GroupEngine({
    adapter,
    estimatedOutputTokens: 1,
    priceFor: () => ({ input: 0, output: 1 }),
  });
  const g = e.createGroup({
    title: 'overrun', agentIds: agents,
    budget: { maxTokens: null, maxCost: 1, maxTurns: null, timeoutMs: null },
  });
  const result = await e.runRound(g.id, human);
  assert.equal(result.stopReason, 'budget');
  assert.equal(result.turns, 1);
  assert.ok(result.messages.some((m) => m.body === 'paid answer'));
  assert.equal(e.history(g.id).at(-1)?.body, 'paid answer', 'the reply stays in history');
  assert.equal(e.ledger.usageOf(g.id).cost, 2);
  assert.equal(e.ledger.isHardStopped(g.id), true);

  const next = await e.runRound(g.id, { ...human, eventId: 'next-round' });
  assert.equal(next.stopReason, 'budget');
  assert.equal(next.turns, 0, 'the hard stop prevents another paid request');
});

test('budget: raising caps releases a stop only when existing usage fits', async () => {
  const { engine, group } = makeEngine();
  engine.ledger.record(group.id, { tokensIn: 100, tokensOut: 50, cost: 0.02 });
  engine.updateBudget(group.id, { maxTokens: 100 });
  assert.equal(engine.isBlockedByBudget(group.id), true, '150 tokens already spent cannot fit 100');

  engine.updateBudget(group.id, { maxTokens: 150 });
  assert.equal(engine.isBlockedByBudget(group.id), false, 'a cap equal to actual spend fits');

  engine.updateBudget(group.id, { maxCost: 0.01 });
  assert.equal(engine.isBlockedByBudget(group.id), true, 'the cost cap is checked independently');
  engine.updateBudget(group.id, { maxCost: 0.02 });
  assert.equal(engine.isBlockedByBudget(group.id), false);
});

test('activity: reports each agent around its adapter call, and balances every exit', async () => {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const adapter: AgentAdapter = {
    id: 'gated',
    capabilities: () => [],
    cancel: () => {},
    invoke: async (invocation: AgentInvocation): Promise<AgentReply> => {
      calls += 1;
      if (calls === 1) enter();
      await gate;
      return { body: `from ${invocation.agentId}`, blocked: false, usage: { tokensIn: 1, tokensOut: 1, cost: 0 } };
    },
  };
  const events: string[] = [];
  const e = new GroupEngine({
    adapter,
    onAgentActivity: (agentId, active) => { events.push(`${agentId}:${active ? 'on' : 'off'}`); },
  });
  const g = e.createGroup({
    title: 'activity',
    agentIds: agents,
    turnPolicy: { kind: 'round-robin', maxTurnsPerRound: 3, maxRelayDepth: 3, hostAgentId: null },
  });

  const round = e.runRound(g.id, human);
  await entered;
  assert.deepEqual(events, ['a1:on'], 'the first agent is reported while its call is still open');
  release();
  await round;

  // Every "on" must be closed by an "off", in order, for every speaker.
  assert.deepEqual(events, ['a1:on', 'a1:off', 'a2:on', 'a2:off', 'a3:on', 'a3:off']);
});

test('activity: a blocked adapter still reports the agent as finished', async () => {
  const events: string[] = [];
  const e = new GroupEngine({
    adapter: {
      id: 'throws',
      capabilities: () => [],
      cancel: () => {},
      invoke: async (): Promise<AgentReply> => { throw new Error('no key'); },
    },
    onAgentActivity: (agentId, active) => { events.push(`${agentId}:${active ? 'on' : 'off'}`);
    },
  });
  const g = e.createGroup({ title: 'boom', agentIds: agents });
  const result = await e.runRound(g.id, human);
  assert.equal(result.stopReason, 'adapter-blocked');
  assert.deepEqual(events, ['a1:on', 'a1:off']);
});

test('activity: a throwing observer cannot break a paid turn', async () => {
  const e = new GroupEngine({
    adapter: new MockAgentAdapter(),
    onAgentActivity: () => { throw new Error('observer bug'); },
  });
  const g = e.createGroup({ title: 'observer', agentIds: agents });
  const result = await e.runRound(g.id, human);
  assert.equal(result.stopReason, 'completed');
  assert.equal(result.turns, 3);
});

test('budget: invalid caps are rejected without changing the stored budget', () => {
  const { engine, group } = makeEngine();
  for (const patch of [
    { maxTokens: 1.5 },
    { maxTokens: Number.MAX_SAFE_INTEGER + 1 },
    { maxTurns: 0 },
    { timeoutMs: -1 },
    { timeoutMs: Number.NaN },
    { maxCost: Number.POSITIVE_INFINITY },
    { maxCost: 0 },
  ]) {
    assert.throws(() => engine.updateBudget(group.id, patch), GroupEngineError);
  }
  assert.deepEqual(engine.require(group.id).budget, {
    maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null,
  });
});

test('M6: an unbounded round still ends at the absolute turn ceiling', async () => {
  const adapter = new MockAgentAdapter();
  const engine = new GroupEngine({ adapter });
  const group = engine.createGroup({
    title: 'runaway',
    agentIds: agents,
    turnPolicy: { kind: 'round-robin', maxTurnsPerRound: 10_000, maxRelayDepth: 10_000, hostAgentId: null },
    budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
  });
  const result = await engine.runRound(group.id, human);
  assert.equal(result.turns, MAX_ROUND_TURNS);
  assert.equal(result.stopReason, 'hard-cap');
  assert.equal(adapter.calls, MAX_ROUND_TURNS);
  assert.equal(engine.history(group.id).length, MAX_ROUND_TURNS + 1);
});

test('L4: seen event ids stay bounded per group and keep recent replays idempotent', () => {
  const engine = new GroupEngine({ adapter: new MockAgentAdapter() });
  const group = engine.createGroup({ title: 'bounded', agentIds: agents });
  const total = MAX_SEEN_EVENT_IDS_PER_GROUP + 50;
  for (let i = 0; i < total; i += 1) {
    engine.submit(group.id, { eventId: `e-${i}`, author: { kind: 'human' }, body: `m${i}` });
  }
  const prefix = `${group.id}::`;
  const keys = [...engine.seenEventIds.keys()].filter((key) => key.startsWith(prefix));
  assert.equal(keys.length, MAX_SEEN_EVENT_IDS_PER_GROUP);
  assert.equal(engine.seenEventIds.has(`${prefix}e-0`), false);
  assert.equal(engine.seenEventIds.has(`${prefix}e-${total - 1}`), true);
  const replay = engine.submit(group.id, { eventId: `e-${total - 1}`, author: { kind: 'human' }, body: 'different' });
  assert.equal(replay.body, `m${total - 1}`);
  assert.equal(engine.history(group.id).length, total);

  const snapshot = engine.export(group.id);
  const restored = new GroupEngine({ adapter: new MockAgentAdapter() });
  restored.restore(snapshot);
  const restoredKeys = [...restored.seenEventIds.keys()].filter((key) => key.startsWith(prefix));
  assert.equal(restoredKeys.length, MAX_SEEN_EVENT_IDS_PER_GROUP);
  assert.equal(restored.seenEventIds.has(`${prefix}e-${total - 1}`), true);
  assert.equal(restored.history(group.id).length, total, 'the timeline itself is not pruned');
});
