// The verify chain is the release gate: the release workflow runs
// `pnpm run verify`, so whatever is not in that chain is not enforced before
// a release ships. These cases pin the two stages that used to be optional —
// the coverage thresholds (defined in test:coverage but run by nobody) and
// the looma-node packaging dry run (node/ had tests but no pipeline stage) —
// so removing either from the chain fails here instead of silently
// un-enforcing it. They also run the node dry run itself, which is how the
// CI behaviour suite (which mirrors verify step by step) covers it too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyLoomaNode } from '../scripts/verify-looma-node.mjs';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

function coverageFlags(script: string): string[] {
  return [...script.matchAll(/--test-coverage-[a-z]+(?:=[^\s"]+)?/g)].map((m) => m[0]).sort();
}

test('verify enforces the same coverage thresholds as test:coverage', () => {
  const declared = coverageFlags(pkg.scripts['test:coverage']);
  assert.ok(declared.includes('--test-coverage-lines=85'), 'line threshold declared');
  assert.ok(declared.includes('--test-coverage-branches=75'), 'branch threshold declared');
  assert.ok(declared.includes('--test-coverage-functions=80'), 'function threshold declared');
  assert.deepEqual(
    coverageFlags(pkg.scripts.verify),
    declared,
    'verify runs the suite once, with the declared thresholds — no second run, no drift',
  );
  assert.match(pkg.scripts.verify, /--experimental-test-coverage/);
});

test('verify includes the looma-node packaging dry run', () => {
  assert.match(pkg.scripts.verify, /scripts\/verify-looma-node\.mjs/);
  assert.match(pkg.scripts['verify:node'], /scripts\/verify-looma-node\.mjs/);
});

test('looma-node packaging dry run passes on this tree', () => {
  const result = verifyLoomaNode();
  assert.match(result.name, /^looma-node-.+\.tar\.gz$/);
  assert.ok(result.bytes > 0);
  assert.match(result.sha, /^[0-9a-f]{64}$/);
  assert.ok(result.modules >= 5, 'daemon entry plus lib modules parse');
});
