// Tasks, dispatches and the rule that decides when work is finished.
//
// A conversation records who spoke; it cannot say who owes what. These tests defend
// the two properties that make a task board more than a to-do list: a task becomes
// dispatchable only when its dependencies are done, and only the attempt that is
// currently running may complete it. Everything else here — escalation after
// repeated failure, refusing to delete a task someone depends on, recovery after a
// crash — follows from those two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskBoard, TaskError } from '../src/core/tasks/task-board.ts';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { AgentAdapter, AgentInvocation, AgentReply } from '../src/core/adapters/agent-adapter.ts';

const emptyUsage = { tokensIn: 1, tokensOut: 1, cost: 0, costEstimated: true };

/** Answers every turn, so a dispatched task has something to complete. */
class AnsweringAdapter implements AgentAdapter {
  id = 'answering';
  calls: AgentInvocation[] = [];
  blocked = false;
  throws = false;

  capabilities(): string[] { return ['chat']; }

  async invoke(request: AgentInvocation): Promise<AgentReply> {
    this.calls.push({ ...request });
    if (this.throws) throw new Error('provider unreachable');
    if (this.blocked) {
      return { body: 'I need permission to continue', usage: emptyUsage, blocked: true, statusComment: 'waiting for a person' };
    }
    return { body: `did ${request.prompt}`.slice(0, 80), usage: emptyUsage, blocked: false, statusComment: 'finished' };
  }

  cancel(): void {}
}

/** A board with a predictable clock and ids, so a test can name an id before it exists. */
function board(maxAttempts?: number) {
  let tick = 1_700_000_000_000;
  let n = 0;
  return new TaskBoard({
    clock: () => (tick += 1000),
    idFactory: (prefix) => `${prefix}-${++n}`,
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  });
}

test('task: a task with an unfinished dependency stays pending until it completes', () => {
  const b = board();
  const first = b.create({ groupId: 'g', title: 'Design the schema' });
  const second = b.create({ groupId: 'g', title: 'Write the store', dependsOn: [first.id] });
  assert.equal(first.status, 'ready');
  assert.equal(second.status, 'pending', 'a dependent task does not start on its own');

  assert.throws(() => b.dispatch(second.id, 'a1'), TaskError, 'a pending task cannot be dispatched');
  const d = b.dispatch(first.id, 'a1');
  b.complete(first.id, { dispatchId: d.id });
  assert.equal(b.get(second.id)?.status, 'ready', 'finishing the dependency releases the dependent task');
});

test('task: a dependency that does not exist, or points at itself, is refused', () => {
  const b = board();
  assert.throws(() => b.create({ groupId: 'g', title: 'Orphan', dependsOn: ['nope'] }), TaskError);
  // The next id is `task-1`; naming it as its own dependency closes a loop that the
  // board could never resolve, so it is rejected instead of stored.
  assert.throws(() => b.create({ groupId: 'g', title: 'Loop', dependsOn: ['task-1'] }), TaskError);
  assert.equal(b.list().length, 0, 'neither failure leaves a half-created row behind');
});

test('task: only one dispatch is active at a time', () => {
  const b = board();
  const t = b.create({ groupId: 'g', title: 'Ship it' });
  const first = b.dispatch(t.id, 'a1');
  assert.equal(first.attempt, 1);
  assert.equal(b.get(t.id)?.status, 'dispatched');
  assert.throws(() => b.dispatch(t.id, 'a2'), TaskError, 'a second dispatch would fork the work');
  assert.equal(b.activeDispatch(t.id)?.id, first.id);
});

