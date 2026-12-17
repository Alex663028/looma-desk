import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constantTimeEqual, estimateTokens } from '../src/core/util.ts';
import { redactSecrets } from '../src/core/models/credentials.ts';
import { selectContext } from '../src/core/conversation/context-budget.ts';
import { TaskBoard, TaskError } from '../src/core/tasks/task-board.ts';
import type { Message } from '../src/contracts/domain.ts';

// Deterministic seeded PRNG (mulberry32): a failure replays from its printed seed.
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function int(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[int(rng, 0, values.length - 1)]!;
}

function randomString(rng: () => number, alphabet: string, min: number, max: number): string {
  const length = int(rng, min, max);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[int(rng, 0, alphabet.length - 1)]!;
  return out;
}

const ALPHANUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

test('properties: redactSecrets removes every known secret and is idempotent', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const rng = makeRng(seed);
    const known = Array.from({ length: int(rng, 1, 4) }, () => randomString(rng, ALPHANUM, 3, 18));
    const chunks: string[] = [];
    for (let i = 0; i < int(rng, 1, 8); i += 1) {
      chunks.push(randomString(rng, `${ALPHANUM} :;,_-`, 0, 15));
      if (rng() < 0.6) chunks.push(pick(rng, known));
      if (rng() < 0.2) chunks.push(`token=${randomString(rng, ALPHANUM, 4, 12)}`);
    }
    const input = chunks.join('');
    const output = redactSecrets(input, known);
    for (const secret of known) {
      assert.equal(output.includes(secret), false, `seed=${seed} leaked known secret`);
    }
    assert.equal(redactSecrets(output, known), output, `seed=${seed} redaction is not idempotent`);
  }
});

test('properties: constantTimeEqual agrees with equality and is symmetric', () => {
  const alphabet = 'ab\u0000\u00ff\u4e2d';
  for (let seed = 1; seed <= 500; seed += 1) {
    const rng = makeRng(seed);
    const a = randomString(rng, alphabet, 0, 12);
    const b = rng() < 0.5 ? a : randomString(rng, alphabet, 0, 12);
    const expected = a === b;
    assert.equal(constantTimeEqual(a, b), expected, `seed=${seed} ${JSON.stringify([a, b])}`);
    assert.equal(constantTimeEqual(b, a), expected, `seed=${seed} symmetry`);
    assert.equal(constantTimeEqual(a, a), true, `seed=${seed} reflexive`);
  }
});

function makeMessage(index: number, body: string): Message {
  return {
    id: `msg-${index}`,
    eventId: `event-${index}`,
    groupId: 'group-1',
    author: index % 3 === 0 ? { kind: 'human' } : { kind: 'agent', agentId: index % 3 === 1 ? 'a' : 'b' },
    body,
    kind: 'text',
    replyTo: null,
    mentions: [],
    createdAt: index,
    usage: null,
    inert: false,
  };
}

test('properties: context selection is a suffix that respects the recent floor and budget', () => {
  const names: Record<string, string> = { a: 'Ada', b: 'Bob' };
  for (let seed = 1; seed <= 200; seed += 1) {
    const rng = makeRng(seed);
    const messages = Array.from({ length: int(rng, 0, 25) }, (_, index) =>
      makeMessage(index, randomString(rng, 'abc def \u4e2d\u6587\n\t', 0, 120)));
    const config = {
      maxTokens: int(rng, 10, 600),
      keepRecent: int(rng, 0, 8),
      reserveForReply: int(rng, 0, 120),
      digestMaxTokens: int(rng, 0, 150),
    };
    const selection = selectContext(messages, names, config);
    const tag = `seed=${seed} config=${JSON.stringify(config)}`;
    assert.equal(selection.messages.length + selection.dropped, messages.length, tag);
    assert.ok(selection.messages.length >= Math.min(messages.length, config.keepRecent), `${tag} floor`);
    assert.deepEqual(selection.messages, messages.slice(messages.length - selection.messages.length), `${tag} suffix`);
    assert.ok(Number.isFinite(selection.estimatedTokens) && selection.estimatedTokens >= 0, `${tag} tokens`);
    assert.ok(selection.digestTokens >= 0 && selection.digestTokens <= selection.estimatedTokens, `${tag} digest tokens`);
    assert.ok(selection.summarized <= selection.dropped, `${tag} summarized`);
    if (selection.dropped === 0) {
      assert.equal(selection.stopReason, 'fits', `${tag} fits`);
      assert.equal(selection.summarized, 0, `${tag} no digest without drops`);
    } else {
      assert.notEqual(selection.stopReason, 'fits', `${tag} stop reason`);
    }
    if (selection.summarized > 0) {
      assert.ok(selection.text.includes('[earlier context summary]'), `${tag} digest header`);
    }
    if (selection.messages.length > 0) {
      const verbatim = selection.messages
        .map((m) => `${m.author.kind === 'human' ? 'user' : m.author.kind === 'agent' ? names[m.author.agentId] ?? 'assistant' : 'system'}: ${m.body}`)
        .join('\n');
      assert.ok(selection.text.endsWith(verbatim), `${tag} verbatim tail`);
    }
    assert.deepEqual(selectContext(messages, names, config), selection, `${tag} deterministic`);
  }
});

