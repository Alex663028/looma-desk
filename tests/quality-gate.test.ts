import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  analyzeContent, affectedTypecheckProjects, diffBaseline, updateBaselineFile,
  BASELINE_FILE, RULES_FILE,
} from '../scripts/quality-gate.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'scripts', 'quality-gate.mjs');

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env });
}

function git(cwd: string, args: string[]) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'quality-test',
      GIT_AUTHOR_EMAIL: 'quality-test@example.invalid',
      GIT_COMMITTER_NAME: 'quality-test',
      GIT_COMMITTER_EMAIL: 'quality-test@example.invalid',
    },
  });
  assert.equal(res.status, 0, res.stderr);
}

test('quality gate: analyzer counts formatting and type debt without false positives', () => {
  assert.deepEqual(analyzeContent('src/a.ts', 'export const x: number = 1;\n'), { counts: {}, errors: [] });

  const trailing = analyzeContent('src/a.ts', 'const x = 1;  \n');
  assert.equal(trailing.counts['trailing-whitespace'], 1);

  const noNewline = analyzeContent('src/a.ts', 'const x = 1;');
  assert.equal(noNewline.counts['missing-final-newline'], 1);

  const longCode = `const x = "${'a'.repeat(170)}";\n`;
  assert.equal(analyzeContent('src/a.ts', longCode).counts['long-line'], 1);
  assert.equal(analyzeContent('README.md', longCode).counts['long-line'], undefined);

  const suppression = `// ${['@ts-', 'ignore'].join('')}\n`;
  assert.equal(analyzeContent('src/a.ts', suppression).counts['type-suppression'], 1);

  const anyType = `const x = value ${['as', 'any'].join(' ')};\n`;
  assert.equal(analyzeContent('src/a.ts', anyType).counts['explicit-any'], 1);

  // Prose in a comment is not a type annotation, and inline code still counts.
  // The sample text is assembled so this file does not match its own rule.
  const prose = `// loopback is not a boundary${[':', 'any local process'].join('')}\n`;
  assert.equal(analyzeContent('src/a.ts', prose).counts['explicit-any'], undefined);
  const inline = `const x = value ${['as', 'any'].join(' ')}; // kept\n`;
  assert.equal(analyzeContent('src/a.ts', inline).counts['explicit-any'], 1);

  const marker = `// ${['TO', 'DO'].join('')}: later\n`;
  assert.equal(analyzeContent('src/a.ts', marker).counts['todo-marker'], 1);

  const crlf = analyzeContent('src/a.ts', 'const x = 1;\r\n');
  assert.equal(crlf.errors.length, 1);
  assert.match(crlf.errors[0] ?? '', /CRLF/);
});

test('quality gate: ratchet catches growth, accepts equality and reports decreases', () => {
  const debt = { 'src/a.ts': { 'todo-marker': 2, 'long-line': 1 } };
  const baseline = { 'src/a.ts': { 'todo-marker': 1, 'long-line': 1 }, 'src/old.ts': { 'long-line': 3 } };

  const grown = diffBaseline(debt, baseline);
  assert.equal(grown.violations.length, 1);
  assert.deepEqual(grown.violations[0], {
    file: 'src/a.ts', rule: 'todo-marker', current: 2, baseline: 1,
  });

  const equal = diffBaseline(debt, debt);
  assert.equal(equal.violations.length, 0);
  assert.equal(equal.ratchet.length, 0);

  const shrunk = diffBaseline({ 'src/a.ts': { 'todo-marker': 0 } }, { 'src/a.ts': { 'todo-marker': 2 } });
  assert.equal(shrunk.violations.length, 0);
  assert.deepEqual(shrunk.ratchet[0], {
    file: 'src/a.ts', rule: 'todo-marker', current: 0, baseline: 2,
  });

  const newFile = diffBaseline({ 'src/new.ts': { 'explicit-any': 1 } }, {});
  assert.equal(newFile.violations.length, 1);
  assert.equal(newFile.violations[0]?.baseline, 0);

  const stale = diffBaseline({}, baseline, { includeStale: true });
  assert.ok(stale.ratchet.some((r) => r.file === 'src/a.ts' && r.rule === 'todo-marker'));
  assert.ok(stale.ratchet.some((r) => r.file === 'src/old.ts'));

  const scoped = diffBaseline({}, baseline, { files: ['src/a.ts'] });
  assert.ok(scoped.ratchet.some((r) => r.file === 'src/a.ts' && r.rule === 'todo-marker'));
  assert.ok(!scoped.ratchet.some((r) => r.file === 'src/old.ts'),
    'unchanged files outside the scan scope are not reported as decreases');
});

