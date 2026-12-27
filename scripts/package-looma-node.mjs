#!/usr/bin/env node
// Packages node/ into a distributable looma-node-<version>.tar.gz plus
// SHA256SUMS. Zero dependencies on purpose, matching the daemon itself:
// the tarball is a hand-written ustar archive gzipped with node:zlib, so
// packaging needs no tar binary and no npm packages, and the target
// machine only needs Node >= 18 (the daemon uses global fetch).
//
// Output is deterministic (sorted entries, zero mtime/uid/gid), so the
// same source always produces the same SHA-256.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Files shipped in the tarball, relative to node/. Explicit list: a stray
 *  local config or data dir must never end up in a release. */
export const PACKAGE_FILES = [
  'looma-node.mjs',
  'lib/audit.mjs',
  'lib/config.mjs',
  'lib/cron.mjs',
  'lib/server.mjs',
  'lib/tools.mjs',
  'README.md',
  'config.example.json',
  'install.sh',
  'deploy/looma-node.service',
  'deploy/looma-node.openrc',
  'deploy/50-looma-node.sh',
];

const EXECUTABLE = new Set(['looma-node.mjs', 'install.sh', 'deploy/looma-node.openrc', 'deploy/50-looma-node.sh']);

export function nodeVersion() {
  const server = readFileSync(join(root, 'node', 'lib', 'server.mjs'), 'utf8');
  const match = server.match(/NODE_VERSION = '([^']+)'/);
  if (!match) throw new Error('NODE_VERSION not found in node/lib/server.mjs');
  return match[1];
}

function ustarHeader(name, size, mode) {
  const header = Buffer.alloc(512, 0);
  const put = (text, offset, length) => header.write(text, offset, length, 'utf8');
  put(name, 0, 100);
  put(mode.toString(8).padStart(7, '0') + '\0', 100, 8);
  put('0000000\0', 108, 8); // uid
  put('0000000\0', 116, 8); // gid
  put(size.toString(8).padStart(11, '0') + ' ', 124, 12);
  put('00000000000 ', 136, 12); // mtime 0: deterministic
  header.fill(0x20, 148, 156); // checksum field counts as spaces
  put('0', 156, 1); // regular file
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return header;
}

/** Builds the gzipped tarball bytes for the given node/ directory. */
export function buildTarball(nodeDir, version) {
  const prefix = `looma-node-${version}/`;
  const chunks = [];
  for (const relative of [...PACKAGE_FILES].sort()) {
    const path = join(nodeDir, relative);
    if (!existsSync(path)) throw new Error(`package file missing: node/${relative}`);
    const data = readFileSync(path);
    const mode = EXECUTABLE.has(relative) ? 0o755 : 0o644;
    chunks.push(ustarHeader(prefix + relative, data.length, mode));
    chunks.push(data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // end-of-archive blocks
  return gzipSync(Buffer.concat(chunks), { level: 9, mtime: 0 });
}

export function packageLoomaNode(outDir) {
  const version = nodeVersion();
  const tarball = buildTarball(join(root, 'node'), version);
  mkdirSync(outDir, { recursive: true });
  const name = `looma-node-${version}.tar.gz`;
  writeFileSync(join(outDir, name), tarball);
  const sha = createHash('sha256').update(tarball).digest('hex');
  writeFileSync(join(outDir, 'SHA256SUMS'), `${sha}  ${name}\n`);
  return { name, sha, bytes: tarball.length, version };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const outArg = process.argv.find((arg) => arg.startsWith('--out='));
  const outDir = outArg ? resolve(outArg.slice('--out='.length)) : join(root, 'release');
  try {
    const result = packageLoomaNode(outDir);
    console.log(`${result.name}  ${result.bytes} bytes`);
    console.log(`sha256  ${result.sha}`);
    console.log(`written to ${outDir} (with SHA256SUMS)`);
  } catch (error) {
    console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
