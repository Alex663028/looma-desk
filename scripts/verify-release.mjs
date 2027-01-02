#!/usr/bin/env node
// Release-only preflight. Source verification must not require build output, and a
// release must not be allowed to skip the artifact gate. This script keeps those
// two policies explicit and binds the published version to the pushed tag.
//
// Modes:
//   (default)         source checks + artifact provenance + bundle/checksum gates
//   --source-only     version/tag/clean-tree only (no build output needed)
//   --provenance      source checks + build-info/zip/asar match HEAD, before
//                     checksums and signing exist (used by release.yml right
//                     after dist:release)
//   --artifacts-only  skip git checks, verify the already-built artifacts
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceOnly = process.argv.includes('--source-only');
const artifactsOnly = process.argv.includes('--artifacts-only');
const provenanceOnly = process.argv.includes('--provenance');
if ([sourceOnly, artifactsOnly, provenanceOnly].filter(Boolean).length > 1) {
  console.error('--source-only, --artifacts-only and --provenance are mutually exclusive');
  process.exit(1);
}

const fail = (message) => {
  console.error(`FAIL  ${message}`);
  process.exit(1);
};
const pass = (message) => console.log(`PASS  ${message}`);
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = process.env['LOOMA_RELEASE_TAG'] ?? '';
const git = (args) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.error) fail(`cannot run git: ${result.error.message}`);
  if (result.status !== 0) fail(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
};

if (!artifactsOnly) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    fail(`package.json has an invalid release version: ${JSON.stringify(version)}`);
  }
  if (tag && tag !== `v${version}`) {
    fail(`tag ${JSON.stringify(tag)} does not match package.json version ${JSON.stringify(version)} (expected v${version})`);
  }
  pass(`release version ${version}${tag ? ` matches tag ${tag}` : ' (no tag supplied)'}`);

  const dirty = git(['status', '--porcelain']);
  if (dirty) fail(`release checkout is dirty; commit the intended tree first:\n${dirty}`);
  const head = git(['rev-parse', 'HEAD']);
  const expectedSha = process.env['LOOMA_RELEASE_SHA'];
  if (expectedSha && expectedSha !== head) fail(`checkout ${head} is not the release commit ${expectedSha}`);
  pass(`release checkout is clean at ${head.slice(0, 12)}`);
}

if (sourceOnly) process.exit(0);

for (const name of [
  `Looma Desk-${version}-x64.exe`,
  `Looma Desk-${version}-x64.zip`,
  `Looma Desk-${version}-portable.exe`,
]) {
  if (!existsSync(join(root, 'release', name))) fail(`required artifact is missing: release/${name}`);
}

// --- provenance: which source tree produced these bytes? -------------------
//
// The build writes dist/build-info.json. electron-builder puts it both inside
// app.asar and in resources/, and therefore in the zip. Comparing it with git HEAD
// is the machine-checked version of unpacking the archive and grepping for a
// string: the artifact is only acceptable when it names exactly this commit and a
// clean tree.
const zipPath = join(root, 'release', `Looma Desk-${version}-x64.zip`);
const unpackedInfo = join(root, 'release', 'win-unpacked', 'resources', 'build-info.json');
if (!existsSync(unpackedInfo)) fail('packaged build-info.json is missing; rebuild with pnpm run dist:release');
let info;
try {
  info = JSON.parse(readFileSync(unpackedInfo, 'utf8'));
} catch (error) {
  fail(`packaged build-info.json is unreadable: ${error instanceof Error ? error.message : String(error)}`);
}
if (info.schema !== 1) fail(`build-info schema ${JSON.stringify(info.schema)} is not supported`);
if (info.product !== pkg.name) fail(`build-info product ${JSON.stringify(info.product)} does not match ${pkg.name}`);
if (info.version !== version) fail(`build-info version ${JSON.stringify(info.version)} does not match package.json ${version}`);
if (info.dirty !== false) fail('packaged build came from a dirty tree; commit first and rebuild');
pass(`build-info records ${String(info.commit).slice(0, 12)} (schema 1, clean tree)`);

if (!artifactsOnly) {
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  if (info.commit !== head) fail(`artifact was built from ${info.commit}, but HEAD is ${head}`);
  if (info.tree !== tree) fail(`artifact tree ${info.tree} does not match HEAD tree ${tree}`);
  pass('artifact commit and tree match HEAD');
}

const { readZipEntries, readZipEntryBytes } = await import('./zip-entries.mjs');
const zipEntries = readZipEntries(zipPath);
const zipInfoEntry = zipEntries.find((entry) => entry.name.replace(/\\/g, '/') === 'resources/build-info.json');
if (!zipInfoEntry) fail('zip does not carry resources/build-info.json');
const zipInfoBytes = readZipEntryBytes(zipPath, zipInfoEntry.name, { maxBytes: 1024 * 1024 });
if (!zipInfoBytes.equals(readFileSync(unpackedInfo))) {
  fail('zip build-info.json differs from the packaged tree; the zip was not produced by this build');
}
pass('zip carries the same build-info.json as the packaged tree');

const asarEntry = zipEntries.find((entry) => entry.name.replace(/\\/g, '/') === 'resources/app.asar');
if (!asarEntry) fail('zip does not carry resources/app.asar');
const zipAsar = readZipEntryBytes(zipPath, asarEntry.name, { maxBytes: 64 * 1024 * 1024 });
const unpackedAsar = readFileSync(join(root, 'release', 'win-unpacked', 'resources', 'app.asar'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
if (hash(zipAsar) !== hash(unpackedAsar)) {
  fail('zip app.asar bytes differ from the packaged tree');
}
pass('zip app.asar matches the packaged tree byte-for-byte');

if (provenanceOnly) {
  // Provenance is checked before checksums exist and before a signing step can
  // leave untracked directories: it proves the packaged bytes name this commit
  // and that the zip matches the unpacked tree byte for byte.
  pass('release provenance verified (build-info, zip and app.asar match HEAD)');
  process.exit(0);
}

// These checks must run after packaging, not as part of source verification.
const checks = [
  [process.execPath, [join(root, 'scripts', 'verify-desktop-bundle.mjs'), '--require-distributables']],
  [process.execPath, [join(root, 'scripts', 'verify-checksums.mjs')],
    { ...process.env, LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES: '1' }],
];
for (const [command, args, env] of checks) {
  const result = spawnSync(command, args, { cwd: root, env: env ?? process.env, stdio: 'inherit' });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) fail(`release gate failed: ${args.map((arg) => arg.split(/[\\/]/).pop()).join(' ')}`);
}
pass('release artifact gate passed (bundle, asar, zip layout and SHA-256 manifest)');
