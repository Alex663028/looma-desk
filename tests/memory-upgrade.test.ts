// Memory upgrades: editing, scoped clearing, expiry pruning and multi-scope recall.
//
// The single-scope basics live in memory.test.ts. These tests cover what makes the
// memory usable from the panel and from group turns: validating what a person types,
// keeping keywords in step with edits, packing several scopes under one budget, and
// showing memory input errors verbatim over the local API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_RETRIEVAL,
  MEMORY_KEYWORD_MAX,
  MEMORY_KEYWORDS_MAX,
  MEMORY_TEXT_MAX,
  MemoryError,
  MemoryService,
} from '../src/core/recall/memory-service.ts';
import { CollectingEventSink } from '../src/core/events.ts';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

function service(clock: () => number = () => 1_000_000) {
  const sink = new CollectingEventSink();
  return { memory: new MemoryService(sink, clock), sink };
}

const policy = { ...DEFAULT_RETRIEVAL, maxTokens: 200, minScore: 0.01 };

// --- validation and editing ---------------------------------------------------

test('memory: writes reject bad input with displayable messages', () => {
  const { memory } = service();
  assert.throws(() => memory.write(null as unknown as Parameters<MemoryService['write']>[0]), MemoryError);
  assert.throws(
    () => memory.write({ scope: 'bogus' as never, text: 'x' }),
    (error: unknown) => {
      assert.ok(error instanceof MemoryError);
      assert.equal(error.safeToDisplay, true);
      assert.match(error.message, /Unknown memory scope/);
      return true;
    },
  );
  assert.throws(() => memory.write({ scope: 'session', text: '   ' }), /must not be empty/);
  assert.throws(() => memory.write({ scope: 'session', text: 'x'.repeat(MEMORY_TEXT_MAX + 1) }), /limited to 4000/);
  assert.throws(
    () => memory.write({ scope: 'session', text: 'x', keywords: 'not-a-list' as never }),
    /list of strings/,
  );
  assert.throws(() => memory.write({ scope: 'session', text: 'x', ttlMs: -5 }), /positive duration/);
});

test('memory: keywords are trimmed, lower-cased, de-duplicated, bounded and truncated', () => {
  const { memory } = service();
  const many = ['  Deploy  ', 'deploy', 'WINDOW', ...Array.from({ length: 40 }, (_, i) => `k${i}`), 'x'.repeat(100)];
  const record = memory.write({ scope: 'long-term', text: 'deploy window', keywords: many });
  assert.equal(record.keywords[0], 'deploy');
  assert.equal(record.keywords[1], 'window');
  assert.equal(record.keywords.length, MEMORY_KEYWORDS_MAX);
  assert.ok(record.keywords.every((word) => word.length <= MEMORY_KEYWORD_MAX));
  const zeroTtl = memory.write({ scope: 'session', text: 'zero ttl', ttlMs: 0 });
  assert.equal(zeroTtl.expiresAt, null, 'zero ttl means no expiry');
  const clamped = memory.write({ scope: 'session', text: 'too important', importance: 9 });
  assert.equal(clamped.importance, 1);
});

test('memory: editing text re-tokenizes keywords, explicit keywords win, expiry can be set and cleared', () => {
  const { memory, sink } = service();
  const record = memory.write({ scope: 'long-term', text: 'deploy window tuesday', keywords: ['deploy'] });
  const retitled = memory.edit(record.id, { text: 'release window friday' });
  assert.equal(retitled.text, 'release window friday');
  assert.ok(retitled.keywords.includes('release'));
  assert.equal(retitled.keywords.includes('deploy'), false, 'stale keyword is dropped');

  const explicit = memory.edit(record.id, { keywords: [' Release ', 'WINDOW', 'release'] });
  assert.deepEqual(explicit.keywords, ['release', 'window']);
  const fallback = memory.edit(record.id, { keywords: [] });
  assert.ok(fallback.keywords.includes('release'), 'empty keyword list falls back to the text');

  const dated = memory.edit(record.id, { expiresAt: 9_999_999 });
  assert.equal(dated.expiresAt, 9_999_999);
  assert.equal(memory.edit(record.id, { expiresAt: null }).expiresAt, null);
  assert.equal(memory.edit(record.id, { importance: 0.25 }).importance, 0.25);

  assert.throws(() => memory.edit('missing-id', { text: 'x' }), /Unknown memory record/);
  assert.throws(() => memory.edit(record.id, { importance: 2 }), /between 0 and 1/);
  assert.throws(() => memory.edit(record.id, { expiresAt: 'tomorrow' as never }), /timestamp or null/);
  assert.throws(() => memory.edit(record.id, { keywords: 'deploy' as never }), /list of strings/);
  assert.equal(sink.ofType('memory.edited').length, 6);
});

