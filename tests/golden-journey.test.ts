import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, runGoldenJourney } from '../scripts/golden-journey.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts', 'golden-journey.mjs');
const EXPECTED_CHECKS = [
  'health', 'empty-catalogues', 'app-info', 'auth-boundary',
  'agents-created', 'group-created',
  'round-completed', 'usage-recorded', 'history-stored',
  'backup-written', 'backup-content',
];

test('golden journey: canonical path completes in-process', async () => {
  const result = await runGoldenJourney({ log: () => undefined });
  assert.equal(result.ok, true, result.failures.join('; '));
  assert.deepEqual(result.checks.map((c) => c.id), EXPECTED_CHECKS);
  assert.ok(result.checks.every((c) => c.ok), result.failures.join('; '));
  assert.equal(result.summary.agents, 3, "seeded Hermes plus the two created agents");
  assert.equal(result.summary.groups, 1);
  assert.equal(result.summary.agentReplies, 2);
  assert.ok(result.summary.messages >= 3, `messages=${result.summary.messages}`);
  assert.ok(result.summary.tokensIn > 0);
  assert.ok(result.summary.tokensOut > 0);
  assert.equal(result.summary.backupSchema, 'looma-desk/backup@1');
  assert.ok(result.summary.backupPath && !existsSync(result.summary.backupPath),
    'the temporary work directory is removed after the run');
});

test('golden journey: CLI prints PASS lines, writes a report and exits zero', () => {
  const reportDir = mkdtempSync(join(tmpdir(), 'looma-golden-report-'));
  const reportPath = join(reportDir, 'report.json');
  try {
    const result = spawnSync(process.execPath, [script, '--report', reportPath], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS\s+health:/);
    assert.match(result.stdout, /PASS\s+round-completed:/);
    assert.match(result.stdout, /PASS\s+backup-content:/);
    assert.match(result.stdout, /GOLDEN PASS/);
    assert.doesNotMatch(result.stdout, /GOLDEN FAIL/);
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      ok: boolean; checks: { id: string; ok: boolean }[]; summary: { backupSchema: string };
    };
    assert.equal(report.ok, true);
    assert.equal(report.checks.length, EXPECTED_CHECKS.length);
    assert.equal(report.summary.backupSchema, 'looma-desk/backup@1');
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
});

test('golden journey: argument parser rejects unknown flags and missing paths', () => {
  assert.deepEqual(parseArgs([]), { report: undefined, keep: false, help: false });
  assert.deepEqual(parseArgs(['--keep', '--report', 'out.json']), { report: 'out.json', keep: true, help: false });
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--report']), /--report/);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
});
