import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryService, DEFAULT_RETRIEVAL } from '../src/core/recall/memory-service.ts';

function service(clock: () => number = () => 1_000_000) {
  return new MemoryService(undefined, clock);
}

const policy = { ...DEFAULT_RETRIEVAL, maxTokens: 200, minScore: 0.01 };

test('F4: a fact written in one conversation is retrievable later', () => {
  const m = service();
  const r = m.write({ scope: 'long-term', text: 'The deploy window is Tuesday 14:00 UTC', keywords: ['deploy', 'window'], importance: 0.9 });
  const hits = m.retrieve({ scope: 'long-term', text: 'when is the deploy window?', policy });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.record.id, r.id);
});

test('F4: forgetting removes it everywhere', () => {
  const m = service();
  const r = m.write({ scope: 'long-term', text: 'secret codename', keywords: ['secret'] });
  assert.equal(m.forget(r.id), true);
  assert.equal(m.retrieve({ scope: 'long-term', text: 'secret codename', policy }).length, 0);
});

test('F4: injection log records exactly what was used', () => {
  const m = service();
  const a = m.write({ scope: 'persona', text: 'You are concise', keywords: ['concise'], importance: 1 });
  m.write({ scope: 'persona', text: 'You are verbose', keywords: ['verbose'], importance: 0.1 });
  const { text, log } = m.buildInjection(
    { scope: 'persona', text: 'be concise', policy },
    'chat',
    'c1',
  );
  assert.ok(text.includes('You are concise'));
  assert.ok(log.recordIds.includes(a.id));
  assert.equal(log.target, 'chat');
  assert.equal(log.targetId, 'c1');
  assert.equal(m.injections.length, 1);
});

test('F4: token budget caps the injection', () => {
  const m = service();
  for (let i = 0; i < 40; i += 1) {
    m.write({ scope: 'long-term', text: `fact ${i} deploy window detail`.repeat(6), keywords: ['deploy'], importance: 1 });
  }
  const { log } = m.buildInjection(
    { scope: 'long-term', text: 'deploy', policy: { ...policy, maxTokens: 60 } },
    'group',
    'g1',
  );
  assert.ok(log.estimatedTokens <= 60);
  assert.ok(log.recordIds.length < 40);
});

test('F4: scope isolation and expiry', () => {
  let t = 1_000_000;
  const m = service(() => t);
  m.write({ scope: 'session', text: 'temporary', keywords: ['temporary'] });
  m.write({ scope: 'long-term', text: 'permanent', keywords: ['permanent'], ttlMs: 100 });
  assert.equal(m.retrieve({ scope: 'long-term', text: 'permanent', policy }).length, 1);
  assert.equal(m.retrieve({ scope: 'session', text: 'permanent', policy }).length, 0);
  t += 200;
  assert.equal(m.retrieve({ scope: 'long-term', text: 'permanent', policy }).length, 0, 'expired record is skipped');
});

test('retention: the injection log is trimmed to the newest entries', () => {
  let t = 1_000_000;
  const m = new MemoryService(undefined, () => t, { maxEntries: 3, ttlMs: 60_000 });
  m.write({ scope: 'long-term', text: 'deploy window', keywords: ['deploy'], importance: 1 });
  for (let i = 0; i < 10; i += 1) {
    m.buildInjection({ scope: 'long-term', text: 'deploy', policy }, 'chat', `c${i}`);
    t += 10;
  }
  assert.equal(m.injections.length, 3, 'kept only the cap');
  assert.equal(m.injections.at(-1)?.targetId, 'c9', 'the newest entry survives');
  assert.equal(m.injections.at(0)?.targetId, 'c7');
});

test('retention: entries past the age cut are dropped', () => {
  let t = 1_000_000;
  const m = new MemoryService(undefined, () => t, { maxEntries: 100, ttlMs: 1_000 });
  m.write({ scope: 'long-term', text: 'deploy window', keywords: ['deploy'], importance: 1 });
  m.buildInjection({ scope: 'long-term', text: 'deploy', policy }, 'chat', 'old');
  t += 5_000;
  m.buildInjection({ scope: 'long-term', text: 'deploy', policy }, 'chat', 'new');
  assert.deepEqual(m.injections.map((i) => i.targetId), ['new']);
});

test('retention: a database written before retention existed shrinks on load', () => {
  const m = new MemoryService(undefined, () => 1_000_000, { maxEntries: 2, ttlMs: 10 ** 12 });
  const stale = Array.from({ length: 50 }, (_, i) => ({
    id: `inj-${i}`,
    at: 1_000_000 - i,
    scope: 'long-term' as const,
    recordIds: [],
    estimatedTokens: 1,
    target: 'chat' as const,
    targetId: `c${i}`,
  }));
  const dropped = m.restore({ records: [], injections: stale });
  assert.equal(dropped, 48, 'restore reports what it removed');
  assert.equal(m.injections.length, 2);
  assert.equal(m.injections.at(-1)?.id, 'inj-0', 'the newest survive');
});

test('retention: pruning reaches the database, including rows another process wrote', async () => {
  // Regression: retention trimmed memory on load, but the writer only deletes ids it
  // wrote itself, so a stale table kept every old row on disk across restarts.
  const { LocalDatabase } = await import('../src/core/storage/database.ts');
  const { IncrementalWriter } = await import('../src/host/persistence.ts');
  const db = new LocalDatabase(':memory:');
  db.open();
  const w = new IncrementalWriter(db);
  for (let i = 0; i < 10; i += 1) {
    db.put('injection_logs', `old${i}`, { id: `old${i}`, at: 1 }, { kind: 'injection' });
  }
  assert.equal(db.count('injection_logs'), 10);

  const ids = db.entries<{ id: string }>('injection_logs').map((row) => row.id);
  // Adopt everything the store holds, then write only what survived retention.
  w.adopt('injection_logs', ids);
  const kept = ids.slice(0, 2);
  w.write('injection_logs', kept.map((id) => ({ id, data: { id, at: 1 } })));
  assert.equal(db.count('injection_logs'), 2, 'rows from the previous process are removed');
  db.close();
});

test('F4: a Chinese memory is retrievable by a phrase inside it', () => {
  const m = service();
  const r = m.write({ scope: 'long-term', text: '我喜欢吃红苹果' });
  // Regression: the old tokenizer split only on punctuation, so a whole Chinese
  // sentence became one term and "苹果" could never match it.
  const part = m.retrieve({ scope: 'long-term', text: '苹果', policy });
  assert.equal(part.length, 1);
  assert.equal(part[0]?.record.id, r.id);
  assert.equal(m.retrieve({ scope: 'long-term', text: '红苹果', policy }).length, 1);
  assert.equal(m.retrieve({ scope: 'long-term', text: '部署窗口', policy }).length, 0);
});

test('F4: clear and export', () => {
  const m = service();
  m.write({ scope: 'shared', text: 'x', keywords: ['x'] });
  m.write({ scope: 'persona', text: 'y', keywords: ['y'] });
  const snap = m.export();
  assert.equal(snap.records.length, 2);
  assert.equal(m.clear({ scope: 'shared' }), 1);
  const m2 = service();
  m2.restore(snap);
  assert.equal(m2.list().length, 2);
});

test('empty recall records no injection entry (no phantom 0 records / 1 tokens)', () => {
  const m = service();
  const { text, log } = m.buildInjection({ scope: 'long-term', text: 'nothing stored', policy }, 'group', 'g-empty');
  assert.equal(text, '');
  assert.equal(log.recordIds.length, 0);
  assert.equal(log.estimatedTokens, 0);
  assert.equal(m.injections.length, 0);
});
