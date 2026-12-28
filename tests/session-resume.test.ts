// Session continuity and the one-line agent status.
//
// Compaction throws context away; a provider session keeps it. These tests defend
// the two properties that make the difference real: a resume-capable adapter is
// handed the handle it returned last time and only the messages it has not seen,
// and that handle survives a restart. An adapter that cannot resume must keep
// receiving the whole window — a wrong resume is worse than no resume.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupEngine } from '../src/core/conversation/group-engine.ts';
import { SessionRefStore, SessionRefError } from '../src/core/conversation/session-refs.ts';
import type { AgentAdapter, AgentInvocation, AgentReply } from '../src/core/adapters/agent-adapter.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const emptyUsage = { tokensIn: 1, tokensOut: 1, cost: 0, costEstimated: true };

/** Records exactly what the engine sent, so context trimming can be asserted. */
class RecordingAdapter implements AgentAdapter {
  id = 'recording';
  resume: boolean;
  calls: AgentInvocation[] = [];

  constructor(resume: boolean) {
    this.resume = resume;
  }

  capabilities(): string[] {
    return this.resume ? ['chat', 'session:resume'] : ['chat'];
  }

  supports(capability: string): boolean {
    return this.capabilities().includes(capability);
  }

  async invoke(request: AgentInvocation): Promise<AgentReply> {
    this.calls.push({ ...request });
    return {
      body: `answer ${this.calls.length} from ${request.agentId}`,
      usage: emptyUsage,
      blocked: false,
      ...(this.resume ? { sessionRef: `s-${request.agentId}-${this.calls.length}`, resumedFrom: request.sessionRef ?? null } : {}),
    };
  }

  cancel(): void {}
}

function engineWith(resume: boolean) {
  const adapter = new RecordingAdapter(resume);
  const statuses: { agentId: string; comment: string; state: string }[] = [];
  const engine = new GroupEngine({
    adapter,
    sessionRefs: new SessionRefStore(),
    onAgentStatus: (line) => { statuses.push({ agentId: line.agentId, comment: line.comment, state: line.state }); },
  });
  const group = engine.createGroup({
    title: 'Room',
    agentIds: ['a1', 'a2'],
    turnPolicy: { kind: 'round-robin', maxTurnsPerRound: 2, maxRelayDepth: 3, hostAgentId: null },
    budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
  });
  return { engine, group, adapter, statuses };
}

test('session: a resume-capable adapter gets the handle it returned, and only the delta', async () => {
  const { engine, group, adapter } = engineWith(true);
  await engine.runRound(group.id, { eventId: 'e1', author: { kind: 'human' }, body: 'FIRST INSTRUCTION', mentions: [] });
  const secondAsA1 = adapter.calls.findIndex((c) => c.agentId === 'a1');
  assert.equal(adapter.calls[secondAsA1]?.sessionRef, null, 'first turn has no handle to continue');

  adapter.calls.length = 0;
  await engine.runRound(group.id, { eventId: 'e2', author: { kind: 'human' }, body: 'SECOND INSTRUCTION', mentions: [] });
  const followUp = adapter.calls.find((c) => c.agentId === 'a1');
  assert.ok(followUp, 'a1 spoke in the second round');
  assert.equal(followUp.sessionRef, 's-a1-1', 'the stored handle is handed back verbatim');
  assert.equal(followUp.context.includes('FIRST INSTRUCTION'), false, 'already-seen messages are not re-sent');
  assert.ok(followUp.context.includes('SECOND INSTRUCTION'), 'the new instruction is still delivered');
});

test('session: an adapter without the capability still receives the full window', async () => {
  const { engine, group, adapter } = engineWith(false);
  await engine.runRound(group.id, { eventId: 'e1', author: { kind: 'human' }, body: 'FIRST INSTRUCTION', mentions: [] });
  adapter.calls.length = 0;
  await engine.runRound(group.id, { eventId: 'e2', author: { kind: 'human' }, body: 'SECOND INSTRUCTION', mentions: [] });
  const followUp = adapter.calls.find((c) => c.agentId === 'a1');
  assert.ok(followUp);
  assert.equal('sessionRef' in (followUp as object), false, 'no handle is offered to a stateless adapter');
  assert.ok(followUp.context.includes('FIRST INSTRUCTION'), 'history is replayed in full');
});