test('task: a stale or duplicated completion is refused, not ignored', () => {
  const b = board();
  const t = b.create({ groupId: 'g', title: 'Ship it' });
  const first = b.dispatch(t.id, 'a1');
  b.complete(t.id, { dispatchId: first.id, note: 'done' });
  assert.equal(b.get(t.id)?.status, 'completed');
  assert.throws(() => b.complete(t.id, { dispatchId: first.id }), TaskError, 'a duplicate report must not count');

  const second = b.create({ groupId: 'g', title: 'Other' });
  const attempt = b.dispatch(second.id, 'a1');
  b.block(second.id, 'a person took it back');
  assert.equal(b.listDispatches(second.id)[0]?.status, 'abandoned');
  assert.throws(
    () => b.complete(second.id, { dispatchId: attempt.id }),
    TaskError,
    'an abandoned attempt cannot finish work someone else took over',
  );

  const other = b.create({ groupId: 'g', title: 'Third' });
  const foreign = b.dispatch(other.id, 'a1');
  assert.throws(() => b.complete(second.id, { dispatchId: foreign.id }), TaskError, 'a dispatch belongs to exactly one task');
});

test('task: repeated failures escalate to a person instead of retrying forever', () => {
  const b = board(2);
  const t = b.create({ groupId: 'g', title: 'Flaky' });
  const one = b.dispatch(t.id, 'a1');
  b.fail(t.id, { dispatchId: one.id, reason: 'first failure' });
  assert.equal(b.get(t.id)?.status, 'ready', 'a single failure is retryable');
  const two = b.dispatch(t.id, 'a1');
  assert.equal(two.attempt, 2);
  const after = b.fail(t.id, { dispatchId: two.id, reason: 'same failure' });
  assert.equal(after.status, 'blocked');
  assert.match(after.blockedReason ?? '', /Gave up after 2 attempts/);
  assert.throws(() => b.dispatch(t.id, 'a1'), TaskError, 'a blocked task waits for a person');

  const released = b.unblock(t.id);
  assert.equal(released.status, 'ready');
  assert.equal(released.blockedReason, null);
  assert.equal(b.dispatch(t.id, 'a1').attempt, 3, 'the attempt count keeps growing across releases');
});

test('task: dispatch history and removal stay isolated per task', () => {
  const b = board(5);
  const first = b.create({ groupId: 'g', title: 'First' });
  const second = b.create({ groupId: 'g', title: 'Second' });
  const a1 = b.dispatch(first.id, 'a1');
  const other = b.dispatch(second.id, 'a2');
  b.fail(first.id, { dispatchId: a1.id, reason: 'try again' });
  const a2 = b.dispatch(first.id, 'a1');
  assert.deepEqual(b.listDispatches(first.id).map((d) => d.id), [a1.id, a2.id]);
  assert.deepEqual(b.listDispatches(second.id).map((d) => d.id), [other.id]);
  assert.equal(b.activeDispatch(first.id)?.id, a2.id);
  assert.equal(b.activeDispatch(second.id)?.id, other.id);

  assert.equal(b.remove(second.id), true);
  assert.deepEqual(b.listDispatches(second.id), [], 'removing a task drops only its own dispatches');
  assert.equal(b.dispatches.has(other.id), false);
  assert.deepEqual(b.listDispatches(first.id).map((d) => d.id), [a1.id, a2.id]);

  const snapshot = b.export();
  const reopened = board(5);
  reopened.restore(snapshot);
  assert.equal(reopened.activeDispatch(first.id), null, 'a restored crash leftover is abandoned');
  assert.deepEqual(reopened.listDispatches(first.id).map((d) => d.id), [a1.id, a2.id]);
  assert.equal(reopened.get(first.id)?.status, 'ready');
});

test('task: a task another task depends on cannot be deleted', () => {
  const b = board();
  const first = b.create({ groupId: 'g', title: 'Base' });
  b.create({ groupId: 'g', title: 'Dependent', dependsOn: [first.id] });
  assert.throws(() => b.remove(first.id), TaskError);
  assert.equal(b.remove('no-such-task'), false);
});

test('task: a task left dispatched by a crash comes back ready and retryable', () => {
  const b = board();
  const t = b.create({ groupId: 'g', title: 'Interrupted' });
  b.dispatch(t.id, 'a1');
  const snapshot = b.export();

  const reopened = board();
  const restored = reopened.restore(snapshot);
  assert.equal(restored, 1);
  assert.equal(reopened.get(t.id)?.status, 'ready', 'nothing is in flight after a restart');
  assert.equal(reopened.listDispatches(t.id)[0]?.status, 'abandoned', 'the interrupted attempt is closed, not left running');
  assert.ok(reopened.dispatch(t.id, 'a1'), 'the interrupted work can be taken again');
});

