// Repo hygiene gates.
//
// The working tree is the only place a line-ending mistake can exist: git normalises
// on commit, so `.gitattributes` declaring `eol=lf` is never enforced by history. The
// mistake surfaces nowhere until a test reads a source file as text and matches across
// a newline, which is exactly what `reachability.test.ts` does - a tree whose sources
// had been rewritten with CRLF failed there and nowhere else. Checking the invariant
// here names the broken rule instead of leaving it to one test's line-ending
// assumption, and it fails on the file that broke it rather than on a distant match.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Directories that hold generated output or third-party content, never sources. */
const SKIP = new Set([
  'node_modules', '.git', '.cache', '.smoke', 'data',
  'dist', 'build', 'coverage', 'release',
]);

/** The extensions `.gitattributes` pins to LF. */
const LF_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.txt',
  '.css', '.html', '.sql', '.yml', '.yaml',
]);

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, found);
    else if (LF_EXTENSIONS.has(name.slice(name.lastIndexOf('.')))) {
      found.push(relative(ROOT, full).split(sep).join('/'));
    }
  }
  return found;
}

test('line endings: every source file is stored with LF', () => {
  const files = sourceFiles(ROOT);
  // A walk that found nothing would satisfy the check below with no evidence at all.
  assert.ok(files.length > 100, `the walk must reach the sources, found ${files.length}`);

  const offenders = files.filter((file) => readFileSync(join(ROOT, file)).includes(0x0d));
  assert.deepEqual(
    offenders,
    [],
    `these files carry a CR; .gitattributes declares eol=lf, so rewrite them:\n${offenders.join('\n')}`,
  );
});