// --- forget, clear and prune --------------------------------------------------

test('memory: each mutation emits its event exactly once', () => {
  const { memory, sink } = service();
  const kept = memory.write({ scope: 'persona', text: 'global tone', keywords: ['tone'] });
  const dropped = memory.write({ scope: 'session', text: 'temporary note', keywords: ['note'] });
  assert.equal(memory.forget(dropped.id), true);
  assert.equal(memory.forget(dropped.id), false);
  assert.equal(sink.ofType('memory.forgotten').length, 1);

  memory.write({ scope: 'long-term', text: 'expiring fact', keywords: ['fact'], ttlMs: 10 });
  memory.write({ scope: 'long-term', text: 'expired fact', keywords: ['fact'], ttlMs: 10 });
  memory.edit(memory.list()[2]!.id, { expiresAt: 9_999_999 });
  assert.equal(memory.pruneExpired(2_000_000), 1);
  assert.equal(memory.pruneExpired(2_000_000), 0);
  const expired = sink.ofType('memory.expired');
  assert.equal(expired.length, 1);
  assert.equal(expired[0]?.removed, 1);
  assert.equal(memory.get(kept.id)?.text, 'global tone', 'unrelated record survives');
});

test('memory: clearing filters by scope, owner and group and validates the scope', () => {
  const { memory, sink } = service();
  const a1 = memory.write({ scope: 'long-term', text: 'agent a fact', ownerId: 'a1', groupId: 'g1' });
  const b1 = memory.write({ scope: 'long-term', text: 'agent b fact', ownerId: 'b1', groupId: 'g2' });
  memory.write({ scope: 'session', text: 'agent a note', ownerId: 'a1', groupId: 'g1' });
  memory.write({ scope: 'persona', text: 'global persona' });

  assert.equal(memory.clear({ scope: 'long-term', ownerId: 'a1' }), 1);
  assert.equal(memory.get(a1.id), undefined);
  assert.ok(memory.get(b1.id));
  assert.equal(memory.clear({ groupId: 'g2' }), 1);
  assert.equal(memory.get(b1.id), undefined);
  assert.equal(memory.list().length, 2);
  assert.throws(() => memory.clear({ scope: 'nope' as never }), /Unknown memory scope/);
  const cleared = sink.ofType('memory.cleared');
  assert.deepEqual(cleared.map((event) => event.removed), [1, 1]);
});

// --- multi-scope recall --------------------------------------------------------

test('memory: multi-scope recall packs by priority under one combined budget', () => {
  const { memory } = service();
  const primary = memory.write({ scope: 'long-term', text: '部署窗口周二', keywords: ['部署'] });
  const secondary = memory.write({ scope: 'persona', text: '部署负责人小王', keywords: ['部署'] });
  const combined = memory.buildInjectionAcross(
    {
      maxTokens: 20,
      requests: [
        { scope: 'long-term', text: '部署', policy: { ...policy, maxTokens: 10 } },
        { scope: 'persona', text: '部署', policy: { ...policy, maxTokens: 10 } },
      ],
    },
    'group',
    'g1',
  );
  assert.deepEqual(combined.hits.map((h) => h.record.id), [primary.id, secondary.id]);
  assert.deepEqual(combined.log.scopes, ['long-term', 'persona']);
  assert.equal(combined.log.scope, 'long-term');
  assert.ok(combined.log.estimatedTokens <= 20);

  const firstOnly = memory.buildInjectionAcross(
    {
      maxTokens: 7,
      requests: [
        { scope: 'long-term', text: '部署', policy: { ...policy, maxTokens: 10 } },
        { scope: 'persona', text: '部署', policy: { ...policy, maxTokens: 10 } },
      ],
    },
    'group',
    'g1',
  );
  assert.deepEqual(firstOnly.hits.map((h) => h.record.id), [primary.id], 'later scopes only spend what is left');
  assert.deepEqual(firstOnly.log.scopes, ['long-term']);
  assert.equal(firstOnly.text.includes('小王'), false);
});