test('task: restore drops rows that could not be used', () => {
  const b = board();
  const restored = b.restore({
    tasks: [
      {
        id: 't1', groupId: 'g', title: 'Keep me', status: 'ready', dependsOn: [], detail: '',
        ownerAgentId: null, blockedReason: null, resultNote: null, createdAt: 1, updatedAt: 1, closedAt: null,
      },
      { id: 't2', groupId: 'g', title: '   ', status: 'ready' },
      { groupId: 'g', title: 'no id', status: 'ready' },
    ],
    dispatches: [
      { id: 'd1', taskId: 't1', agentId: 'a1', attempt: 1, status: 'failed', startedAt: 1, endedAt: 2, note: null },
      { id: 'd2', taskId: 'gone', agentId: 'a1', attempt: 1, status: 'running', startedAt: 1, endedAt: null, note: null },
    ],
  } as never);
  assert.equal(restored, 1);
  assert.deepEqual(b.list().map((t) => t.id), ['t1']);
  assert.deepEqual(b.listDispatches('t1').map((d) => d.id), ['d1'], 'a dispatch without its task is dropped');
});

test('task: restore refuses invalid statuses and recomputes dependency readiness', () => {
  const b = board();
  const base = { detail: '', ownerAgentId: null, blockedReason: null, resultNote: null, createdAt: 1, updatedAt: 1, closedAt: null, dependsOn: [] };
  const restored = b.restore({
    tasks: [
      { ...base, id: 'done', groupId: 'g', title: 'Done', status: 'completed' },
      { ...base, id: 'waiting', groupId: 'g', title: 'Waiting', status: 'ready', dependsOn: ['done'] },
      { ...base, id: 'blocked-by-dep', groupId: 'g', title: 'Blocked by dep', status: 'ready', dependsOn: ['open'] },
      { ...base, id: 'open', groupId: 'g', title: 'Open', status: 'ready' },
      { ...base, id: 'bad', groupId: 'g', title: 'Bad status', status: 'mystery' },
      { ...base, id: 'dispatched', groupId: 'g', title: 'Dispatched', status: 'dispatched', ownerAgentId: 'a1' },
    ],
    dispatches: [
      { id: 'd-bad', taskId: 'dispatched', agentId: 'a1', attempt: 1, status: 'flying', startedAt: 1, endedAt: null, note: null },
      { id: 'd-good', taskId: 'open', agentId: 'a1', attempt: 1, status: 'completed', startedAt: 1, endedAt: 2, note: 'done' },
      { id: 'd-nobody', taskId: 'open', agentId: '   ', attempt: 2, status: 'failed', startedAt: 3, endedAt: 4, note: null },
    ],
  } as never);
  assert.equal(restored, 5);
  assert.equal(b.get('waiting')?.status, 'ready');
  assert.equal(b.get('blocked-by-dep')?.status, 'pending', 'a ready task with an unfinished dependency becomes pending');
  assert.equal(b.get('bad'), null, 'an unknown task status is dropped, not coerced');
  assert.deepEqual(b.listDispatches('dispatched'), [], 'an unknown dispatch status is dropped');
  assert.equal(b.get('dispatched')?.status, 'ready', 'with no valid running dispatch the task is dispatchable again');
  assert.deepEqual(b.listDispatches('open').map((d) => d.id), ['d-good'], 'a dispatch without an agent is dropped');
});

test('task: runTask dispatches the owner, commits the answer and closes the task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const adapter = new AnsweringAdapter();
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId: group.id, title: 'Write the report', ownerAgentId: a.id,
    }) as { id: string };

    const result = await host.dispatch(IPC_CHANNELS.taskRun, { taskId: task.id }) as {
      task: { status: string; resultNote: string | null };
      dispatch: { status: string; agentId: string };
      messages: { author: { kind: string } }[];
    };
    assert.equal(result.task.status, 'completed');
    assert.equal(result.dispatch.status, 'completed');
    assert.equal(result.dispatch.agentId, a.id, 'the owner did the work, not the rotation');
    assert.ok(result.task.resultNote, 'the reply is kept as the result note');
    assert.deepEqual(adapter.calls.map((c) => c.agentId), [a.id], 'exactly one agent was asked');
    assert.equal(result.messages.filter((m) => m.author.kind === 'agent').length, 1);
  } finally { host.close(); }
});

