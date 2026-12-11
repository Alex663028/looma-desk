import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDatabase } from '../src/core/storage/database.ts';
import { IncrementalWriter } from '../src/host/persistence.ts';
import { planMigrations, MigrationPlanError } from '../src/core/storage/migrations.ts';
import { MIGRATIONS, TABLES, SCHEMA_VERSION } from '../src/core/storage/schema.ts';

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'looma-')), 'state.sqlite');
}

test('M2: migrations apply once against a real SQLite file', () => {
  const path = tempDb();
  const db = new LocalDatabase(path);
  assert.deepEqual(db.appliedVersions(), []);
  const first = db.open();
  assert.equal(first.length, 2);
  assert.deepEqual(first.map((migration) => migration.version), [1, 2]);
  assert.deepEqual(db.appliedVersions(), [1, 2]);
  assert.equal(db.open().length, 0, 'idempotent on reopen');
  assert.equal(db.schemaVersion(), SCHEMA_VERSION);
  db.close();
  rmSync(path, { force: true });
});

test('M2: every declared table exists in the real database', () => {
  const db = new LocalDatabase(':memory:');
  db.open();
  for (const t of TABLES) assert.equal(db.tableExists(t), true, `table ${t} should exist`);
  db.close();
});

test('M2: put/get/list/remove/count round-trip JSON documents', () => {
  const db = new LocalDatabase(':memory:');
  db.open();
  db.put('agents', 'a1', { displayName: 'Writer', nested: { a: [1, 2] } }, { kind: 'agent' });
  assert.deepEqual(db.get('agents', 'a1'), { displayName: 'Writer', nested: { a: [1, 2] } });
  db.put('agents', 'a1', { displayName: 'Writer II' }, { kind: 'agent' });
  assert.equal((db.get<{ displayName: string }>('agents', 'a1'))?.displayName, 'Writer II');
  db.put('agents', 'a2', { displayName: 'Coder' }, { kind: 'agent' });
  assert.equal(db.list('agents').length, 2);
  assert.equal(db.list('agents', 'kind = ?', ['agent']).length, 2);
  assert.equal(db.remove('agents', 'a2'), true);
  assert.equal(db.count('agents'), 1);
  db.clear('agents');
  assert.equal(db.count('agents'), 0);
  db.close();
});

test('M2: unknown table is rejected (no SQL injection surface)', () => {
  const db = new LocalDatabase(':memory:');
  db.open();
  assert.throws(() => db.put('agents; DROP TABLE agents', 'x', {}), /Unknown table/);
  db.close();
});

test('M2: the writer can delete through the database, not just through a fake', () => {
  // Regression: LocalDatabase had `remove` but the writer calls `store.delete`, so
  // the optional-delete guard made every deletion a no-op. A forgotten memory and a
  // removed provider both reappeared after a restart because the row stayed on disk.
  const db = new LocalDatabase(':memory:');
  db.open();
  assert.equal(typeof db.delete, 'function', 'the store must expose the name the writer uses');
  const w = new IncrementalWriter(db);
  w.write('memory_records', [{ id: 'm1', data: { text: 'forget me' } }, { id: 'm2', data: { text: 'keep' } }]);
  assert.equal(db.count('memory_records'), 2);
  w.write('memory_records', [{ id: 'm2', data: { text: 'keep' } }]);
  assert.equal(db.count('memory_records'), 1, 'the vanished row is removed from SQLite');
  assert.equal(db.get<{ text: string }>('memory_records', 'm1'), null);
  db.close();
});

test('M2: migration planner validates gaps', () => {
  assert.equal(planMigrations([], MIGRATIONS).length, 2);
  assert.deepEqual(planMigrations([1], MIGRATIONS).map((migration) => migration.version), [2]);
  assert.throws(() => planMigrations([3], MIGRATIONS), MigrationPlanError);
});

test('M2: a v1 database upgrades in place without losing existing data', () => {
  const path = tempDb();
  const db = new LocalDatabase(path);
  db.open([MIGRATIONS[0]!]);
  db.put('agents', 'a1', { displayName: 'Writer' }, { kind: 'agent' });
  db.close();

  const upgraded = new LocalDatabase(path);
  const pending = upgraded.open();
  assert.deepEqual(pending.map((migration) => migration.version), [2]);
  assert.deepEqual(upgraded.appliedVersions(), [1, 2]);
  assert.equal(upgraded.tableExists('ledger_hard_stops'), true);
  assert.deepEqual(upgraded.get('agents', 'a1'), { displayName: 'Writer' });
  upgraded.close();
  rmSync(path, { force: true });
});
