// The coverage gate's retry decision. Release #16 failed on the Windows
// runner with every test passing: a grandchild the suite killed left an
// empty NODE_V8_COVERAGE file and Node failed the run while reporting
// coverage. The wrapper retries that signature once — and only that
// signature, so a threshold miss or a real failure still fails the gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COVERAGE_ARGS,
  isEmptyCoverageComplaint,
  parseTestSummary,
  shouldRetryCoverage,
} from '../scripts/run-coverage.mjs';
import { childEnvironment, isLaunchHijackingName, stripCoverageEnv } from '../src/core/child-env.ts';

// Windows-flavoured transcript: backslash paths, CRLF, spec reporter.
const WINDOWS_PASS_WITH_EMPTY_COVERAGE = [
  '✔ mcp: stdio server round trip (D:\\a\\looma-desk\\looma-desk\\tests\\mcp.test.ts:1:1)',
  'ℹ tests 1220',
  'ℹ suites 0',
  'ℹ pass 1215',
  'ℹ fail 0',
  'ℹ cancelled 0',
  'ℹ skipped 5',
  'ℹ todo 0',
  'ℹ duration_ms 81234.5',
  '(node:4242) Warning: coverage file is empty',
  '',
].join('\r\n');

test('coverage gate: thresholds stay declared in the wrapper args', () => {
  assert.ok(COVERAGE_ARGS.includes('--experimental-test-coverage'));
  assert.ok(COVERAGE_ARGS.includes('--test-coverage-lines=85'));
  assert.ok(COVERAGE_ARGS.includes('--test-coverage-branches=75'));
  assert.ok(COVERAGE_ARGS.includes('--test-coverage-functions=80'));
  assert.ok(COVERAGE_ARGS.includes('--test-coverage-include=src/**'));
  assert.ok(COVERAGE_ARGS.includes('--test-coverage-exclude=src/renderer/**/*.tsx'),
    'only the React components leave the denominator; renderer logic stays measured');
  assert.equal(COVERAGE_ARGS.some((arg) => arg === '--test-coverage-exclude=src/renderer/**'), false,
    'the whole renderer must not be excluded');
});

test('coverage gate: summary parses from a Windows transcript', () => {
  const summary = parseTestSummary(WINDOWS_PASS_WITH_EMPTY_COVERAGE);
  assert.equal(summary?.tests, 1220);
  assert.equal(summary?.pass, 1215);
  assert.equal(summary?.fail, 0);
  assert.equal(summary?.skipped, 5);
});

test('coverage gate: summary parses TAP output and rejects noise', () => {
  const tap = '# tests 3\n# pass 2\n# fail 1\n# skipped 0\n';
  assert.equal(parseTestSummary(tap)?.fail, 1);
  assert.equal(parseTestSummary('no summary here\nfail whale\n'), null);
  assert.equal(parseTestSummary(''), null);
});

test('coverage gate: empty-coverage signature with zero failures retries', () => {
  assert.equal(isEmptyCoverageComplaint(WINDOWS_PASS_WITH_EMPTY_COVERAGE), true);
  assert.equal(shouldRetryCoverage(1, WINDOWS_PASS_WITH_EMPTY_COVERAGE), true);
  const truncated = WINDOWS_PASS_WITH_EMPTY_COVERAGE.replace(
    'Warning: coverage file is empty',
    'Warning: Could not report code coverage. SyntaxError: Unexpected end of JSON input',
  );
  assert.equal(shouldRetryCoverage(1, truncated), true);
});

test('coverage gate: real failures and threshold misses never retry', () => {
  const failed = WINDOWS_PASS_WITH_EMPTY_COVERAGE.replace('ℹ fail 0', 'ℹ fail 2');
  assert.equal(shouldRetryCoverage(1, failed), false, 'test failures propagate');
  const threshold = WINDOWS_PASS_WITH_EMPTY_COVERAGE.replace(
    '(node:4242) Warning: coverage file is empty',
    'ℹ Error: 84.10% line coverage does not meet threshold of 85%',
  );
  assert.equal(shouldRetryCoverage(1, threshold), false, 'threshold miss propagates');
  assert.equal(shouldRetryCoverage(0, WINDOWS_PASS_WITH_EMPTY_COVERAGE), false, 'success needs no retry');
  assert.equal(shouldRetryCoverage(1, 'ℹ fail 0\n'), false, 'no coverage complaint, no retry');
  assert.equal(
    shouldRetryCoverage(1, 'Warning: coverage file is empty\n'),
    false,
    'no summary proving zero failures, no retry',
  );
});

test('child env: NODE_V8_COVERAGE never reaches external children', () => {
  const env = childEnvironment(
    { PATH: '/usr/bin', NODE_V8_COVERAGE: 'C:\\Temp\\cov', Node_V8_Coverage: 'x' },
    { NODE_V8_COVERAGE: 'C:\\elsewhere', KEEP: '1' },
  );
  assert.equal(env['PATH'], '/usr/bin');
  assert.equal(env['KEEP'], '1');
  assert.deepEqual(
    Object.keys(env).filter((name) => name.toUpperCase() === 'NODE_V8_COVERAGE'),
    [],
  );
  assert.equal(isLaunchHijackingName('NODE_V8_COVERAGE'), true);
  assert.equal(isLaunchHijackingName('node_v8_coverage'), true);
  const stripped = stripCoverageEnv({ NODE_V8_COVERAGE: 'a', OTHER: 'b' });
  assert.deepEqual(stripped, { OTHER: 'b' });
});
