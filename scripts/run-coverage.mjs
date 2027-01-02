// Behaviour suite with coverage thresholds, run as one pass.
//
// Coverage denominator: all of src/ except the React .tsx components (and the
// browser entry main.tsx), which need a DOM runtime the test stack does not carry.
// Renderer view-model, state and mobile logic are measured like any other code.
//
// Why a wrapper instead of the flags inline in package.json: Node's test
// runner collects coverage by setting NODE_V8_COVERAGE for each test-file
// child, and every grandchild those tests spawn (MCP servers, plugins,
// helpers) inherits it and writes its own coverage file on exit. A
// grandchild the suite kills on purpose — the normal way an MCP/plugin
// session ends — can leave that file empty or truncated, and Node then
// fails the whole run ("coverage file is empty" / "Could not report code
// coverage") even though every test passed. That is exactly how Release
// #16 died on the Windows runner (1220 tests, 0 fail, exit 1): Windows
// terminates the child tree harder than Linux, so the race shows there.
//
// The product code now strips NODE_V8_COVERAGE from the environments it
// hands to external children (src/core/child-env.ts, process-runner), which
// removes the known sources. This wrapper is the backstop for any other
// grandchild: if a run fails *only* with that signature — zero test
// failures in the summary and an empty/incomplete coverage file complaint —
// it retries the suite once, loudly. A threshold miss or a real test
// failure never retries; a second identical failure propagates as-is.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COVERAGE_ARGS = [
  '--test',
  '--experimental-test-coverage',
  '--test-coverage-include=src/**',
  // The React components (.tsx) need a DOM renderer that is not a dependency of this
  // repository's test runtime (no jsdom/happy-dom; adding one would change the
  // dependency inventory the compliance gate pins). Everything else under
  // src/renderer — the view-model, state slices, mobile client logic — has real
  // behaviour tests and stays in the denominator.
  '--test-coverage-exclude=src/renderer/**/*.tsx',
  '--test-coverage-exclude=src/renderer/main.tsx',
  '--test-coverage-lines=85',
  '--test-coverage-branches=75',
  '--test-coverage-functions=80',
];

/**
 * Test summary counts from a runner transcript, or null when no summary is
 * present. Handles the spec reporter's "ℹ fail 0" lines (Windows included,
 * where paths in the transcript use backslashes) and TAP's "# fail 0".
 */
export function parseTestSummary(output) {
  const counts = {};
  for (const name of ['tests', 'pass', 'fail', 'skipped', 'cancelled']) {
    const match = new RegExp(`(?:^|\\n)[^\\S\\n]*(?:ℹ|#)?[^\\S\\n]*${name}\\s+(\\d+)\\s*(?:\\n|$)`).exec(output);
    if (match) counts[name] = Number(match[1]);
  }
  return typeof counts.fail === 'number' ? counts : null;
}

/** Node's complaint when a killed grandchild left an empty/truncated file. */
export function isEmptyCoverageComplaint(output) {
  return /coverage file is empty/i.test(output)
    || /Could not report code coverage/i.test(output);
}

/**
 * Retry only the empty-coverage-file race: nonzero exit, a summary proving
 * zero test failures, and the coverage complaint. Threshold failures
 * ("does not meet threshold") and real failures return false.
 */
export function shouldRetryCoverage(exitCode, output) {
  if (!exitCode) return false;
  if (/does not meet threshold/i.test(output)) return false;
  if (!isEmptyCoverageComplaint(output)) return false;
  const summary = parseTestSummary(output);
  return summary !== null && summary.fail === 0;
}

function testFiles(root) {
  return readdirSync(join(root, 'tests'))
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => join('tests', name));
}

function runOnce(root) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    // Let the runner own the coverage directory; an inherited value would
    // point every test child at a directory nobody cleans or reads.
    delete env.NODE_V8_COVERAGE;
    const child = spawn(process.execPath, [...COVERAGE_ARGS, ...testFiles(root)], {
      cwd: root,
      env,
      stdio: ['inherit', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', (chunk) => { output += chunk; process.stderr.write(chunk); });
    child.on('error', (error) => resolve({ code: 1, output: `${output}\n${error}` }));
    child.on('close', (code) => resolve({ code: typeof code === 'number' ? code : 1, output }));
  });
}

export async function runCoverage(root = join(fileURLToPath(import.meta.url), '..', '..')) {
  const first = await runOnce(root);
  if (!shouldRetryCoverage(first.code, first.output)) return first.code;
  console.error(
    '\n[run-coverage] suite passed but a killed child left an empty coverage '
    + 'file (known Node/Windows race); retrying the suite once.',
  );
  const second = await runOnce(root);
  return second.code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await runCoverage();
}
