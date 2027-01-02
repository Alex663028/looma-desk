import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import { readZipEntryNames } from '../scripts/zip-entries.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sandbox(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-release-gate-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function copyScripts(dir: string, names: string[]): void {
  const scripts = join(dir, 'scripts');
  mkdirSync(scripts, { recursive: true });
  for (const name of names) copyFileSync(join(root, 'scripts', name), join(scripts, name));
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(path: string, entries: Record<string, string | Buffer>): void {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...locals, centralDirectory, end]));
}

const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version as string;
const artifacts = [
  `Looma Desk-${version}-x64.exe`,
  `Looma Desk-${version}-x64.zip`,
  `Looma Desk-${version}-portable.exe`,
];

test('release scripts: source verification never requires dist or release output', () => {
  const builder = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
  assert.match(builder, /^publish: null$/m,
    'publish: null stops electron-builder auto-detecting GitHub and writing latest.yml');
  assert.match(builder, /^\s+differentialPackage: false$/m,
    'no electron-updater client, so NSIS must not write a stray .blockmap');

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const command of ['verify', 'verify:source']) {
    assert.doesNotMatch(pkg.scripts[command], /verify-(?:desktop-bundle|checksums|release)\.mjs/);
  }
  assert.match(pkg.scripts['verify:source'], /build:ui.*build:main.*verify:bundle/);
  assert.match(pkg.scripts['dist:release'], /clean:release.*nsis zip portable/);

  const release = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  const build = release.indexOf('run: pnpm run dist:release');
  const artifactGate = release.indexOf('verify-desktop-bundle.mjs --require-distributables');
  const checksums = release.indexOf('node scripts/checksum-release.mjs --require-all');
  assert.ok(build > 0 && artifactGate > build && checksums > artifactGate,
    'the workflow must build first, then verify artifacts, then generate checksums');
  const validate = release.indexOf('- name: Validate version and tag');
  assert.ok(validate > 0 && build > validate, 'tag/version validation must precede the build');
  assert.match(release, /RELEASE_TAG:.*github\.ref_name/);
  assert.match(release, /does not match package\.json version/);
  assert.match(release, /pnpm run verify(?!:)/, 'release keeps the same source gate as CI');
  assert.match(release, /LOOMA_RELEASE_TAG:.*github\.ref_name/);
  assert.doesNotMatch(release, /release\/Looma Desk-\*/, 'publication must not upload stale versions');

  // Provenance: the packaged commit/tree and zip-vs-unpacked bytes are verified
  // in the workflow right after building, before checksums or a signing step can
  // introduce untracked state.
  const provenance = release.indexOf('node scripts/verify-release.mjs --provenance');
  assert.ok(provenance > build, 'provenance check must run after the build');
  assert.ok(provenance < release.indexOf('Generate checksums'),
    'provenance must run before checksums, while the checkout is still clean');
  assert.match(release, /LOOMA_RELEASE_SHA: \$\{\{ github\.sha \}\}/);
  // Checksum signatures: a present .sig must verify against the pinned key; an
  // absent one must clear any stale asset left by an earlier run of the tag.
  assert.match(release, /sign-checksums\.mjs --verify --pinned/);
  assert.match(release, /gh release delete-asset/);
  assert.match(release, /name: Publish checksum signature/);
  assert.match(release, /files: release\/SHA256SUMS\.txt\.sig/);
});

