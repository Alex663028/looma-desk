#!/usr/bin/env node
// Generates release/SHA256SUMS.txt from the distributables that are actually on
// disk. Both the checksum and the manifest are produced by Node, not by a shell:
// a shell recipe is exactly how BOM/CRLF bytes and Windows glob quirks creep in.
//
// If --check is passed, only verifies the existing manifest. A release must run
// --check after every post-build step (including signing); otherwise the published
// hashes no longer describe the bytes being uploaded.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = join(root, 'release');
const sumsPath = join(releaseDir, 'SHA256SUMS.txt');
const checkOnly = process.argv.includes('--check');
const required = process.argv.includes('--require-all');
const fail = (message) => {
  console.error(`FAIL  ${message}`);
  process.exit(1);
};
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = pkg.version;
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  fail(`package.json has an invalid release version: ${JSON.stringify(version)}`);
}
const tag = process.env['LOOMA_RELEASE_TAG'];
if (tag && tag !== `v${version}`) fail(`tag ${JSON.stringify(tag)} does not match package.json version ${JSON.stringify(version)}`);
const targetNames = [
  `Looma Desk-${version}-x64.exe`,
  `Looma Desk-${version}-x64.zip`,
  `Looma Desk-${version}-portable.exe`,
];
if (!existsSync(releaseDir)) fail('release/ does not exist — run `pnpm run dist:release` first');

const names = targetNames.filter((name) => existsSync(join(releaseDir, name)));

for (const name of targetNames) {
  if (required && !names.includes(name)) fail(`required distributable is missing: ${name}`);
}

if (checkOnly) {
  if (!existsSync(sumsPath)) fail('SHA256SUMS.txt is missing — run `pnpm run checksums`');
  const bytes = readFileSync(sumsPath);
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    fail('SHA256SUMS.txt starts with a UTF-8 BOM; sha256sum cannot read its first line');
  }
  const text = bytes.toString('utf8');
  if (text.includes('\r')) fail('SHA256SUMS.txt contains CR bytes; write LF line endings');
  if (!text.endsWith('\n')) fail('SHA256SUMS.txt must end with a newline');

  const entries = text.trimEnd().split('\n').map((line) => {
    const match = line.match(/^([0-9a-fA-F]{64})  (.+)$/);
    if (!match) fail(`unparseable checksum line: ${JSON.stringify(line.slice(0, 60))}`);
    return { hash: match[1].toLowerCase(), name: match[2] };
  });
  if (entries.length === 0) fail('SHA256SUMS.txt is empty');
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) {
    fail('SHA256SUMS.txt contains duplicate file names');
  }

  for (const name of targetNames) {
    const entry = entries.find((candidate) => candidate.name === name);
    if (!entry) fail(`SHA256SUMS.txt does not list ${name}`);
    if (!names.includes(name)) fail(`manifest lists ${name}, but the file is absent`);
    const actual = createHash('sha256').update(readFileSync(join(releaseDir, name))).digest('hex');
    if (actual !== entry.hash) fail(`SHA-256 mismatch for ${name}`);
  }
  if (entries.length !== targetNames.length) {
    fail(`SHA256SUMS.txt lists ${entries.length} files, expected exactly the ${targetNames.length} distributables`);
  }
  console.log(`PASS  SHA256SUMS.txt is LF/no-BOM and all ${entries.length} hashes match`);
} else {
  if (names.length === 0) fail('no distributable artifacts found — run `pnpm run dist:release` first');
  const lines = names.map((name) => {
    const hash = createHash('sha256').update(readFileSync(join(releaseDir, name))).digest('hex');
    return `${hash}  ${name}`;
  });
  writeFileSync(sumsPath, `${lines.join('\n')}\n`, { encoding: 'utf8' });
  console.log(`Wrote release/SHA256SUMS.txt for ${names.length} artifact(s):`);
  for (const name of names) console.log(`  ${name}`);
}
