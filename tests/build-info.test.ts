import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectBuildInfo, writeBuildInfo, BUILD_INFO_SCHEMA } from '../scripts/build-info.mjs';

test('build info: records the current commit, tree and dirty state', () => {
  const info = collectBuildInfo();
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(info.schema, BUILD_INFO_SCHEMA);
  assert.equal(info.product, pkg.name);
  assert.equal(info.version, pkg.version);
  assert.match(info.commit ?? '', /^[0-9a-f]{40}$/);
  assert.match(info.tree ?? '', /^[0-9a-f]{40}$/);
  assert.equal(typeof info.dirty, 'boolean');
  assert.match(info.statusHash ?? '', /^[0-9a-f]{64}$/);
  assert.match(info.builtAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
});

test('build info: the written document is UTF-8 without BOM and ends with LF', () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-build-info-'));
  const out = join(dir, 'build-info.json');
  const { path, info } = writeBuildInfo({ out });
  const bytes = readFileSync(path);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(path, out);
  assert.notDeepEqual(bytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  assert.ok(bytes.at(-1) === 0x0a);
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), info);
});