test('release scripts: preflight accepts a clean tagged checkout and rejects drift', () => {
  const { dir, cleanup } = sandbox();
  const run = (command: string, args: string[], env = process.env) => spawnSync(command, args, {
    cwd: dir, encoding: 'utf8', env,
  });
  try {
    copyScripts(dir, ['verify-release.mjs']);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    for (const args of [
      ['init', '--quiet'],
      ['config', 'user.email', 'release-test@example.invalid'],
      ['config', 'user.name', 'Release test'],
      ['add', '.'],
      ['commit', '--quiet', '-m', 'fixture'],
    ]) {
      const result = run('git', args);
      assert.equal(result.status, 0, result.stderr);
    }
    const script = join(dir, 'scripts', 'verify-release.mjs');
    let result = run(process.execPath, [script, '--source-only'], { ...process.env, LOOMA_RELEASE_TAG: '', LOOMA_RELEASE_SHA: '' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /release checkout is clean/);

    result = run(process.execPath, [script, '--source-only'], { ...process.env, LOOMA_RELEASE_TAG: 'v99.0.0' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not match package.json version/);

    const head = run('git', ['rev-parse', 'HEAD']).stdout.trim();
    result = run(process.execPath, [script, '--source-only'], { ...process.env, LOOMA_RELEASE_TAG: `v${version}`, LOOMA_RELEASE_SHA: head });
    assert.equal(result.status, 0, result.stdout + result.stderr);

    writeFileSync(join(dir, 'uncommitted.txt'), 'drift');
    result = run(process.execPath, [script, '--source-only'], { ...process.env, LOOMA_RELEASE_TAG: `v${version}` });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /release checkout is dirty/);
  } finally {
    cleanup();
  }
});

test('release scripts: distributable absence is optional locally and required in a release', () => {
  const { dir, cleanup } = sandbox();
  try {
    copyScripts(dir, ['verify-desktop-bundle.mjs', 'zip-entries.mjs', 'verify-fuses.mjs']);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    const script = join(dir, 'scripts', 'verify-desktop-bundle.mjs');
    let result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(result.status, 1, 'the compiled main and renderer are still mandatory once verification starts');
    assert.match(result.stdout, /FAIL  main bundle exists/);

    result = spawnSync(process.execPath, [script, '--require-distributables'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    for (const label of ['packaged executable exists', 'zip distributable', 'portable distributable', 'nsis installer']) {
      assert.match(result.stdout, new RegExp(`FAIL  ${label}`));
    }
  } finally {
    cleanup();
  }
});

test('release scripts: checksum writer and verifier agree, reject stale versions and unsafe paths', () => {
  const { dir, cleanup } = sandbox();
  try {
    copyScripts(dir, ['checksum-release.mjs', 'verify-checksums.mjs']);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    const release = join(dir, 'release');
    mkdirSync(release);
    for (const name of [...artifacts, 'Looma Desk-0.0.1-x64.zip']) {
      writeFileSync(join(release, name), `bytes for ${name}`);
    }
    const write = join(dir, 'scripts', 'checksum-release.mjs');
    const verify = join(dir, 'scripts', 'verify-checksums.mjs');
    const env = { ...process.env, LOOMA_RELEASE_TAG: '' };
    let result = spawnSync(process.execPath, [write, '--require-all'], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    const sumsPath = join(release, 'SHA256SUMS.txt');
    const sums = readFileSync(sumsPath, 'utf8');
    assert.equal(sums.includes('\r'), false);
    assert.match(sums, new RegExp(`^([0-9a-f]{64})  ${artifacts[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
    assert.equal(sums.includes('0.0.1'), false, 'stale versions are not silently published');
    assert.equal(sums.trimEnd().split('\n').length, artifacts.length);

    result = spawnSync(process.execPath, [verify, '--require-distributables'], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stdout + result.stderr);

    writeFileSync(sumsPath, sums.replace('\n', '\r\n'));
    result = spawnSync(process.execPath, [verify, '--require-distributables'], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /FAIL  LF line endings/);

    const hash = createHash('sha256').update(readFileSync(join(release, artifacts[0]!))).digest('hex');
    writeFileSync(sumsPath, `${hash}  ../outside.exe\n${hash}  ${artifacts[0]}\n${hash}  ${artifacts[0]}\n`);
    result = spawnSync(process.execPath, [verify, '--require-distributables'], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /safe file name/);
    assert.match(result.stdout, /duplicate entry/);

    env.LOOMA_RELEASE_TAG = 'v99.0.0';
    result = spawnSync(process.execPath, [write, '--require-all'], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FAIL  tag "v99\.0\.0" does not match package\.json version/);
    assert.doesNotMatch(result.stderr, /ReferenceError/);
  } finally {
    cleanup();
  }
});

test('release scripts: corrupt asar and contaminated zip cannot pass the bundle gate', () => {
  const { dir, cleanup } = sandbox();
  try {
    copyScripts(dir, ['verify-desktop-bundle.mjs', 'zip-entries.mjs', 'verify-fuses.mjs']);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    const main = join(dir, 'dist', 'electron');
    const renderer = join(dir, 'dist', 'renderer');
    const unpacked = join(dir, 'release', 'win-unpacked');
    mkdirSync(main, { recursive: true });
    mkdirSync(renderer, { recursive: true });
    mkdirSync(join(unpacked, 'resources', 'renderer'), { recursive: true });
    writeFileSync(join(main, 'main.cjs'), 'require("electron");require("electron");');
    writeFileSync(join(renderer, 'index.html'), '<script src="/assets/main.js"></script>');
    writeFileSync(join(renderer, 'main.js'), 'x'.repeat(60_000));
    writeFileSync(join(unpacked, 'Looma Desk.exe'), 'exe');
    writeFileSync(join(unpacked, 'resources', 'app.asar'), 'not an asar archive');
    writeFileSync(join(unpacked, 'resources', 'renderer', 'index.html'), 'renderer');
    for (const name of artifacts) {
      writeFileSync(join(dir, 'release', name), name === artifacts[1] ? '' : 'x'.repeat(51 * 1024 * 1024));
    }
    makeZip(join(dir, 'release', artifacts[1]!), {
      'resources/renderer/index.html': 'renderer',
      'data/Default/Preferences': 'private browser state',
    });
    writeFileSync(join(dir, 'release', artifacts[0]!), 'x'.repeat(51 * 1024 * 1024));
    writeFileSync(join(dir, 'release', 'latest.yml'), 'version: 0.0.0\n');
    writeFileSync(join(dir, 'release', `${artifacts[0]}.blockmap`), 'stale');

    const result = spawnSync(process.execPath, [
      join(dir, 'scripts', 'verify-desktop-bundle.mjs'), '--require-distributables',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /FAIL  asar archive is readable/);
    assert.match(result.stdout, /FAIL  zip contains the packaged app/);
    assert.match(result.stdout, /FAIL  zip carries no runtime state/);
    assert.match(result.stdout, /FAIL  release carries no unused updater metadata/);
  } finally {
    cleanup();
  }
});

test('release scripts: clean:release removes stale updater metadata', () => {
  const { dir, cleanup } = sandbox();
  try {
    copyScripts(dir, ['clean-release.mjs']);
    const release = join(dir, 'release');
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, 'latest.yml'), 'version: 0.5.4\n');
    writeFileSync(join(release, 'Looma Desk-0.5.4-x64.exe.blockmap'), 'stale');
    writeFileSync(join(release, 'Looma Desk-0.5.4-x64.exe'), 'kept');
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'clean-release.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /removed release\/latest\.yml/);
    assert.deepEqual(readdirSync(release), ['Looma Desk-0.5.4-x64.exe']);
  } finally {
    cleanup();
  }
});

test('release scripts: zip reader accepts UTF-8 names and rejects truncated archives', () => {
  const { dir, cleanup } = sandbox();
  try {
    const path = join(dir, 'sample.zip');
    makeZip(path, { 'resources/renderer/诊断.js': 'ok', 'LICENSE': 'notice' });
    assert.deepEqual(readZipEntryNames(path), ['resources/renderer/诊断.js', 'LICENSE']);
    const bytes = readFileSync(path);
    writeFileSync(path, bytes.subarray(0, bytes.length - 5));
    assert.throws(() => readZipEntryNames(path));
  } finally {
    cleanup();
  }
});

test('release scripts: clean-release removes every runtime leftover and preserves artifacts', () => {
  const { dir, cleanup } = sandbox();
  try {
    copyScripts(dir, ['clean-release.mjs']);
    const unpacked = join(dir, 'release', 'win-unpacked');
    mkdirSync(join(unpacked, 'data', 'Default'), { recursive: true });
    for (const name of ['startup.log', 'renderer-sandbox-unavailable', 'startup-in-progress']) {
      writeFileSync(join(unpacked, name), 'leftover');
    }
    writeFileSync(join(unpacked, 'Looma Desk.exe'), 'keep');
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'clean-release.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(unpacked), ['Looma Desk.exe']);
  } finally {
    cleanup();
  }
});

test('release scripts: --provenance passes on matching HEAD/build-info/zip and fails on drift', () => {
  const { dir, cleanup } = sandbox();
  const run = (command: string, args: string[], env = process.env) => spawnSync(command, args, {
    cwd: dir, encoding: 'utf8', env,
  });
  try {
    copyScripts(dir, ['verify-release.mjs', 'zip-entries.mjs']);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'looma-desk', version }));
    // dist/ and release/ are build output: put them in .gitignore so the checkout
    // stays clean as it is in the real repository.
    writeFileSync(join(dir, '.gitignore'), 'dist/\nrelease/\n');
    for (const args of [
      ['init', '--quiet'],
      ['config', 'user.email', 'release-test@example.invalid'],
      ['config', 'user.name', 'Release test'],
      ['add', '.'],
      ['commit', '--quiet', '-m', 'fixture'],
    ]) {
      const init = run('git', args);
      assert.equal(init.status, 0, init.stderr);
    }
    const head = run('git', ['rev-parse', 'HEAD']).stdout.trim();
    const tree = run('git', ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    if (!head || !tree) return; // git unavailable in a stripped environment
    const info = { schema: 1, product: 'looma-desk', version, commit: head, tree, dirty: false };
    const unpacked = join(dir, 'release', 'win-unpacked', 'resources');
    mkdirSync(unpacked, { recursive: true });
    writeFileSync(join(unpacked, 'build-info.json'), JSON.stringify(info));
    writeFileSync(join(unpacked, 'app.asar'), 'asar-bytes');
    const zipEntries = {
      'resources/build-info.json': JSON.stringify(info),
      'resources/app.asar': 'asar-bytes',
    };
    makeZip(join(dir, 'release', `Looma Desk-${version}-x64.zip`), zipEntries);
    writeFileSync(join(dir, 'release', `Looma Desk-${version}-x64.exe`), 'nsis');
    writeFileSync(join(dir, 'release', `Looma Desk-${version}-portable.exe`), 'portable');
    const script = join(dir, 'scripts', 'verify-release.mjs');
    const env = { ...process.env, LOOMA_RELEASE_TAG: `v${version}`, LOOMA_RELEASE_SHA: head };

    let result = run(process.execPath, [script, '--provenance'], env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /release provenance verified/);

    // A packed build-info naming another commit must fail.
    const wrong = { ...info, commit: '0'.repeat(40) };
    writeFileSync(join(unpacked, 'build-info.json'), JSON.stringify(wrong));
    makeZip(join(dir, 'release', `Looma Desk-${version}-x64.zip`), {
      ...zipEntries,
      'resources/build-info.json': JSON.stringify(wrong),
    });
    result = run(process.execPath, [script, '--provenance'], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /artifact was built from/);

    // A zip whose asar bytes differ from the unpacked tree must fail.
    writeFileSync(join(unpacked, 'build-info.json'), JSON.stringify(info));
    makeZip(join(dir, 'release', `Looma Desk-${version}-x64.zip`), {
      ...zipEntries,
      'resources/app.asar': 'tampered',
    });
    result = run(process.execPath, [script, '--provenance'], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /app\.asar bytes differ/);
  } finally {
    cleanup();
  }
});