test('memory: multi-scope recall isolates owners and groups but shares global notes', () => {
  const { memory } = service();
  const global = memory.write({ scope: 'long-term', text: '部署窗口周二', keywords: ['部署'] });
  const mine = memory.write({ scope: 'long-term', text: '部署我的任务', ownerId: 'a1', groupId: 'g1', keywords: ['部署'] });
  const otherAgent = memory.write({ scope: 'long-term', text: '部署别的智能体', ownerId: 'b1', groupId: 'g1', keywords: ['部署'] });
  const otherGroup = memory.write({ scope: 'long-term', text: '部署别的群组', ownerId: 'a1', groupId: 'g2', keywords: ['部署'] });
  const shared = memory.write({ scope: 'shared', text: '部署共享约定', groupId: 'g1', keywords: ['部署'] });
  const otherShared = memory.write({ scope: 'shared', text: '部署别的约定', groupId: 'g2', keywords: ['部署'] });
  const expired = memory.write({ scope: 'long-term', text: '部署过期内容', keywords: ['部署'], ttlMs: 1 });
  memory.edit(expired.id, { expiresAt: 500 });

  const result = memory.buildInjectionAcross(
    {
      maxTokens: 400,
      requests: [
        { scope: 'long-term', text: '部署', policy, ownerId: 'a1', groupId: 'g1' },
        { scope: 'shared', text: '部署', policy, groupId: 'g1' },
      ],
    },
    'group',
    'g1',
  );
  const ids = result.hits.map((h) => h.record.id);
  assert.ok(ids.includes(global.id), 'global long-term note is visible');
  assert.ok(ids.includes(mine.id));
  assert.ok(ids.includes(shared.id));
  assert.ok(ids.includes(otherAgent.id) === false, 'another agent stays hidden');
  assert.ok(ids.includes(otherGroup.id) === false, 'another group stays hidden');
  assert.ok(ids.includes(otherShared.id) === false, 'another group shared note stays hidden');
  assert.ok(ids.includes(expired.id) === false, 'expired note is skipped');
  assert.deepEqual(result.log.scopes, ['long-term', 'shared']);
});

test('memory: repeated requests do not inject the same record twice and empty recall keeps the primary scope', () => {
  const { memory } = service();
  const one = memory.write({ scope: 'long-term', text: '部署窗口', ownerId: 'a1', keywords: ['部署'] });
  const repeated = memory.buildInjectionAcross(
    {
      maxTokens: 200,
      requests: [
        { scope: 'long-term', text: '部署', policy, ownerId: 'a1' },
        { scope: 'long-term', text: '部署', policy, ownerId: 'a1' },
      ],
    },
    'chat',
    'c1',
  );
  assert.deepEqual(repeated.hits.map((h) => h.record.id), [one.id]);

  const empty = memory.buildInjectionAcross(
    {
      maxTokens: 200,
      requests: [{ scope: 'persona', text: 'nothing matches this', policy }],
    },
    'chat',
    'c2',
  );
  assert.deepEqual(empty.hits, []);
  assert.equal(empty.text, '');
  assert.equal(empty.log.scope, 'persona');
  assert.deepEqual(empty.log.scopes, ['persona']);
  assert.deepEqual(empty.log.recordIds, []);
});

