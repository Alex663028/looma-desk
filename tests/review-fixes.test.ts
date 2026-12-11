import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { IncrementalWriter } from '../src/host/persistence.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { Message } from '../src/contracts/domain.ts';

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-review-'));
  return { path: join(dir, 'state.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeStore(): { puts: string[]; deletes: string[]; store: ConstructorParameters<typeof IncrementalWriter>[0] } {
  const puts: string[] = [];
  const deletes: string[] = [];
  return {
    puts,
    deletes,
    store: {
      put: (table, id) => { puts.push(`${table}:${id}`); },
      delete: (table, id) => { deletes.push(`${table}:${id}`); return true; },
    },
  };
}

// --- persistence: incremental writes ----------------------------------------

test('persistence: an unchanged row is not written twice', () => {
  const { store, puts } = fakeStore();
  const w = new IncrementalWriter(store);
  const rows = [{ id: 'a', data: { v: 1 } }, { id: 'b', data: { v: 2 } }];

  assert.equal(w.write('t', rows), 2);
  assert.equal(puts.length, 2);

  // Writing the same content again must not touch the database.
  w.begin();
  assert.equal(w.write('t', rows), 0);
  assert.equal(puts.length, 2, 'no new writes for unchanged rows');
  assert.equal(w.last.skipped, 2);
});

test('persistence: a changed row is rewritten', () => {
  const { store, puts } = fakeStore();
  const w = new IncrementalWriter(store);
  w.write('t', [{ id: 'a', data: { v: 1 } }]);
  w.begin();
  assert.equal(w.write('t', [{ id: 'a', data: { v: 2 } }]), 1);
  assert.equal(puts.length, 2);
});

test('persistence: a row that disappears is deleted', () => {
  const { store, puts, deletes } = fakeStore();
  const w = new IncrementalWriter(store);
  w.write('t', [{ id: 'a', data: {} }, { id: 'b', data: {} }]);
  w.begin();
  w.write('t', [{ id: 'a', data: {} }]);
  assert.deepEqual(deletes, ['t:b'], 'the vanished row is removed');
  assert.equal(puts.length, 2, 'only the first pass wrote');
});

test('persistence: the reported count describes the last save only', () => {
  const { store } = fakeStore();
  const w = new IncrementalWriter(store);
  w.write('t', [{ id: 'a', data: { v: 1 } }]);
  assert.equal(w.last.written, 1, 'first save wrote one');
  w.begin();
  w.write('t', [{ id: 'a', data: { v: 1 } }]);
  assert.equal(w.last.written, 0, 'second save wrote none');
});

// --- persistence: end-to-end behaviour --------------------------------------

test('save: appending one message writes one row, not the whole transcript', async () => {
  const { path, cleanup } = tempDb();
  const host = new AppHost({ dbPath: path });
  const a1 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' }) as { id: string };
  const a2 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: 'b' }) as { id: string };
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'T', agentIds: [a1.id, a2.id] }) as { id: string };

  const list = host.engine.timelines.get(group.id) ?? [];
  host.engine.timelines.set(group.id, list);
  for (let i = 0; i < 200; i += 1) {
    const m: Message = {
      id: `m${i}`, eventId: `e${i}`, groupId: group.id,
      author: { kind: 'human' }, body: `m${i}`, kind: 'text',
      replyTo: null, mentions: [], createdAt: i, usage: null, inert: false,
    };
    list.push(m);
  }
  host.save();
  assert.equal(host.db.count('messages'), 200);

  // One more message: the next save must write exactly one message row.
  list.push({
    id: 'tail', eventId: 'tail', groupId: group.id, author: { kind: 'human' },
    body: 'tail', kind: 'text', replyTo: null, mentions: [], createdAt: 999,
    usage: null, inert: false,
  });
  const written = host.save();
  const stats = host.saveStats();
  assert.equal(stats.skipped >= 200, true, `skipped ${stats.skipped} unchanged rows`);
  assert.equal(written, 1, `wrote ${written} rows, expected 1`);
  assert.equal(host.db.count('messages'), 201);

  host.close();
  cleanup();
});

test('save: still durable after the incremental change', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({ dbPath: path });
  await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'w' });
  h1.close(); // no explicit save: mutations persist on their own

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  assert.equal(h2.roster.list().length, 1);
  h2.close();
  cleanup();
});

test('restore: reloading does not duplicate or lose rows', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({ dbPath: path });
  await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' });
  await h1.dispatch(IPC_CHANNELS.memoryWrite, { text: 'fact', scope: 'long-term' });
  h1.close();

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  h2.restore(); // a second restore must be idempotent
  assert.equal(h2.roster.list().length, 1);
  assert.equal(h2.memory.list().length, 1);
  h2.close();
  cleanup();
});

// --- budget: raising a limit must release a hard stop -----------------------

test('budget: raising the limit releases the hard stop', async () => {
  const host = new AppHost();
  const ids: string[] = [];
  for (const n of ['A', 'B']) {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: n, persona: n }) as { id: string };
    ids.push(a.id);
  }
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'Tight', agentIds: ids, 
  }) as { id: string };

  // A tiny cap stops the round before any inference.
  await host.dispatch(IPC_CHANNELS.groupUpdateBudget, { groupId: group.id, maxTokens: 10 });
  const blocked = await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'e1', body: 'Go',
  }) as { reason: string };
  assert.equal(blocked.reason, 'budget');
  assert.equal(host.engine.isBlockedByBudget(group.id), true);

  // Raising the cap must clear the stop; otherwise the UI's advice is a lie.
  const raised = await host.dispatch(IPC_CHANNELS.groupUpdateBudget, {
    groupId: group.id, maxTokens: 100_000,
  }) as { blocked: boolean };
  assert.equal(raised.blocked, false);
  assert.equal(host.engine.isBlockedByBudget(group.id), false);

  const resumed = await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'e2', body: 'Go again',
  }) as { reason: string; messages: unknown[] };
  assert.notEqual(resumed.reason, 'budget', 'work resumes after the limit is raised');
  assert.ok(resumed.messages.length > 1);

  host.close();
});

test('budget: lowering a limit takes effect on the next round', async () => {
  const host = new AppHost();
  const ids: string[] = [];
  for (const n of ['A', 'B']) {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: n, persona: n }) as { id: string };
    ids.push(a.id);
  }
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'T', agentIds: ids }) as { id: string };
  await host.dispatch(IPC_CHANNELS.groupUpdateBudget, { groupId: group.id, maxTokens: 5 });
  const round = await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'x', body: 'Go',
  }) as { reason: string };
  assert.equal(round.reason, 'budget');
  host.close();
});
