// Regression tests for the security/performance audit of 2026-12-17.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId } from '../src/core/util.ts';
import { LocalDatabase, DatabaseError, SQLITE_BUSY_TIMEOUT_MS } from '../src/core/storage/database.ts';
import { IncrementalWriter } from '../src/host/persistence.ts';
import { acquireInstanceLock, InstanceLockError } from '../src/host/instance-lock.ts';
import { ModelRegistry, RegistryError, normalizeBaseUrl } from '../src/core/models/registry.ts';
import { AuditLog, MAX_AUDIT_RECORDS } from '../src/core/remote/audit-log.ts';
import { RemoteAccess } from '../src/core/remote/remote-access.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import { CollectingEventSink, MAX_COLLECTED_EVENTS } from '../src/core/events.ts';
import { TaskBoard } from '../src/core/tasks/task-board.ts';

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-audit-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('H1a: newId is random, not a predictable counter', () => {
  const original = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    const ids = Array.from({ length: 500 }, () => newId('trigger'));
    assert.equal(new Set(ids).size, ids.length, 'no collisions even at one timestamp');
    for (const id of ids) {
      assert.match(id, /^trigger-[a-z0-9]+-[A-Za-z0-9_-]{16}$/);
    }
    // Two ids drawn in the same millisecond share only prefix and timestamp; the
    // suffix is 96 bits from the CSPRNG, so it must not be numeric sequence-like.
    // The random suffix is itself base64url, which may contain `-`; take it by size.
    const suffix = (id: string) => id.slice(-16);
    assert.notEqual(suffix(ids[0]!), String(Number(suffix(ids[0]!)) + 1));
    assert.ok(ids.slice(0, 20).every((id) => !/^\d+$/.test(suffix(id))), 'suffix is base64url, not a counter');
  } finally {
    Date.now = original;
  }
});

test('H3a: only one instance can hold a data directory', () => {
  const { dir, cleanup } = tempDir();
  try {
    const lock = acquireInstanceLock(dir);
    assert.ok(existsSync(lock.path), 'lock file exists');
    const content = JSON.parse(readFileSync(lock.path, 'utf8')) as { pid: number };
    assert.equal(content.pid, process.pid);

    assert.throws(
      () => acquireInstanceLock(dir),
      (e: unknown) => {
        assert.ok(e instanceof InstanceLockError);
        assert.match(e.message, new RegExp(String(process.pid)));
        return true;
      },
      'a second instance is refused while the first holds the lock',
    );

    lock.release();
    lock.release(); // idempotent
    assert.equal(existsSync(lock.path), false, 'release removes the lock file');
    const again = acquireInstanceLock(dir);
    again.release();
  } finally {
    cleanup();
  }
});

test('H3a: a lock left by a dead process is reclaimed', () => {
  const { dir, cleanup } = tempDir();
  try {
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    assert.equal(dead.status, 0);
    const deadPid = Number(dead.stdout);
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);

    const lockPath = join(dir, 'instance.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, startedAt: 0 }));
    const lock = acquireInstanceLock(dir);
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
    lock.release();

    writeFileSync(lockPath, 'not json');
    const recovered = acquireInstanceLock(dir);
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
    recovered.release();
  } finally {
    cleanup();
  }
});

