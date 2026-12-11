import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShellLifecycle } from '../src/shell/lifecycle.ts';
import { BUNDLED_RUNTIME, validateBundle, descriptorFingerprint } from '../src/shell/runtime-bundle.ts';
import { planMigrations, MigrationPlanError } from '../src/core/storage/migrations.ts';
import { MIGRATIONS, SCHEMA_VERSION, TABLES } from '../src/core/storage/schema.ts';

test('F0: lifecycle reaches ready after a few failed probes', async () => {
  let attempts = 0;
  const l = new ShellLifecycle({
    probe: () => ++attempts >= 3,
    wait: async () => {},
    clock: () => 1,
  });
  const phase = await l.start();
  assert.equal(phase, 'ready');
  assert.equal(l.snapshot().probes, 3);
  assert.ok(l.snapshot().readyAt !== null);
});

test('F0: lifecycle degrades when probes are exhausted', async () => {
  const l = new ShellLifecycle({ probe: () => false, maxProbeAttempts: 4, wait: async () => {} });
  const phase = await l.start();
  assert.equal(phase, 'degraded');
  assert.match(l.snapshot().lastError ?? '', /did not become ready/);
});

test('F0: restart budget is bounded', async () => {
  const l = new ShellLifecycle({ probe: () => true, maxRestarts: 2, wait: async () => {} });
  await l.start();
  assert.equal(l.noteCrash(), true);
  assert.equal(l.noteCrash(), true);
  assert.equal(l.noteCrash(), false, 'third crash exhausts budget');
  assert.equal(await l.restart(), 'failed');
});

test('F0: bundled runtime descriptor retains its permissive license notice', () => {
  const v = validateBundle(BUNDLED_RUNTIME);
  // The pinned checksum is intentionally a build-time placeholder in M1.
  assert.equal(v.ok, false);
  assert.equal(v.problems.length, 1);
  assert.match(v.problems[0] ?? '', /checksum/);
  assert.equal(BUNDLED_RUNTIME.license, 'MIT');
  assert.ok(BUNDLED_RUNTIME.licenseNoticeRef.length > 0);
  const strict = validateBundle({ ...BUNDLED_RUNTIME, version: '1.0.0', checksum: 'sha256:abc' });
  assert.equal(strict.ok, true);
  assert.equal(descriptorFingerprint(BUNDLED_RUNTIME).length, 8);
});

test('F0: migration planner is contiguous and refuses skips', () => {
  assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
  assert.equal(planMigrations([]).length, MIGRATIONS.length);
  assert.deepEqual(planMigrations([1]).map((migration) => migration.version), [2]);
  assert.equal(planMigrations([1, 2]).length, 0);
  assert.ok(TABLES.includes('paired_devices'));
  assert.ok(DDLHasAuditTable());
  assert.throws(() => planMigrations([3]), MigrationPlanError);
  assert.throws(() => planMigrations([99]), MigrationPlanError);
});

function DDLHasAuditTable(): boolean {
  return MIGRATIONS[0]!.statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS audit_records'));
}