// --- host handlers -------------------------------------------------------------

test('memory: host memory channels edit, clear, export and page injections', async () => {
  let t = 1_000;
  const host = new AppHost({ dbPath: ':memory:', clock: () => t });
  try {
    const record = host.memory.write({ scope: 'long-term', text: 'deploy window', keywords: ['deploy'] });
    const edited = await host.dispatch(IPC_CHANNELS.memoryEdit, {
      recordId: record.id,
      text: 'release window',
      importance: 0.8,
    }) as { id: string; text: string; importance: number };
    assert.equal(edited.id, record.id);
    assert.equal(edited.text, 'release window');
    assert.equal(edited.importance, 0.8);

    await assert.rejects(host.dispatch(IPC_CHANNELS.memoryEdit, { text: 'x' } as never), /memory id is required/);
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.memoryEdit, { recordId: 'nope', text: 'x' }),
      (error: unknown) => {
        assert.ok(error instanceof MemoryError);
        assert.match(error.message, /Unknown memory record/);
        return true;
      },
    );

    host.memory.buildInjection({ scope: 'long-term', text: 'release', policy }, 'group', 'g1');
    t = 2_000;
    host.memory.buildInjection({ scope: 'long-term', text: 'release', policy }, 'chat', 'c1');
    const all = await host.dispatch(IPC_CHANNELS.memoryInjections, undefined) as { at: number; target: string }[];
    assert.equal(all.length, 2);
    assert.equal(all[0]?.target, 'chat', 'newest injection comes first');
    const page = await host.dispatch(IPC_CHANNELS.memoryInjections, { limit: 1 }) as { target: string }[];
    assert.deepEqual(page.map((log) => log.target), ['chat']);
    const floored = await host.dispatch(IPC_CHANNELS.memoryInjections, { limit: 0 }) as unknown[];
    assert.equal(floored.length, 1);

    const exported = await host.dispatch(IPC_CHANNELS.memoryExport, undefined) as {
      kind: string;
      version: number;
      exportedAt: number;
      records: unknown[];
      injections: unknown[];
    };
    assert.equal(exported.kind, 'looma-desk-memory');
    assert.equal(exported.version, 1);
    assert.equal(exported.records.length, 1);
    assert.equal(exported.injections.length, 2);
    assert.equal(typeof exported.exportedAt, 'number');

    const cleared = await host.dispatch(IPC_CHANNELS.memoryClear, { scope: 'long-term' }) as { removed: number };
    assert.equal(cleared.removed, 1);
    assert.equal(host.memory.list().length, 0);
  } finally {
    host.close();
  }
});

test('memory: recallFor injects every matching scope for this agent and group only', () => {
  let t = 2_000_000;
  const host = new AppHost({ dbPath: ':memory:', clock: () => t });
  try {
    host.memory.write({ scope: 'long-term', text: '部署窗口周二', keywords: ['部署'] });
    host.memory.write({ scope: 'persona', text: '部署风格简洁', ownerId: 'a1', keywords: ['部署'] });
    host.memory.write({ scope: 'session', text: '部署进度一半', ownerId: 'a1', groupId: 'g1', keywords: ['部署'] });
    host.memory.write({ scope: 'shared', text: '部署共享约定', groupId: 'g1', keywords: ['部署'] });
    host.memory.write({ scope: 'long-term', text: '部署其他智能体', ownerId: 'b1', groupId: 'g1', keywords: ['部署'] });
    host.memory.write({ scope: 'long-term', text: '部署其他群组', ownerId: 'a1', groupId: 'g2', keywords: ['部署'] });
    t = 3_000_000;
    const recalled = host.recallFor('a1', 'g1', '部署');
    assert.deepEqual(recalled, ['部署窗口周二', '部署风格简洁', '部署进度一半', '部署共享约定']);
    const log = host.memory.injections.at(-1);
    assert.equal(log?.target, 'group');
    assert.equal(log?.targetId, 'g1');
    assert.equal(log?.scope, 'long-term');
    assert.deepEqual(log?.scopes, ['long-term', 'persona', 'session', 'shared']);
    assert.equal(log?.recordIds.length, 4);
  } finally {
    host.close();
  }
});