test('H3b: SQLite connections wait for locks and use WAL on files', () => {
  const { dir, cleanup } = tempDir();
  try {
    const db = new LocalDatabase(join(dir, 'state.sqlite'), () => 1000);
    try {
      const timeout = db.db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
      assert.equal(timeout.timeout, SQLITE_BUSY_TIMEOUT_MS);
      const mode = db.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      assert.equal(mode.journal_mode, 'wal');
    } finally {
      db.close();
    }
    const memory = new LocalDatabase();
    try {
      assert.equal((memory.db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, SQLITE_BUSY_TIMEOUT_MS);
    } finally {
      memory.close();
    }
  } finally {
    cleanup();
  }
});

test('M5: provider URLs are normalised before they are stored or judged', () => {
  assert.equal(normalizeBaseUrl('HTTPS://API.OpenAI.COM:443/v1//'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('https://api.example.test/v1/a/../b/'), 'https://api.example.test/v1/b');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:80/v1/'), 'http://127.0.0.1/v1');
  assert.equal(normalizeBaseUrl('http://LOCALHOST:11434/v1/'), 'http://localhost:11434/v1');

  for (const bad of [
    'ftp://example.test/v1',
    'https://user:pass@example.test/v1',
    'https://example.test/v1?token=leak',
    'https://example.test/v1#frag',
    'not a url',
  ]) {
    assert.throws(() => normalizeBaseUrl(bad), RegistryError, `rejects ${bad}`);
  }

  const registry = new ModelRegistry(() => 1000);
  const local = registry.addProvider({
    label: 'Local', protocol: 'openai-chat', baseUrl: 'HTTP://LOCALHOST:11434/v1/',
  });
  assert.equal(local.baseUrl, 'http://localhost:11434/v1');
  assert.equal(local.local, true, 'loopback is judged on the parsed host, not the raw string');
  const remote = registry.addProvider({
    label: 'Remote', protocol: 'openai-chat', baseUrl: 'HTTPS://API.Example.test:443/v1/',
  });
  assert.equal(remote.baseUrl, 'https://api.example.test/v1');
  assert.equal(remote.local, false);
  assert.throws(() => registry.addProvider({
    label: 'Bad', protocol: 'openai-chat', baseUrl: 'https://api.example.test/v1?key=x',
  }), RegistryError);
  assert.throws(() => registry.addProvider({
    label: 'Plain', protocol: 'openai-chat', baseUrl: 'http://api.example.test/v1',
  }), RegistryError, 'plain http to a remote host is still refused');
});

test('N2/M1: put rejects unknown columns and where accepts only a tiny grammar', () => {
  const db = new LocalDatabase();
  try {
    db.open();
    assert.throws(
      () => db.put('agents', 'a1', { id: 'a1' }, { nope: 1 }),
      (e: unknown) => e instanceof DatabaseError && /Unknown column/.test(e.message),
    );
    assert.throws(
      () => db.put('agents', 'a1', { id: 'a1' }, { id: 'other' }),
      (e: unknown) => e instanceof DatabaseError && /Reserved column/.test(e.message),
    );

    db.put('agents', 'a1', { id: 'a1', kind: 'agent' }, { kind: 'agent' });
    assert.equal(db.list<{ id: string }>('agents', 'kind = ?', ['agent']).length, 1);

    const bad = [
      ['kind = ? OR 1=1', ['agent']],
      ['kind = ?; DROP TABLE agents', ['agent']],
      ['no_such_column = ?', ['x']],
      ['kind = ?', ['a', 'b']],
      ['kind = ?', []],
    ] as const;
    for (const [where, params] of bad) {
      assert.throws(
        () => db.list('agents', where, [...params]),
        (e: unknown) => e instanceof DatabaseError,
        `rejects ${where}`,
      );
    }
    assert.throws(() => db.list('agents', '', ['x']), DatabaseError);
    assert.equal(db.count('agents'), 1, 'rejected queries ran nothing');
  } finally {
    db.close();
  }
});

test('P1: an unchanged row object skips JSON.stringify, a replaced one does not', () => {
  let stringified = 0;
  const puts: string[] = [];
  const store = {
    put: (table: string, id: string) => { puts.push(`${table}::${id}`); },
    delete: () => true,
  };
  const writer = new IncrementalWriter(store);
  const stable = {
    id: 'm1',
    text: 'hello',
    toJSON() {
      stringified += 1;
      return { id: 'm1', text: 'hello' };
    },
  };

  writer.write('messages', [{ id: 'm1', data: stable }]);
  assert.equal(stringified, 1);
  assert.equal(puts.length, 1);

  writer.write('messages', [{ id: 'm1', data: stable }]);
  assert.equal(stringified, 1, 'same object identity must not be serialised again');
  assert.equal(puts.length, 1, 'unchanged row is not written');

  const replaced = {
    id: 'm1',
    text: 'changed',
    toJSON() {
      stringified += 1;
      return { id: 'm1', text: 'changed' };
    },
  };
  writer.write('messages', [{ id: 'm1', data: replaced }]);
  assert.equal(stringified, 2, 'a new object is serialised to detect the change');
  assert.equal(puts.length, 2, 'changed row is written');
  assert.equal(writer.seen.size, 1);
});

test('L2: writer snapshot maps shrink when rows disappear even without store.delete', () => {
  const writer = new IncrementalWriter({ put: () => {} });
  writer.write('memory_records', [
    { id: 'a', data: { id: 'a', text: 'one' } },
    { id: 'b', data: { id: 'b', text: 'two' } },
  ]);
  assert.equal(writer.seen.size, 2);
  assert.ok(writer.live.get('memory_records')?.has('b'));

  writer.write('memory_records', [{ id: 'a', data: { id: 'a', text: 'one' } }]);
  assert.equal(writer.seen.size, 1, 'seen must drop the removed row');
  assert.equal(writer.seen.has('memory_records::b'), false);
  assert.deepEqual([...(writer.live.get('memory_records') ?? [])], ['a']);
});

test('P2: tailEntries and ids read bounded windows without decoding the whole table', () => {
  const db = new LocalDatabase();
  try {
    db.open();
    for (let i = 0; i < 5; i += 1) db.put('audit_records', `id-${i}`, { id: `id-${i}`, n: i });
    assert.deepEqual(db.ids('audit_records'), ['id-0', 'id-1', 'id-2', 'id-3', 'id-4']);

    const tail = db.tailEntries<{ id: string; n: number }>('audit_records', 2);
    assert.deepEqual(tail.map((row) => row.id), ['id-3', 'id-4'], 'newest rows, oldest first');
    assert.equal(tail[1]!.data.n, 4);
    assert.equal(db.tailEntries('audit_records', 99).length, 5);
    assert.equal(db.tailEntries('audit_records', 0).length, 0);
    assert.throws(() => db.tailEntries('audit_records', -1), DatabaseError);
    assert.throws(() => db.tailEntries('audit_records', 1.5), DatabaseError);
    assert.ok(MAX_AUDIT_RECORDS > 0);
  } finally {
    db.close();
  }
});

test('M7: audit labels and details cannot forge lines or carry control characters', () => {
  const log = new AuditLog(() => 100);
  const appended = log.append({
    deviceId: 'd1',
    capability: 'device.pair',
    target: 'pairing',
    outcome: 'allowed',
    detail: 'evil\nline\twith\u001b[31m',
  });
  assert.equal(appended.detail.includes('\n'), false);
  assert.equal(appended.detail.includes('\t'), false);
  assert.equal(appended.detail.includes('\u001b'), false);

  log.update(appended.id, { detail: 'new\nline' });
  assert.equal(log.records[0]!.detail, 'new line');
  assert.notEqual(log.records[0], appended, 'update replaces the record object');

  const remote = new RemoteAccess({
    clock: () => 1000,
    sink: new CollectingEventSink(),
    pairingTtlMs: 60_000,
    codeFactory: () => 'CODE1234',
  });
  const key = generateIdentity(() => 0).publicKey;
  remote.enable();
  remote.startPairing();
  const label = 'evil"\nforged=1\u001b[2J';
  assert.equal(remote.completePairing('CODE1234', label, key).ok, true);
  const row = remote.auditRecords().find((r) => r.capability === 'device.pair')!;
  assert.equal(row.detail.includes('\n'), false, 'label newline must not survive');
  assert.equal(row.detail.includes('\u001b'), false, 'label escape must not survive');
  assert.match(row.detail, /^paired device "/);
  assert.ok(row.detail.includes('\\"'), 'quotes are escaped inside the JSON string');
});

test('P4: status counts live grants in one pass and prunes expired ones', () => {
  let t = 1_000;
  const remote = new RemoteAccess({
    clock: () => t,
    sink: new CollectingEventSink(),
    pairingTtlMs: 60_000,
    codeFactory: () => 'CODE1234',
  });
  remote.enable();
  remote.startPairing();
  const id = remote.completePairing('CODE1234', 'phone', generateIdentity(() => 0).publicKey).deviceId!;
  assert.equal(remote.grant(id, 'group.send', 1_000).allowed, true);
  assert.equal(remote.status().activeGrants, 1);
  t += 1_001;
  assert.equal(remote.status().activeGrants, 0);
  assert.equal(remote.permissions.grants.has(id), false, 'expired grant entry is dropped');
});

test('L1: the collecting event sink keeps only its bounded window', () => {
  const sink = new CollectingEventSink(3);
  for (let i = 0; i < 5; i += 1) sink.emit({ type: 'memory.written', at: i, recordId: `r${i}` });
  assert.equal(sink.events.length, 3);
  assert.deepEqual(sink.ofType('memory.written').map((e) => e.recordId), ['r2', 'r3', 'r4']);
  assert.equal(new CollectingEventSink().capacity, MAX_COLLECTED_EVENTS);
});

test('N3: failure counting is O(1) and survives restore', () => {
  let seq = 0;
  const make = () => new TaskBoard({
    clock: () => 1000,
    idFactory: (prefix) => `${prefix}-${++seq}`,
    maxAttempts: 2,
  });
  const board = make();
  const task = board.create({ groupId: 'g1', title: 'fix it' });
  const first = board.dispatch(task.id, 'agent-a');
  assert.equal(board.fail(task.id, { dispatchId: first.id, reason: 'boom' }).status, 'ready');
  assert.equal(board.get(task.id)?.status, 'ready');

  const restored = make();
  restored.restore({
    tasks: board.list(),
    dispatches: [...board.dispatches.values()],
  });
  const second = restored.dispatch(task.id, 'agent-a');
  const blocked = restored.fail(task.id, { dispatchId: second.id, reason: 'again' });
  assert.equal(blocked.status, 'blocked', 'restored failed dispatch counts toward the limit');
  assert.match(blocked.blockedReason ?? '', /Gave up after 2 attempts/);
});
