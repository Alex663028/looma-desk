// looma-node packaging: tarball contents/checksum, install.sh smoke in a
// temp prefix, and shell syntax of every shipped hook.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PACKAGE_FILES, buildTarball, nodeVersion, packageLoomaNode } from '../scripts/package-looma-node.mjs';

const root = join(import.meta.dirname, '..');

function tarEntries(tar: Buffer): string[] {
  const names: string[] = [];
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.subarray(offset, offset + 100).toString('utf8').replace(/\0.*$/, '');
    if (!name) break;
    const size = parseInt(tar.subarray(offset + 124, offset + 136).toString('utf8').trim() || '0', 8);
    names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

test('package: tarball holds exactly the shipped files, deterministically', () => {
  const version = nodeVersion();
  const first = buildTarball(join(root, 'node'), version);
  const second = buildTarball(join(root, 'node'), version);
  assert.deepEqual(first, second, 'same source, same bytes');
  const names = tarEntries(gunzipSync(first));
  assert.deepEqual(names, [...PACKAGE_FILES].sort().map((f) => `looma-node-${version}/${f}`));
  assert.ok(!names.some((n) => n.includes('looma-node.json') && !n.includes('example')), 'no live config in tarball');
});

test('package: SHA256SUMS matches the tarball on disk', () => {
  const out = mkdtempSync(join(tmpdir(), 'looma-node-pkg-'));
  const result = packageLoomaNode(out);
  const bytes = readFileSync(join(out, result.name));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), result.sha);
  assert.equal(readFileSync(join(out, 'SHA256SUMS'), 'utf8'), `${result.sha}  ${result.name}\n`);
});

test('install.sh: installs into a temp prefix, idempotent, keeps config', () => {
  const prefix = join(mkdtempSync(join(tmpdir(), 'looma-node-install-')), 'opt');
  const run = () => execFileSync('sh', [join(root, 'node', 'install.sh'), prefix], { encoding: 'utf8' });
  const first = run();
  assert.match(first, /Bearer token/);
  for (const file of ['looma-node.mjs', 'lib/server.mjs', 'looma-node.json', 'deploy/looma-node.service']) {
    assert.ok(existsSync(join(prefix, file)), `${file} installed`);
  }
  const configBefore = readFileSync(join(prefix, 'looma-node.json'), 'utf8');
  const second = run();
  assert.match(second, /Keeping existing config/);
  assert.equal(readFileSync(join(prefix, 'looma-node.json'), 'utf8'), configBefore, 'upgrade keeps config/token');
});

test('deploy hooks: shell syntax valid', () => {
  for (const file of ['node/install.sh', 'node/deploy/50-looma-node.sh', 'node/deploy/looma-node.openrc']) {
    execFileSync('sh', ['-n', join(root, file)]);
  }
});