test('task: a manual dispatch can be followed by run without being rejected as already dispatched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const adapter = new AnsweringAdapter();
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId: group.id, title: 'Dispatch then run', ownerAgentId: a.id,
    }) as { id: string };
    const dispatched = await host.dispatch(IPC_CHANNELS.taskDispatch, { taskId: task.id, agentId: a.id }) as { id: string };
    const result = await host.dispatch(IPC_CHANNELS.taskRun, { taskId: task.id }) as {
      task: { status: string }; dispatch: { id: string; status: string }; messages: unknown[];
    };
    assert.equal(result.task.status, 'completed');
    assert.equal(result.dispatch.id, dispatched.id, 'run continues the existing attempt');
    assert.equal(result.dispatch.status, 'completed');
    assert.equal(adapter.calls.length, 1);
  } finally { host.close(); }
});

test('task: a provider that refuses the turn leaves the task retryable and records the attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const adapter = new AnsweringAdapter();
  adapter.blocked = true;
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId: group.id, title: 'Try it', ownerAgentId: a.id,
    }) as { id: string };
    const result = await host.dispatch(IPC_CHANNELS.taskRun, { taskId: task.id }) as {
      task: { status: string }; reason: string;
    };
    assert.equal(result.task.status, 'ready', 'a refused turn is not a completed task');
    assert.notEqual(result.reason, 'completed');
    const dispatches = host.tasks.listDispatches(task.id);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]?.status, 'failed');
    assert.equal(host.tasks.activeDispatch(task.id), null, 'nothing stays in flight');
  } finally { host.close(); }
});

test('task: an adapter that throws does not leave the dispatch running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const adapter = new AnsweringAdapter();
  adapter.throws = true;
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId: group.id, title: 'Doomed', ownerAgentId: a.id,
    }) as { id: string };
    await host.dispatch(IPC_CHANNELS.taskRun, { taskId: task.id });
    assert.equal(host.tasks.activeDispatch(task.id), null, 'nothing is in flight after the failure');
    assert.equal(host.tasks.get(task.id)?.status, 'ready');
  } finally { host.close(); }
});

test('task: a task cannot be owned by, or dispatched to, an agent outside its group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter: new AnsweringAdapter() });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const outsider = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Outsider', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskCreate, { groupId: group.id, title: 'Nope', ownerAgentId: outsider.id }),
      /not a member/i,
    );
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, { groupId: group.id, title: 'Unowned' }) as { id: string };
    await assert.rejects(host.dispatch(IPC_CHANNELS.taskDispatch, { taskId: task.id, agentId: outsider.id }), /not a member/i);
    await assert.rejects(host.dispatch(IPC_CHANNELS.taskRun, { taskId: task.id }), /no owner/i);
  } finally { host.close(); }
});

test('task: the board survives a restart, including a task interrupted mid-dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const dbPath = join(dir, 'state.sqlite');
  const host = new AppHost({ dbPath, adapter: new AnsweringAdapter() });
  let groupId = '';
  let taskId = '';
  let interruptedId = '';
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    groupId = group.id;
    const done = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId, title: 'Finished', ownerAgentId: a.id,
    }) as { id: string };
    const interrupted = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId, title: 'Interrupted', ownerAgentId: a.id,
    }) as { id: string };
    taskId = done.id;
    interruptedId = interrupted.id;
    await host.dispatch(IPC_CHANNELS.taskRun, { taskId: done.id });
    // A crash during a dispatch: the row is on disk as `dispatched`, nothing is running.
    host.tasks.dispatch(interrupted.id, a.id);
    host.save();
  } finally { host.close(); }

  const reopened = new AppHost({ dbPath, adapter: new AnsweringAdapter() });
  try {
    assert.ok(reopened.restore() > 0);
    assert.equal(reopened.tasks.get(taskId)?.status, 'completed', 'finished work is still finished');
    assert.equal(reopened.tasks.get(interruptedId)?.status, 'ready', 'the interrupted task is dispatchable again');
    assert.equal(reopened.tasks.list(groupId).length, 2);
  } finally { reopened.close(); }
});

