import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { PersistenceError } from '../src/host/persistence-error.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-dur-'));
  return { path: join(dir, 'state.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// Regression: state used to be written only on graceful shutdown, so a crash or
// force-kill lost everything. Mutations must persist immediately.
test('durability: mutations survive without any explicit save()', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({ dbPath: path });
  await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'writes' });
  await h1.dispatch(IPC_CHANNELS.memoryWrite, { text: 'Deploys are on Tuesday', scope: 'long-term' });
  // Simulate a crash: close the file handle without calling save().
  h1.close();

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  assert.equal(h2.roster.list().length, 1, 'agent survived a non-graceful exit');
  assert.equal(h2.memory.list().length, 1, 'memory survived a non-graceful exit');
  h2.close();
  cleanup();
});

test('durability: a failed save rejects the mutation instead of reporting success', async () => {
  const { path, cleanup } = tempDb();
  const h = new AppHost({ dbPath: path });
  const original = h.save.bind(h);
  h.save = () => { throw new Error('disk full'); };

  await assert.rejects(
    () => h.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Lost', persona: 'x' }),
    (e: unknown) => e instanceof PersistenceError
      && e.channel === IPC_CHANNELS.agentCreate
      && /could not be saved to disk/.test(e.message)
      && !/disk full/.test(e.message),
    'the caller is told the change is not durable, without leaking the storage detail',
  );

  // The in-memory change exists, exactly as the message says. Restoring the writer
  // and saving again must persist it rather than skip rows whose transaction rolled back.
  h.save = original;
  assert.equal(h.roster.list().length, 1);
  assert.equal(h.errors.length, 1);
  h.save();
  h.close();

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  assert.equal(h2.roster.list().length, 1, 'a later successful save writes the whole change');
  h2.close();
  cleanup();
});

test('durability: a full round is durable per mutation', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({ dbPath: path });
  const ids: string[] = [];
  for (const n of ['A', 'B', 'C']) {
    const a = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: n, persona: n }) as { id: string };
    ids.push(a.id);
  }
  const g = await h1.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: ids }) as { id: string };
  await h1.dispatch(IPC_CHANNELS.groupRunRound, { groupId: g.id, eventId: 'e1', body: 'Go' });
  h1.close();

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  assert.equal(h2.roster.list().length, 3);
  assert.equal(h2.engine.history(g.id).length, 4);
  // Idempotency key must also be durable: replaying must not duplicate.
  const replay = await h2.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'e1', body: 'Go',
  }) as { messages: unknown[] };
  assert.equal(replay.messages.length, 4, 'a replay returns the committed human prompt and agent replies');
  assert.equal(h2.engine.history(g.id).length, 4);
  h2.close();
  cleanup();
});

test('durability: read-only channels do not write state', async () => {
  const { path, cleanup } = tempDb();
  const h = new AppHost({ dbPath: path });
  await h.dispatch(IPC_CHANNELS.agentList, undefined);
  await h.dispatch(IPC_CHANNELS.appInfo, undefined);
  assert.equal(h.errors.length, 0);
  assert.equal(h.db.count('agents'), 0);
  h.close();
  cleanup();
});

test('durability: budget hard-stop is enforced across a restart', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({ dbPath: path });
  const ids: string[] = [];
  for (const n of ['A', 'B']) {
    const a = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: n, persona: n }) as { id: string };
    ids.push(a.id);
  }
  // Tiny token cap: the first turn cannot even start.
  const g = await h1.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'Tight', agentIds: ids,
  }) as { id: string };
  h1.engine.groups.get(g.id)!.budget.maxTokens = 20;
  h1.ledger.setLimit(g.id, { maxTokens: 20, maxCost: null, maxTurns: null });
  const r = await h1.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'b1', body: 'Go',
  }) as { reason: string };
  assert.equal(r.reason, 'budget');
  h1.close();

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  assert.equal(h2.engine.history(g.id).length, 1, 'only the human message was committed');
  h2.close();
  cleanup();
});

test('durability: reply usage is part of the message on its first write', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({ dbPath: path });
  const ids: string[] = [];
  for (const n of ['A', 'B']) {
    const a = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: n, persona: n }) as { id: string };
    ids.push(a.id);
  }
  const g = await h1.dispatch(IPC_CHANNELS.groupCreate, { title: 'Usage', agentIds: ids }) as { id: string };
  await h1.dispatch(IPC_CHANNELS.groupRunRound, { groupId: g.id, eventId: 'u1', body: 'Go' });
  const replies = h1.engine.history(g.id).filter((m) => m.author.kind === 'agent');
  assert.ok(replies.length > 0, 'the round produced replies');
  assert.ok(replies.every((m) => m.usage !== null), 'usage is attached when the message is created');
  h1.close();

  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  const restored = h2.engine.history(g.id).filter((m) => m.author.kind === 'agent');
  assert.ok(restored.length > 0);
  assert.ok(restored.every((m) => m.usage !== null && m.usage.tokensOut > 0),
    'usage survived the first incremental write instead of being lost to an in-place edit');
  h2.close();
  cleanup();
});