test('quality gate: changed TypeScript files map to the projects that compile them', () => {
  assert.deepEqual(affectedTypecheckProjects(['src/core/a.ts']), [
    'tsconfig.base.json', 'tsconfig.desktop.json', 'tsconfig.electron.json',
  ]);
  assert.deepEqual(affectedTypecheckProjects(['src/renderer/App.tsx', 'tests/x.test.ts']), [
    'tsconfig.base.json', 'tsconfig.renderer.json', 'tsconfig.desktop.json',
  ]);
  assert.deepEqual(affectedTypecheckProjects(['src/host/serve.ts']), [
    'tsconfig.electron.json', 'tsconfig.node.json',
  ]);
  assert.deepEqual(affectedTypecheckProjects(['src/shell/lifecycle.ts']), [
    'tsconfig.base.json', 'tsconfig.desktop.json', 'tsconfig.electron.json',
  ]);
  assert.deepEqual(affectedTypecheckProjects(['README.md']), []);
});

test('quality gate: baseline update refuses growth and tightens decreases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-ratchet-unit-'));
  try {
    writeFileSync(join(dir, 'a.ts'), 'const a = 1;\n');
    const baselinePath = join(dir, 'baseline.json');
    // A fresh baseline may be created, but an existing one cannot grow.
    const created = updateBaselineFile(dir, baselinePath, { 'a.ts': { 'long-line': 2 } }, { allFiles: true });
    assert.equal(created.ok, true);
    const grown = updateBaselineFile(dir, baselinePath, { 'a.ts': { 'long-line': 3 } }, { allFiles: true });
    assert.equal(grown.ok, false);
    assert.equal(grown.increases.length, 1);
    const tightened = updateBaselineFile(dir, baselinePath, { 'a.ts': { 'long-line': 1 } }, { allFiles: true });
    assert.equal(tightened.ok, true);
    assert.equal(readFileSync(baselinePath, 'utf8').includes('"long-line": 1'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quality gate: changed-file CLI focuses on changed files and enforces the ratchet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-ratchet-cli-'));
  try {
    git(dir, ['init', '--quiet']);
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'docs', 'compliance'), { recursive: true });
    const rules = readFileSync(join(root, RULES_FILE), 'utf8');
    writeFileSync(join(dir, RULES_FILE), rules);
    const clean = 'export const a = 1;\n';
    writeFileSync(join(dir, 'src', 'a.ts'), clean);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '--quiet', '-m', 'init']);

    let res = run(dir, ['--update-baseline', '--all', '--no-typecheck']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(readFileSync(join(dir, BASELINE_FILE), 'utf8').includes('"debt": {}'), true);

    res = run(dir, ['--no-typecheck']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /QUALITY PASS/);
    assert.match(res.stdout, /changed vs HEAD/);

    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1; \n');
    res = run(dir, ['--no-typecheck']);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /FAIL\s+src\/a\.ts\s+trailing-whitespace/);

    res = run(dir, ['--update-baseline', '--no-typecheck']);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /baseline refused/);
    assert.equal(readFileSync(join(dir, BASELINE_FILE), 'utf8').includes('src/a.ts'), false);

    // Existing recorded debt may shrink but not grow.
    mkdirSync(join(dir, 'docs', 'quality'), { recursive: true });
    writeFileSync(join(dir, BASELINE_FILE), JSON.stringify({
      version: 1, debt: { 'src/a.ts': { 'trailing-whitespace': 2 } },
    }) + '\n');
    writeFileSync(join(dir, 'src', 'a.ts'), `${clean}// touched\n`);
    res = run(dir, ['--no-typecheck']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /NOTE\s+src\/a\.ts\s+trailing-whitespace/);
    res = run(dir, ['--update-baseline', '--all', '--no-typecheck']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(readFileSync(join(dir, BASELINE_FILE), 'utf8').includes('src/a.ts'), false);

    // The focused compliance scan catches a forbidden identifier in a new file.
    const parsed = JSON.parse(rules) as { forbiddenPatterns: string[] };
    const token = (parsed.forbiddenPatterns[0] ?? 'forbidden').replace(/\\(.)/g, '$1');
    writeFileSync(join(dir, 'src', 'bad.ts'), `export const bad = '${token}';\n`);
    res = run(dir, ['--no-typecheck']);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /FAIL\s+compliance\s+forbidden identifier in src\/bad\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quality gate: committed baseline matches the repository', () => {
  const res = run(root, ['--all', '--no-typecheck']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /QUALITY PASS/);
});