test('task: the summary counts what a person needs to see', () => {
  const b = board();
  const one = b.create({ groupId: 'g', title: 'one' });
  b.create({ groupId: 'g', title: 'two' });
  const three = b.create({ groupId: 'g', title: 'three' });
  const d = b.dispatch(three.id, 'a1');
  b.complete(three.id, { dispatchId: d.id });
  b.block(one.id, 'needs a decision');
  assert.deepEqual(b.summary('g'), { total: 3, ready: 1, dispatched: 0, completed: 1, blocked: 1 });
  assert.deepEqual(b.summary('other'), { total: 0, ready: 0, dispatched: 0, completed: 0, blocked: 0 });
});

test('task: malformed create and update input raises a displayable TaskError, not a TypeError', () => {
  const b = board();
  const cases: (() => unknown)[] = [
    () => b.create({ groupId: 'g', title: 42 } as never),
    () => b.create({ groupId: 'g', title: 'ok', detail: { text: 'x' } } as never),
    () => b.create({ groupId: 'g', title: 'ok', dependsOn: 'task-1' } as never),
    () => b.create({ groupId: 'g', title: 'ok', dependsOn: ['task-1', 7] } as never),
    () => b.create({ groupId: 'g', title: 'ok', ownerAgentId: 99 } as never),
    () => b.create({ groupId: 5, title: 'ok' } as never),
  ];
  for (const run of cases) {
    assert.throws(run, (error: unknown) => {
      assert.ok(error instanceof TaskError);
      assert.equal(error.safeToDisplay, true);
      assert.match(error.message, /must be|belongs to|list of task ids/);
      return true;
    });
  }
  assert.throws(() => b.create(undefined as never), TaskError);
  assert.equal(b.list().length, 0, 'rejected input never creates a row');

  const task = b.create({ groupId: 'g', title: 'Valid' });
  assert.throws(() => b.update(task.id, { title: 12 } as never), TaskError);
  assert.throws(() => b.update(task.id, { detail: false } as never), TaskError);
  assert.throws(() => b.update(task.id, { ownerAgentId: 12 } as never), TaskError);
  assert.throws(() => b.update(task.id, undefined as never), TaskError);
  assert.equal(b.get(task.id)?.title, 'Valid');
  assert.throws(() => b.dispatch(task.id, 12 as never), TaskError);
  assert.throws(() => b.complete(task.id, undefined as never), TaskError);
  assert.throws(() => b.fail(task.id, undefined as never), TaskError);
  assert.throws(() => b.block(task.id, { why: 'x' } as never), TaskError);
});

test('task: the local HTTP API answers malformed task input with the message, not 500', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>x</body></html>');
  const host = new AppHost({ dbPath: ':memory:', adapter: new AnsweringAdapter() });
  const token = 'TASKS-TEST-TOKEN';
  const server = new WebServer(host, { staticDir, port: 0, localToken: token });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, { groupId: group.id, title: 'Keep' }) as { id: string };

    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskCreate, { groupId: group.id, title: 42 } as never),
      (error: unknown) => {
        assert.ok(error instanceof TaskError);
        assert.equal(error.safeToDisplay, true);
        assert.match(error.message, /title must be a string/);
        return true;
      },
    );
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskCreate, { groupId: group.id, title: 'x', dependsOn: 'nope' } as never),
      (error: unknown) => {
        assert.ok(error instanceof TaskError);
        assert.match(error.message, /list of task ids/);
        return true;
      },
    );
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskUpdate, { taskId: task.id, title: { nope: true } } as never),
      (error: unknown) => {
        assert.ok(error instanceof TaskError);
        assert.match(error.message, /title must be a string/);
        return true;
      },
    );
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskCreate, { groupId: group.id, title: 'x', ownerAgentId: 7 } as never),
      (error: unknown) => {
        assert.ok(error instanceof TaskError);
        assert.match(error.message, /owner must be an agent id/);
        return true;
      },
    );

    const addr = await server.start();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': token },
      body: JSON.stringify({ channel: IPC_CHANNELS.taskUpdate, payload: { taskId: task.id, title: 9 } }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { error?: string };
    assert.match(body.error ?? '', /title must be a string/);
    assert.equal(host.tasks.get(task.id)?.title, 'Keep', 'the rejected edit left the task untouched');
  } finally {
    await server.stop();
    host.close();
  }
});

