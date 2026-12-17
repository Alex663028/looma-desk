import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditRecord } from '../src/contracts/domain.ts';
import {
  AuditLog,
  MAX_AUDIT_AGE_MS,
  MAX_AUDIT_RECORDS,
  type AuditRotationReason,
} from '../src/core/remote/audit-log.ts';
import {
  AuditArchive,
  DEFAULT_AUDIT_ARCHIVE_MAX_BYTES,
  DEFAULT_AUDIT_ARCHIVE_MAX_FILES,
} from '../src/core/remote/audit-archive.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

function record(index: number, at: number): AuditRecord {
  return {
    id: `audit-${index}`,
    at,
    deviceId: 'device-1',
    capability: 'roster.read',
    target: `target-${index}`,
    outcome: 'allowed',
    detail: `detail ${index}`,
  };
}

function input(index: number) {
  return {
    deviceId: 'device-1',
    capability: 'roster.read' as const,
    target: `target-${index}`,
    outcome: 'allowed' as const,
    detail: `detail ${index}`,
  };
}

test('audit log archives overflow by capacity without dropping it on the floor', () => {
  const drops: { records: AuditRecord[]; reason: AuditRotationReason }[] = [];
  let now = 1_000;
  const log = new AuditLog(() => now, {
    maxRecords: 2,
    onRotate: (records, reason) => drops.push({ records, reason }),
  });
  log.append(input(1));
  log.append(input(2));
  now = 1_001;
  log.append(input(3));
  assert.equal(log.records.length, 2);
  assert.deepEqual(log.records.map((r) => r.target), ['target-2', 'target-3']);
  assert.equal(drops.length, 1);
  assert.equal(drops[0]!.reason, 'capacity');
  assert.deepEqual(drops[0]!.records.map((r) => r.target), ['target-1']);
  assert.equal(log.rotated, 1);
  assert.equal(log.archiveFailures, 0);
});

test('audit log rotates rows past the age limit and keeps newer rows', () => {
  const drops: { records: AuditRecord[]; reason: AuditRotationReason }[] = [];
  let now = 0;
  const log = new AuditLog(() => now, {
    maxRecords: 10,
    maxAgeMs: 100,
    onRotate: (records, reason) => drops.push({ records, reason }),
  });
  log.append(input(1));
  now = 100;
  log.append(input(2));
  now = 151;
  log.append(input(3));
  assert.deepEqual(log.records.map((r) => r.target), ['target-2', 'target-3']);
  assert.equal(drops.length, 1);
  assert.equal(drops[0]!.reason, 'expired');
  assert.deepEqual(drops[0]!.records.map((r) => r.target), ['target-1']);
});

test('audit log restore applies age and capacity policy to restored rows', () => {
  const drops: { records: AuditRecord[]; reason: AuditRotationReason }[] = [];
  let now = 500;
  const log = new AuditLog(() => now, {
    maxRecords: 2,
    maxAgeMs: 200,
    onRotate: (records, reason) => drops.push({ records, reason }),
  });
  log.restore([record(1, 100), record(2, 450), record(3, 480), record(4, 490)]);
  assert.deepEqual(log.records.map((r) => r.id), ['audit-3', 'audit-4']);
  assert.deepEqual(drops.map((d) => d.reason), ['expired', 'capacity']);
  assert.deepEqual(drops[0]!.records.map((r) => r.id), ['audit-1']);
  assert.deepEqual(drops[1]!.records.map((r) => r.id), ['audit-2']);
});

test('a failing rotation hook cannot fail an audited append', () => {
  const errors: string[] = [];
  const log = new AuditLog(() => 10, {
    maxRecords: 1,
    onRotate: () => { throw new Error('disk full'); },
    onRotateError: (error, reason) => errors.push(`${reason}: ${(error as Error).message}`),
  });
  log.append(input(1));
  assert.doesNotThrow(() => log.append(input(2)));
  assert.equal(log.records.length, 1);
  assert.equal(log.archiveFailures, 1);
  assert.equal(log.lastArchiveError, 'disk full');
  assert.deepEqual(errors, ['capacity: disk full']);
});