test('session: a stale handle falls back to the full window instead of sending nothing', async () => {
  const store = new SessionRefStore();
  const adapter = new RecordingAdapter(true);
  const engine = new GroupEngine({ adapter, sessionRefs: store });
  const group = engine.createGroup({
    title: 'Room',
    agentIds: ['a1', 'a2'],
    budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
  });
  // A handle whose message is not in this transcript (a replaced conversation).
  store.set({ groupId: group.id, agentId: 'a1', ref: 'ghost', messageId: 'msg-that-does-not-exist' });
  await engine.runRound(group.id, { eventId: 'e1', author: { kind: 'human' }, body: 'ONLY INSTRUCTION', mentions: [] });
  const first = adapter.calls.find((c) => c.agentId === 'a1');
  assert.ok(first);
  assert.equal(first.sessionRef, 'ghost');
  assert.ok(first.context.includes('ONLY INSTRUCTION'), 'the transcript is sent when the handle cannot be placed');
});

test('session store: empty and oversized handles are refused rather than stored', () => {
  const store = new SessionRefStore();
  assert.throws(() => store.set({ groupId: 'g', agentId: 'a', ref: '   ', messageId: 'm' }), SessionRefError);
  assert.throws(
    () => store.set({ groupId: 'g', agentId: 'a', ref: 'x'.repeat(513), messageId: 'm' }),
    SessionRefError,
  );
  assert.equal(store.list().length, 0);
  const kept = store.set({ groupId: 'g', agentId: 'a', ref: 'ok', messageId: 'm' });
  assert.equal(kept.ref, 'ok');
  assert.equal(store.clear('g', 'a'), true);
  assert.equal(store.get('g', 'a'), null);
});

test('session store: restore drops rows that could not be resumed', () => {
  const store = new SessionRefStore();
  const restored = store.restore([
    { groupId: 'g', agentId: 'a', ref: 'good', messageId: 'm1', updatedAt: 1 },
    { groupId: 'g', agentId: 'b', ref: '', messageId: 'm2', updatedAt: 1 },
  ] as never);
  assert.equal(restored, 1);
  assert.deepEqual(store.list().map((r) => r.agentId), ['a']);
});

test('session: the handle survives a restart and is used by the next turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-session-'));
  const dbPath = join(dir, 'state.sqlite');
  const first = new RecordingAdapter(true);
  const host = new AppHost({ dbPath, adapter: first, clock: () => 1_700_000_000_000 });
  const agentA = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
  const agentB = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [agentA.id, agentB.id] }) as { id: string };
  try {
    await host.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'e1', body: 'hello' });
    const stored = host.sessionRefs.get(group.id, agentA.id);
    assert.ok(stored, 'a handle was recorded during the round');
    host.close();

    const second = new RecordingAdapter(true);
    const reopened = new AppHost({ dbPath, adapter: second });
    try {
      assert.equal(reopened.restore() > 0, true);
      assert.equal(reopened.sessionRefs.get(group.id, agentA.id)?.ref, stored.ref, 'the handle is read back');
      await reopened.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'e2', body: 'again' });
      const resumed = second.calls.find((c) => c.agentId === agentA.id);
      assert.equal(resumed?.sessionRef, stored.ref);
      assert.equal(resumed?.context.includes('hello'), false, 'history before the handle is not re-sent');
    } finally { reopened.close(); }
  } finally {
    try { host.close(); } catch { /* already closed */ }
  }
});

test('status: one line per agent, reported on start and on completion', async () => {
  const { engine, group, statuses } = engineWith(true);
  await engine.runRound(group.id, { eventId: 'e1', author: { kind: 'human' }, body: 'do the thing', mentions: [] });
  const a1 = statuses.filter((s) => s.agentId === 'a1');
  assert.deepEqual(a1.map((s) => s.state), ['in-progress', 'completed']);
  assert.ok(a1[1]?.comment.includes('answer'), 'the completion line carries the reply preview');
});

test('status: the host keeps the last line per agent across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-status-'));
  const dbPath = join(dir, 'state.sqlite');
  const adapter = new RecordingAdapter(false);
  const host = new AppHost({ dbPath, adapter });
  const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
  const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
  try {
    await host.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'e1', body: 'go' });
    const live = await host.dispatch(IPC_CHANNELS.agentStatus, null as never) as { agentId: string; state: string }[];
    assert.equal(live.length, 2);
    assert.ok(live.every((line) => line.state === 'completed'));
    host.close();

    const reopened = new AppHost({ dbPath, adapter: new RecordingAdapter(false) });
    try {
      reopened.restore();
      const restored = await reopened.dispatch(IPC_CHANNELS.agentStatus, null as never) as { agentId: string }[];
      assert.deepEqual(restored.map((l) => l.agentId).sort(), [a.id, b.id].sort());
    } finally { reopened.close(); }
  } finally {
    try { host.close(); } catch { /* already closed */ }
  }
});
