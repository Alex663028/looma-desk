#!/usr/bin/env node
// Release-only preflight. Source verification must not require build output, and a
// release must not be allowed to skip the artifact gate. This script keeps those
// two policies explicit and binds the published version to the pushed tag.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceOnly = process.argv.includes('--source-only');
const artifactsOnly = process.argv.includes('--artifacts-only');
if (sourceOnly && artifactsOnly) {
  console.error('--source-only and --artifacts-only are mutually exclusive');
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

if (!artifactsOnly) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    fail(`package.json has an invalid release version: ${JSON.stringify(version)}`);
  }
  if (tag && tag !== `v${version}`) {
    fail(`tag ${JSON.stringify(tag)} does not match package.json version ${JSON.stringify(version)} (expected v${version})`);
  }
  pass(`release version ${version}${tag ? ` matches tag ${tag}` : ' (no tag supplied)'}`);

  const git = (args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (result.error) fail(`cannot run git: ${result.error.message}`);
    if (result.status !== 0) fail(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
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