test('task channels: update, dispatch, complete, block, unblock, list and remove through the host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tasks-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), adapter: new AnsweringAdapter() });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const outsider = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Outsider', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const task = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId: group.id, title: 'Draft', detail: 'first pass',
    }) as { id: string; ownerAgentId: string | null };
    assert.equal(task.ownerAgentId, null);

    const updated = await host.dispatch(IPC_CHANNELS.taskUpdate, {
      taskId: task.id, title: 'Draft v2', detail: 'second pass', ownerAgentId: a.id,
    }) as { title: string; detail: string; ownerAgentId: string | null };
    assert.equal(updated.title, 'Draft v2');
    assert.equal(updated.detail, 'second pass');
    assert.equal(updated.ownerAgentId, a.id);

    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskUpdate, { taskId: task.id, ownerAgentId: 'ghost' }),
      /Unknown agent/,
    );
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskUpdate, { taskId: task.id, ownerAgentId: outsider.id }),
      /not a member of this group/,
    );

    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskDispatch, { taskId: task.id, agentId: '  ' }),
      /names the agent/,
    );
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskDispatch, { taskId: task.id, agentId: 'ghost' }),
      /Unknown agent/,
    );
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.taskDispatch, { taskId: task.id, agentId: outsider.id }),
      /not a member/,
    );

    const dispatch = await host.dispatch(IPC_CHANNELS.taskDispatch, {
      taskId: task.id, agentId: a.id,
    }) as { id: string; status: string; agentId: string };
    assert.equal(dispatch.status, 'running');
    assert.equal(dispatch.agentId, a.id);

    await assert.rejects(host.dispatch(IPC_CHANNELS.taskComplete, { taskId: task.id } as never), /dispatch id is required/);
    const completed = await host.dispatch(IPC_CHANNELS.taskComplete, {
      taskId: task.id, dispatchId: dispatch.id, note: 'shipped',
    }) as { status: string; resultNote: string | null };
    assert.equal(completed.status, 'completed');
    assert.equal(completed.resultNote, 'shipped');

    const dispatches = await host.dispatch(IPC_CHANNELS.taskDispatches, { taskId: task.id }) as {
      id: string; status: string;
    }[];
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]?.id, dispatch.id);
    assert.equal(dispatches[0]?.status, 'completed');

    const second = await host.dispatch(IPC_CHANNELS.taskCreate, {
      groupId: group.id, title: 'Needs a person',
    }) as { id: string };
    const blocked = await host.dispatch(IPC_CHANNELS.taskBlock, {
      taskId: second.id, reason: 'waiting for review',
    }) as { status: string; blockedReason: string | null };
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blockedReason, 'waiting for review');
    const unblocked = await host.dispatch(IPC_CHANNELS.taskUnblock, { taskId: second.id }) as {
      status: string; blockedReason: string | null;
    };
    assert.equal(unblocked.status, 'ready');
    assert.equal(unblocked.blockedReason, null);

    const removed = await host.dispatch(IPC_CHANNELS.taskRemove, { taskId: second.id }) as { removed: boolean };
    assert.equal(removed.removed, true);
    await assert.rejects(host.dispatch(IPC_CHANNELS.taskRemove, { taskId: second.id }), /Unknown task/);
  } finally {
    host.close();
  }
});
