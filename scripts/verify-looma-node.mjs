#!/usr/bin/env node
// Dry-run gate for looma-node packaging, wired into `pnpm run verify` so the
// daemon under node/ cannot silently fall out of the pipeline: the release
// workflow runs `verify`, and the CI behaviour suite runs the same checks
// through tests/verify-chain.test.ts. Nothing is written to the tree — the
// tarball is built in memory and compared against itself.
//
// What it proves:
//   - every file in PACKAGE_FILES exists and the tarball holds exactly those
//     files, under the versioned prefix, with no live config inside;
//   - packaging is deterministic (same source, same bytes, same SHA-256);
//   - every shipped .mjs parses (`node --check`);
//   - the shipped shell hooks parse (`sh -n`) where a POSIX shell exists.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { PACKAGE_FILES, buildTarball, nodeVersion } from './package-looma-node.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function tarEntries(tar) {
  const names = [];
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.subarray(offset, offset + 100).toString('utf8').replace(/\0.*$/, '');
    if (!name) break;
    const size = parseInt(tar.subarray(offset + 124, offset + 136).toString('utf8').trim() || '0', 8);
    names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

/**
 * Runs the dry-run checks and returns a summary. Throws with a readable
 * message on the first failure; the CLI wrapper turns that into exit 1.
 */
export function verifyLoomaNode(nodeDir = join(root, 'node')) {
  const version = nodeVersion();
  for (const relative of PACKAGE_FILES) {
    if (!existsSync(join(nodeDir, relative))) {
      throw new Error(`package file missing: node/${relative}`);
    }
  }
  const first = buildTarball(nodeDir, version);
  const second = buildTarball(nodeDir, version);
  if (!first.equals(second)) throw new Error('looma-node tarball is not deterministic');
  const names = tarEntries(gunzipSync(first));
  const expected = [...PACKAGE_FILES].sort().map((f) => `looma-node-${version}/${f}`);
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`tarball entries differ from PACKAGE_FILES: ${names.join(', ')}`);
  }
  if (names.some((n) => n.endsWith('/looma-node.json'))) {
    throw new Error('live looma-node.json must never ship in the tarball');
  }
  const sha = createHash('sha256').update(first).digest('hex');

  const modules = PACKAGE_FILES.filter((f) => f.endsWith('.mjs'));
  for (const relative of modules) {
    execFileSync(process.execPath, ['--check', join(nodeDir, relative)], { stdio: 'pipe' });
  }

  const hooks = PACKAGE_FILES.filter((f) => f.endsWith('.sh') || f.endsWith('.openrc'));
  let shellChecked = 0;
  for (const relative of hooks) {
    try {
      execFileSync('sh', ['-n', join(nodeDir, relative)], { stdio: 'pipe' });
      shellChecked += 1;
    } catch (error) {
      // No POSIX shell on this machine (plain Windows CI): the syntax check
      // already runs in tests/looma-node-package.test.ts wherever sh exists,
      // so a missing shell is reported, not treated as a packaging failure.
      if (error && error.code === 'ENOENT') break;
      throw new Error(`shell syntax check failed: node/${relative}`);
    }
  }
  return { version, name: `looma-node-${version}.tar.gz`, bytes: first.length, sha, modules: modules.length, shellChecked, hooks: hooks.length };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const result = verifyLoomaNode();
    console.log(
      `looma-node ${result.version}: tarball dry run ok (${result.bytes} bytes, sha256 ${result.sha.slice(0, 12)}…, ` +
      `${result.modules} modules parse, shell hooks ${result.shellChecked}/${result.hooks} checked)`,
    );
  } catch (error) {
    console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
