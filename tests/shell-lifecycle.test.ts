import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ShellLifecycle } from '../src/shell/lifecycle.ts';
import { BUNDLED_RUNTIME, validateBundle, descriptorFingerprint } from '../src/shell/runtime-bundle.ts';
import { planMigrations, MigrationPlanError } from '../src/core/storage/migrations.ts';
import { MIGRATIONS, SCHEMA_VERSION, TABLES } from '../src/core/storage/schema.ts';

const shell = readFileSync(fileURLToPath(new URL('../src/shell/main.ts', import.meta.url)), 'utf8');

test('startup evidence: the state machine is not presented as a process supervisor', () => {
  assert.doesNotMatch(shell, /new\s+ShellLifecycle\s*\(/, 'the placeholder supervisor must not be wired into production');
  assert.doesNotMatch(shell, /from\s+['"]\.\/lifecycle\.ts['"]/, 'startup must not imply optional runtime readiness');
  assert.doesNotMatch(shell, /child_process|\bspawn\s*\(|\bexecFile\s*\(/, 'no agent process is started or probed');
});

test('smoke evidence: the report claims only the services it actually started', () => {
  const report = shell.match(/const lines: string\[\] = \[([\s\S]*?)\n    \];/)?.[1] ?? '';
  assert.match(report, /`backend\s+host \+ web server started`/);
  assert.match(report, /`renderer\s+served from/);
  assert.match(report, /off \(correct: requires an explicit action\)/);
  assert.match(report, /'SMOKE PASS'/);
  assert.doesNotMatch(report, /lifecycle|agent process|agent runtime|runtime ready/i, 'smoke must not invent an optional runtime');
  assert.doesNotMatch(shell, /host \+ web server \+ lifecycle started/, 'the stale smoke claim cannot return');
});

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
  // No optional runtime is shipped yet, so this descriptor remains intentionally
  // invalid until a real artifact and build-time checksum are supplied. The release
  // gate must keep refusing it rather than blessing the placeholder as shippable.
  assert.equal(v.ok, false);
  assert.equal(v.problems.length, 1);
  assert.match(v.problems[0] ?? '', /checksum/);
  assert.equal(BUNDLED_RUNTIME.checksum, 'pinned-at-build-time');
  assert.equal(BUNDLED_RUNTIME.version, '0.0.0-pinned');
  assert.equal(BUNDLED_RUNTIME.license, 'MIT');
  assert.ok(BUNDLED_RUNTIME.licenseNoticeRef.length > 0);
  const strict = validateBundle({ ...BUNDLED_RUNTIME, version: '1.0.0', checksum: 'sha256:abc' });
  assert.equal(strict.ok, true);
  assert.equal(descriptorFingerprint(BUNDLED_RUNTIME).length, 8);
});

test('F0: migration planner is contiguous and refuses skips', () => {
  assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
  assert.equal(planMigrations([]).length, MIGRATIONS.length);
  // Derived from MIGRATIONS on purpose. A hardcoded list here meant every new
  // migration needed a second edit, and at v5 this assertion went stale while the
  // schema itself was fine.
  const versions = MIGRATIONS.map((migration) => migration.version);
  assert.deepEqual(versions, versions.map((_, index) => index + 1), 'versions run 1..N with no gap');
  assert.deepEqual(planMigrations([1]).map((migration) => migration.version), versions.slice(1));
  assert.equal(planMigrations(versions).length, 0, 'a fully migrated schema has nothing pending');
  assert.ok(TABLES.includes('paired_devices'));
  assert.ok(TABLES.includes('worktrees'));
  assert.ok(DDLHasAuditTable());
  // Ahead of the schema is a refusal whatever the current version happens to be.
  assert.throws(() => planMigrations([SCHEMA_VERSION + 1]), MigrationPlanError);
  assert.throws(() => planMigrations([99]), MigrationPlanError);
});

function DDLHasAuditTable(): boolean {
  return MIGRATIONS[0]!.statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS audit_records'));
}
