import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAIMS_FILE, SECURITY_DOC, lintDocs } from '../scripts/doc-lint.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function writeFile(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'looma-doc-lint-'));
  writeFile(join(dir, 'docs', 'SECURITY.md'), [
    '# Security',
    '',
    'See `src/host/a.ts` and `tests/a.test.ts`.',
    '',
    '## Local API',
    '',
    'Claim text.',
    '',
  ].join('\n'));
  writeFile(join(dir, 'docs', 'guide.md'), '# Guide\n\n[Security](SECURITY.md)\n');
  writeFile(join(dir, 'src', 'host', 'a.ts'), 'export const a = 1;\n');
  writeFile(join(dir, 'tests', 'a.test.ts'), "test('auth: token is required', () => {});\n");
  writeFile(join(dir, CLAIMS_FILE), JSON.stringify({
    version: 1,
    claims: [{
      id: 'local-api-token',
      section: 'Local API',
      sources: ['src/host/a.ts'],
      tests: [{ file: 'tests/a.test.ts', pattern: 'auth: token is required' }],
    }],
  }, null, 2) + '\n');
  return dir;
}

test('doc lint: the repository security claims map to existing code and tests', () => {
  const result = lintDocs(root);
  assert.equal(result.skipped, false);
  assert.deepEqual(result.findings, []);
  assert.equal(result.ok, true);
  assert.ok(result.stats.claims >= 10);
  assert.ok(result.stats.paths >= 5);
  assert.ok(result.stats.links >= 1);
});

test('doc lint: a well-formed fixture passes', () => {
  const dir = makeFixture();
  try {
    const result = lintDocs(dir);
    assert.equal(result.ok, true, result.findings.join('\n'));
    assert.equal(result.skipped, false);
    assert.equal(result.stats.docs, 2);
    assert.equal(result.stats.claims, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doc lint: missing docs are skipped rather than failing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-doc-lint-empty-'));
  try {
    const result = lintDocs(dir);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doc lint: drift in section, source, test title and links is reported', () => {
  const dir = makeFixture();
  try {
    writeFile(join(dir, CLAIMS_FILE), JSON.stringify({
      version: 1,
      claims: [
        {
          id: 'stale',
          section: 'Removed section',
          sources: ['src/host/missing.ts'],
          tests: [{ file: 'tests/a.test.ts', pattern: 'auth: renamed title' }],
        },
        {
          id: 'stale',
          section: 'Local API',
          sources: ['../outside.ts'],
          tests: [{ file: 'tests/missing.test.ts', pattern: 'x' }],
        },
      ],
    }));
    writeFile(join(dir, 'docs', 'SECURITY.md'), [
      '# Security',
      '',
      'Uses `src/host/missing.ts` and [Guide](missing-guide.md).',
      '',
      '## Local API',
      '',
    ].join('\n'));
    const result = lintDocs(dir);
    assert.equal(result.ok, false);
    const text = result.findings.join('\n');
    assert.match(text, /section not found in docs\/SECURITY\.md: Removed section/);
    assert.match(text, /references a missing file: src\/host\/missing\.ts/);
    assert.match(text, /verifying test missing in tests\/a\.test\.ts: auth: renamed title/);
    assert.match(text, /repeats id stale/);
    assert.match(text, /not a safe relative path: \.\.\/outside\.ts/);
    assert.match(text, /broken relative link missing-guide\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doc lint: a SECURITY.md without a claims map, or malformed JSON, fails', () => {
  const dir = makeFixture();
  try {
    writeFile(join(dir, CLAIMS_FILE), '{ not json');
    const malformed = lintDocs(dir);
    assert.equal(malformed.ok, false);
    assert.match(malformed.findings.join('\n'), /not valid JSON/);

    rmSync(join(dir, CLAIMS_FILE));
    const missing = lintDocs(dir);
    assert.equal(missing.ok, false);
    assert.match(missing.findings.join('\n'), /missing docs\/security-claims\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