test('audit log rejects invalid retention limits', () => {
  assert.throws(() => new AuditLog(() => 0, { maxRecords: 0 }), /maxRecords/);
  assert.throws(() => new AuditLog(() => 0, { maxRecords: 1.5 }), /maxRecords/);
  assert.throws(() => new AuditLog(() => 0, { maxAgeMs: 0 }), /maxAgeMs/);
  assert.throws(() => new AuditLog(() => 0, { maxAgeMs: Number.POSITIVE_INFINITY }), /maxAgeMs/);
  assert.ok(MAX_AUDIT_RECORDS > 0);
  assert.ok(MAX_AUDIT_AGE_MS > 0);
});

test('audit archive writes JSONL and rotates by size with a bounded file count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-audit-archive-'));
  try {
    const filePath = join(dir, 'nested', 'audit-archive.jsonl');
    const archive = new AuditArchive({ filePath, maxBytes: 1, maxFiles: 3 });
    archive.append([]);
    assert.equal(existsSync(filePath), false, 'an empty batch writes nothing');
    for (let i = 1; i <= 5; i += 1) archive.append([record(i, i)]);
    assert.deepEqual(archive.files(), [filePath, `${filePath}.1`, `${filePath}.2`]);
    assert.deepEqual(readdirSync(join(dir, 'nested')).sort(), [
      'audit-archive.jsonl',
      'audit-archive.jsonl.1',
      'audit-archive.jsonl.2',
    ]);
    const read = (name: string) => readFileSync(name, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as AuditRecord);
    assert.equal(read(filePath)[0]!.id, 'audit-5');
    assert.equal(read(`${filePath}.1`)[0]!.id, 'audit-4');
    assert.equal(read(`${filePath}.2`)[0]!.id, 'audit-3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit archive splits a large batch across rotated files and preserves order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-audit-archive-batch-'));
  try {
    const filePath = join(dir, 'audit-archive.jsonl');
    const archive = new AuditArchive({ filePath, maxBytes: 1, maxFiles: 4 });
    archive.append([record(1, 1), record(2, 2), record(3, 3)]);
    const all = archive.files().reverse().flatMap((file) => (
      readFileSync(file, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as AuditRecord).id)
    ));
    assert.deepEqual(all, ['audit-1', 'audit-2', 'audit-3']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit archive defaults are bounded and options are validated', () => {
  assert.ok(DEFAULT_AUDIT_ARCHIVE_MAX_BYTES > 0);
  assert.ok(DEFAULT_AUDIT_ARCHIVE_MAX_FILES >= 1);
  assert.throws(() => new AuditArchive({ filePath: '' }), /filePath/);
  assert.throws(() => new AuditArchive({ filePath: 'x', maxBytes: 0 }), /maxBytes/);
  assert.throws(() => new AuditArchive({ filePath: 'x', maxFiles: 0 }), /maxFiles/);
  const single = new AuditArchive({ filePath: join(tmpdir(), `looma-single-${process.pid}.jsonl`), maxBytes: 1, maxFiles: 1 });
  assert.equal(single.files().length, 0);
});

test('host rotates audit rows into a JSONL archive beside the database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-audit-host-'));
  const host = new AppHost({ dbPath: join(dir, 'state.sqlite'), clock: () => 1_700_000_000_000 });
  try {
    const info = await host.dispatch(IPC_CHANNELS.appInfo, undefined) as { contractVersion: number };
    assert.ok(info.contractVersion >= 1);
    assert.ok(host.auditArchive, 'a file-backed host wires an archive');
    for (let i = 0; i < MAX_AUDIT_RECORDS + 1; i += 1) {
      host.remote.audit.append({
        deviceId: 'device-1',
        capability: 'roster.read',
        target: `target-${i}`,
        outcome: 'allowed',
        detail: `row ${i}`,
      });
    }
    assert.equal(host.remote.auditRecords().length, MAX_AUDIT_RECORDS);
    const lines = readFileSync(host.auditArchive.filePath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const archived = JSON.parse(lines[0]!) as AuditRecord;
    assert.equal(archived.target, 'target-0');
    assert.ok(archived.id.startsWith('audit-'));
    host.save();
    assert.equal(host.db.count('audit_records'), MAX_AUDIT_RECORDS);
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