test('memory: recallFor prunes expired records during turns', () => {
  let t = 1_000;
  const host = new AppHost({ dbPath: ':memory:', clock: () => t });
  try {
    host.memory.write({ scope: 'long-term', text: '部署窗口周二', keywords: ['部署'] });
    const shortLived = host.memory.write({ scope: 'long-term', text: '部署临时通知', keywords: ['部署'], ttlMs: 100 });
    assert.ok(shortLived);
    t = 2_000;
    const recalled = host.recallFor('a1', 'g1', '部署');
    assert.deepEqual(recalled, ['部署窗口周二']);
    assert.equal(host.memory.list().length, 1, 'the expired record is gone from memory, not merely hidden');
    host.save();
    assert.equal(host.db.count('memory_records'), 1, 'and the save that follows does not persist it');
  } finally {
    host.close();
  }
});

test('memory: restore prunes expired rows and the next save deletes them from SQLite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-memory-'));
  const dbPath = join(dir, 'state.sqlite');
  let t = 1_000;
  const host = new AppHost({ dbPath, clock: () => t });
  try {
    host.memory.write({ scope: 'long-term', text: 'kept fact', keywords: ['fact'] });
    host.memory.write({ scope: 'session', text: 'old notice', keywords: ['notice'], ttlMs: 500 });
    host.save();
    assert.equal(host.db.count('memory_records'), 2);
  } finally {
    host.close();
  }

  const reopened = new AppHost({ dbPath, clock: () => 2_000 });
  try {
    assert.ok(reopened.restore() > 0);
    assert.deepEqual(reopened.memory.list().map((record) => record.text), ['kept fact'], 'expired rows are not restored');
    assert.equal(reopened.db.count('memory_records'), 2, 'the row is still on disk until a save rewrites the table');
    reopened.save();
    assert.equal(reopened.db.count('memory_records'), 1, 'adoption makes the next save remove the expired row');
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('memory: save sweeps expired records from memory and from SQLite in the same cycle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-memory-'));
  const dbPath = join(dir, 'state.sqlite');
  let t = 1_000;
  const host = new AppHost({ dbPath, clock: () => t });
  try {
    host.memory.write({ scope: 'long-term', text: 'kept fact', keywords: ['fact'] });
    host.memory.write({ scope: 'session', text: 'short notice', keywords: ['notice'], ttlMs: 50 });
    host.save();
    assert.equal(host.db.count('memory_records'), 2, 'both records are live when written');

    t = 1_100;
    host.save();
    assert.equal(host.memory.list().length, 1);
    assert.equal(host.db.count('memory_records'), 1, 'save removed the expired row from disk without another mutation');
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('memory: edits persist and the local HTTP API shows memory validation errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-memory-'));
  const dbPath = join(dir, 'state.sqlite');
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>x</body></html>');
  const host = new AppHost({ dbPath });
  const token = 'MEMORY-TEST-TOKEN';
  const server = new WebServer(host, { staticDir, port: 0, localToken: token });
  try {
    const record = host.memory.write({ scope: 'long-term', text: 'before edit', keywords: ['deploy'] });
    await host.dispatch(IPC_CHANNELS.memoryEdit, { recordId: record.id, text: 'after edit' });
    host.save();

    const addr = await server.start();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': token },
      body: JSON.stringify({ channel: IPC_CHANNELS.memoryWrite, payload: { text: 'x', scope: 'bogus' } }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { error?: string };
    assert.match(body.error ?? '', /Unknown memory scope/);
  } finally {
    await server.stop();
    host.close();
  }

  const reopened = new AppHost({ dbPath });
  try {
    assert.ok(reopened.restore() > 0);
    const restored = reopened.memory.list();
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.text, 'after edit');
    assert.ok(restored[0]?.keywords.includes('edit'), 'keywords were persisted in step with the text');
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