const TASK_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789 _-';

function assertBoardInvariants(board: TaskBoard, tag: string): void {
  for (const task of board.list()) {
    const active = board.activeDispatch(task.id);
    const dispatches = board.listDispatches(task.id);
    const running = dispatches.filter((d) => d.status === 'running');
    assert.ok(running.length <= 1, `${tag} multiple running dispatches for ${task.id}`);
    if (task.status === 'dispatched') assert.ok(active, `${tag} dispatched ${task.id} has no active dispatch`);
    else assert.equal(active, null, `${tag} ${task.status} ${task.id} still has an active dispatch`);
    if (task.status === 'completed') assert.ok(task.closedAt !== null, `${tag} completed ${task.id} has no closedAt`);
    const attempts = dispatches.map((d) => d.attempt);
    assert.deepEqual(attempts, attempts.map((_, i) => i + 1), `${tag} attempt sequence for ${task.id}`);
  }
}

test('properties: task board state machine holds the dispatch and completion invariants', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const rng = makeRng(seed);
    let idCounter = 0;
    let tick = 1_000;
    const board = new TaskBoard({
      clock: () => (tick += 7),
      idFactory: (prefix) => `${prefix}-${++idCounter}`,
      maxAttempts: int(rng, 2, 4),
    });
    const created: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const deps = created.filter(() => rng() < 0.25).slice(0, 2);
      const task = board.create({
        groupId: 'group-1',
        title: randomString(rng, TASK_ALPHABET, 1, 30),
        dependsOn: deps,
        ownerAgentId: rng() < 0.5 ? 'agent-a' : null,
      });
      created.push(task.id);
    }
    assertBoardInvariants(board, `seed=${seed} created`);

    for (let step = 0; step < 200; step += 1) {
      const tasks = board.list();
      if (tasks.length === 0) break;
      const task = pick(rng, tasks);
      const active = board.activeDispatch(task.id);
      const op = pick(rng, ['dispatch', 'complete', 'fail', 'block', 'unblock', 'update', 'refresh'] as const);
      const tag = `seed=${seed} step=${step} op=${op} task=${task.id}`;
      try {
        if (op === 'dispatch') board.dispatch(task.id, pick(rng, ['agent-a', 'agent-b', 'agent-c']));
        else if (op === 'complete') {
          const dispatchId = active && rng() < 0.8 ? active.id : 'dispatch-bogus';
          board.complete(task.id, { dispatchId, note: rng() < 0.5 ? randomString(rng, TASK_ALPHABET, 0, 40) : undefined });
        } else if (op === 'fail') {
          const dispatchId = active && rng() < 0.8 ? active.id : 'dispatch-bogus';
          board.fail(task.id, { dispatchId, reason: rng() < 0.5 ? randomString(rng, TASK_ALPHABET, 0, 40) : undefined });
        } else if (op === 'block') board.block(task.id, randomString(rng, TASK_ALPHABET, 0, 30));
        else if (op === 'unblock') board.unblock(task.id);
        else if (op === 'update') board.update(task.id, { title: randomString(rng, TASK_ALPHABET, 1, 25) });
        else board.refresh();
      } catch (error) {
        assert.ok(error instanceof TaskError, `${tag} unexpected error ${String(error)}`);
      }
      assertBoardInvariants(board, tag);
      if (task.status === 'blocked' && board.get(task.id)?.blockedReason?.startsWith('Gave up after')) {
        const failed = board.listDispatches(task.id).filter((d) => d.status === 'failed').length;
        assert.ok(failed >= 2, `${tag} gave up before maxAttempts`);
      }
    }

    const snapshot = board.export();
    const restored = new TaskBoard({ clock: () => 999_999, idFactory: (prefix) => `restored-${++idCounter}` });
    assert.equal(restored.restore(snapshot), snapshot.tasks.length, `seed=${seed} restored count`);
    assertBoardInvariants(restored, `seed=${seed} restored`);
    for (const task of restored.list()) {
      assert.notEqual(task.status, 'dispatched', `seed=${seed} restored task still dispatched: ${task.id}`);
    }
    const again = restored.export();
    const second = new TaskBoard({ clock: () => 1 });
    second.restore(again);
    assert.deepEqual(second.export(), again, `seed=${seed} restore is stable on a clean snapshot`);
  }
});

test('properties: context selection keeps the newest message even when it alone exceeds the budget', () => {
  const rng = makeRng(7_791);
  for (let step = 0; step < 50; step += 1) {
    const size = int(rng, 1, 5);
    const messages = Array.from({ length: size }, (_, index) => makeMessage(index, 'x'.repeat(int(rng, 500, 5_000))));
    const config = { maxTokens: int(rng, 20, 200), keepRecent: int(rng, 1, 3), reserveForReply: 0, digestMaxTokens: 50 };
    const selection = selectContext(messages, {}, config);
    assert.ok(selection.messages.length >= 1);
    assert.equal(selection.messages.at(-1)?.id, messages.at(-1)?.id);
    assert.ok(estimateTokens(selection.text) > 0);
    if (selection.dropped > 0) {
      assert.ok(['budget', 'keep-recent-floor'].includes(selection.stopReason));
    }
  }
});
