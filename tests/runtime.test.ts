import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  platformFor, normalizeRelease, archiveName, extractedDirName, distUrl, shasumsUrl,
  parseShasums, digestMatches, runtimePaths, pickLatestLts, compareRelease, parseIndex,
  describeRuntime,
} from '../src/core/agents/runtime.ts';
import { RuntimeManager, sha256 } from '../src/core/agents/runtime-manager.ts';
import {
  extractRuntimeArchive, validateRuntimeEntries, type ArchiveRunner,
} from '../src/core/agents/runtime-extract.ts';

const join = (...parts: string[]): string => parts.join('/');

// --- platform ---------------------------------------------------------------

test('runtime: platform and architecture map to dist names', () => {
  assert.deepEqual(platformFor('win32', 'x64'), { platform: 'win', arch: 'x64', ext: 'zip' });
  assert.deepEqual(platformFor('linux', 'arm64'), { platform: 'linux', arch: 'arm64', ext: 'tar.gz' });
  assert.deepEqual(platformFor('darwin', 'arm64'), { platform: 'darwin', arch: 'arm64', ext: 'tar.gz' });
  assert.equal(platformFor('win32', 'ia32')?.arch, 'x86');
  assert.equal(platformFor('freebsd', 'x64'), null, 'an unknown platform is refused, not guessed');
  assert.equal(platformFor('win32', 'mips'), null);
});

test('runtime: release versions are normalized to the dist format', () => {
  assert.equal(normalizeRelease('22.14.0'), 'v22.14.0');
  assert.equal(normalizeRelease('v22.14.0'), 'v22.14.0');
  assert.equal(normalizeRelease(' 20.1.2 '), 'v20.1.2');
  assert.equal(normalizeRelease('22.14'), null);
  assert.equal(normalizeRelease('latest'), null);
  assert.equal(normalizeRelease(''), null);
});

test('runtime: archive and directory names match the dist server layout', () => {
  const spec = platformFor('win32', 'x64')!;
  assert.equal(archiveName('v22.14.0', spec), 'node-v22.14.0-win-x64.zip');
  assert.equal(extractedDirName('v22.14.0', spec), 'node-v22.14.0-win-x64');
});

test('runtime: urls point at nodejs.org over https', () => {
  const file = 'node-v22.14.0-win-x64.zip';
  assert.equal(distUrl('v22.14.0', file), `https://nodejs.org/dist/v22.14.0/${file}`);
  assert.equal(shasumsUrl('v22.14.0'), 'https://nodejs.org/dist/v22.14.0/SHASUMS256.txt');
});

// --- checksums --------------------------------------------------------------

const HASH = 'a'.repeat(64);

test('runtime: a checksum is found for the right file', () => {
  const text = [
    `${HASH}  node-v22.14.0-win-x64.zip`,
    `${'b'.repeat(64)}  node-v22.14.0-win-x86.zip`,
  ].join('\n');
  assert.equal(parseShasums(text, 'node-v22.14.0-win-x64.zip'), HASH);
  assert.equal(parseShasums(text, 'node-v22.14.0-linux-x64.tar.gz'), null, 'a missing entry is a hard failure');
});

test('runtime: checksum parsing tolerates the binary marker and CRLF', () => {
  const text = `${HASH} *node-v20.0.0-linux-x64.tar.gz\r\n`;
  assert.equal(parseShasums(text, 'node-v20.0.0-linux-x64.tar.gz'), HASH);
});

test('runtime: digests compare in constant time and case-insensitively', () => {
  assert.equal(digestMatches(HASH, HASH), true);
  assert.equal(digestMatches(HASH.toUpperCase(), HASH), true);
  assert.equal(digestMatches(HASH, 'b'.repeat(64)), false);
  assert.equal(digestMatches(HASH, HASH.slice(1)), false, 'a short digest must not pass');
  assert.equal(digestMatches(HASH, ''), false);
});

test('runtime: sha256 hashes real bytes', async () => {
  const digest = sha256(Buffer.from('abc'));
  assert.equal(digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

// --- paths ------------------------------------------------------------------

test('runtime: paths differ between windows and posix', () => {
  const win = platformFor('win32', 'x64')!;
  const winPaths = runtimePaths('C:/data/runtime', 'v22.14.0', win, join);
  assert.equal(winPaths.node, 'C:/data/runtime/node-v22.14.0-win-x64/node.exe');
  assert.equal(winPaths.npm, 'C:/data/runtime/node-v22.14.0-win-x64/npm.cmd');

  const posix = platformFor('linux', 'x64')!;
  const posixPaths = runtimePaths('/data/runtime', 'v22.14.0', posix, join);
  assert.equal(posixPaths.node, '/data/runtime/node-v22.14.0-linux-x64/bin/node');
  assert.equal(posixPaths.binDir, '/data/runtime/node-v22.14.0-linux-x64/bin');
});

// --- release index ----------------------------------------------------------

test('runtime: the newest LTS is chosen, not the newest release', () => {
  const entries = parseIndex([
    { version: 'v23.5.0', lts: false, date: '2025-01-01' },
    { version: 'v22.14.0', lts: 'Jod', date: '2025-02-01' },
    { version: 'v20.18.0', lts: 'Iron', date: '2024-10-01' },
  ]);
  assert.equal(pickLatestLts(entries), 'v22.14.0');
});

test('runtime: LTS versions sort numerically, not lexically', () => {
  const entries = parseIndex([
    { version: 'v22.9.0', lts: 'Jod' },
    { version: 'v22.10.0', lts: 'Jod' },
  ]);
  assert.equal(pickLatestLts(entries), 'v22.10.0', '22.10 must beat 22.9');
});

test('runtime: junk entries are skipped rather than crashing', () => {
  const entries = parseIndex([
    null,
    'text',
    { version: 'garbage' },
    { version: 'v21.0.0', lts: false },
  ]);
  assert.equal(entries.length, 1);
  assert.equal(parseIndex('not-an-array').length, 0);
  assert.equal(parseIndex(null).length, 0);
});

test('runtime: comparison handles major, minor and patch', () => {
  assert.ok(compareRelease('v23.0.0', 'v22.99.99') > 0);
  assert.ok(compareRelease('v22.1.0', 'v22.0.99') > 0);
  assert.equal(compareRelease('v22.0.0', 'v22.0.0'), 0);
});

test('runtime: the runtime status reads as a sentence', () => {
  assert.match(describeRuntime({ kind: 'downloaded', version: 'v22.14.0', path: 'x', detail: '' }), /已下载/);
  assert.match(describeRuntime({ kind: 'system', version: 'v20.0.0', path: 'x', detail: '' }), /系统/);
  assert.match(describeRuntime({ kind: 'none', version: null, path: null, detail: '' }), /没有可用/);
});

// --- manager: install flow --------------------------------------------------

const ARCHIVE = Buffer.from('pretend-this-is-the-node-archive');
const ARCHIVE_SHA = sha256(ARCHIVE);
const FILE = 'node-v22.14.0-win-x64.zip';

function responses(overrides: Record<string, { ok?: boolean; status?: number; body?: Uint8Array; text?: string }> = {}) {
  return async (url: string) => {
    const key = Object.keys(overrides).find((k) => url.includes(k));
    const value = key ? overrides[key] : undefined;
    if (url.endsWith('index.json')) {
      return { ok: true, status: 200, body: Buffer.from(''), text: JSON.stringify([{ version: 'v22.14.0', lts: 'Jod' }]) };
    }
    if (url.endsWith('SHASUMS256.txt')) {
      return {
        ok: true, status: 200, body: Buffer.from(''),
        text: value?.text ?? `${ARCHIVE_SHA}  ${FILE}`,
      };
    }
    return {
      ok: value?.ok ?? true,
      status: value?.status ?? 200,
      body: value?.body ?? ARCHIVE,
    };
  };
}

function tempRoot(): { root: string; cleanup: () => void } {
  const root = join(process.env['TEMP'] ?? '/tmp', `looma-rt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  return { root, cleanup: () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

function manager(
  overrides: Parameters<typeof responses>[0] = {},
  options: {
    extract?: () => Promise<void>;
    /** entry names the fake archive claims to contain; defaults to a valid runtime tree */
    entries?: () => string[] | Promise<string[]>;
    run?: () => Promise<{ code: number; stdout: string }>;
  } = {},
) {
  const { root, cleanup } = tempRoot();
  const m = new RuntimeManager({
    root,
    platform: 'win32',
    arch: 'x64',
    fetchBytes: responses(overrides),
    listEntries: options.entries ?? (() => ['node-v22.14.0-win-x64/', 'node-v22.14.0-win-x64/node.exe']),
    extract: options.extract ?? (async () => { /* the fake archive writes nothing */ }),
    run: options.run ?? (async () => ({ code: 0, stdout: 'v22.14.0' })),
  });
  return { manager: m, root, cleanup };
}

test('manager: a checksum mismatch aborts before extracting', async () => {
  let extracted = false;
  const { manager: m, cleanup } = manager(
    { [FILE]: { body: Buffer.from('tampered') } },
    { extract: async () => { extracted = true; } },
  );
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /校验和不匹配/);
  assert.equal(extracted, false, 'a bad archive must never be extracted');
  cleanup();
});

test('manager: a missing checksum entry aborts', async () => {
  const { manager: m, cleanup } = manager({ 'SHASUMS256.txt': { text: `${'c'.repeat(64)}  other-file.zip` } });
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /没有 .* 的记录/);
  cleanup();
});

test('manager: a network failure while fetching checksums is reported, not thrown', async () => {
  const { root, cleanup } = tempRoot();
  const m = new RuntimeManager({
    root, platform: 'win32', arch: 'x64',
    fetchBytes: async () => { throw new Error('network down'); },
    extract: async () => {},
  });
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /network down/);
  cleanup();
});

test('manager: a failed download is reported with its status', async () => {
  const { manager: m, cleanup } = manager({ [FILE]: { ok: false, status: 503 } });
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /503/);
  cleanup();
});

test('manager: a verified archive that extracts nothing is refused', async () => {
  // The digest matches but no runtime appears: do not claim success.
  const { manager: m, cleanup } = manager();
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /没有找到 node/);
  cleanup();
});

test('manager: an unsupported platform is refused before any network call', async () => {
  const { root, cleanup } = tempRoot();
  let fetched = false;
  const m = new RuntimeManager({
    root, platform: 'freebsd', arch: 'x64',
    fetchBytes: async () => { fetched = true; return { ok: true, status: 200, body: Buffer.from('') }; },
    extract: async () => {},
  });
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /不支持的平台/);
  assert.equal(fetched, false);
  cleanup();
});

test('manager: status reports none when nothing is installed', async () => {
  const { manager: m, cleanup } = manager();
  const status = await m.status();
  assert.equal(status.kind, 'none');
  cleanup();
});

test('manager: removing an absent runtime is refused, not silently ignored', () => {
  const { manager: m, cleanup } = manager();
  const result = m.remove('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /没有这个版本/);
  cleanup();
});

test('manager: the newest extracted runtime wins when several are present', () => {
  const { root, cleanup } = tempRoot();
  // Two runtimes downloaded over time; readdir order is not version order, so the
  // manager must compare versions rather than return whichever came first.
  for (const version of ['v22.9.0', 'v22.10.0']) {
    const dir = join(root, `node-${version}-win-x64`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'node.exe'), '');
  }
  const m = new RuntimeManager({ root, platform: 'win32', arch: 'x64' });
  assert.equal(m.installed()?.version, 'v22.10.0', '22.10 must beat 22.9, not sort lexically');
  assert.equal(m.versionFromDisk(), 'v22.10.0');
  cleanup();
});

test('manager: platform and arch narrow the runtime candidates', () => {
  const { root, cleanup } = tempRoot();
  const mk = (name: string): void => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, 'node.exe'), '');
  };
  mk('node-v22.14.0-win-x64');
  mk('node-v24.1.0-win-arm64');
  mk('node-v25.0.0-linux-x64');
  const m = new RuntimeManager({ root, platform: 'win32', arch: 'x64' });
  assert.equal(m.installed()?.version, 'v22.14.0');
  cleanup();
});

test('manager: an invalid version is refused', () => {
  const { manager: m, cleanup } = manager();
  const result = m.remove('nonsense');
  assert.equal(result.ok, false);
  assert.match(result.detail, /无效/);
  cleanup();
});

// --- archive entry validation ------------------------------------------------

const ROOT = 'node-v22.14.0-win-x64';

test('archive: entries may live only under the release directory', () => {
  assert.equal(validateRuntimeEntries([`${ROOT}/`, `${ROOT}/node.exe`], ROOT), null);
  assert.equal(validateRuntimeEntries([`${ROOT}/node_modules/npm/bin/npm-cli.js`], ROOT), null);

  // A sibling whose name merely starts with the expected root must not pass: a
  // prefix check without the separator would accept node-v22.14.0-win-x64-evil/.
  assert.match(validateRuntimeEntries([`${ROOT}-evil/`], ROOT) ?? '', /不在/);
  assert.match(validateRuntimeEntries(['../escape.txt'], ROOT) ?? '', /不安全|不在/);
  assert.match(validateRuntimeEntries([`${ROOT}/../escape`], ROOT) ?? '', /不安全/);
  assert.match(validateRuntimeEntries([`${ROOT}//double`], ROOT) ?? '', /不安全/);
  assert.match(validateRuntimeEntries(['/etc/passwd'], ROOT) ?? '', /绝对路径/);
  assert.match(validateRuntimeEntries(['C:/Windows/system32'], ROOT) ?? '', /绝对路径/);
  assert.match(validateRuntimeEntries([`${ROOT}\\node.exe`], ROOT) ?? '', /反斜杠/);
  assert.match(validateRuntimeEntries([], ROOT) ?? '', /空的/);
  assert.match(validateRuntimeEntries(['node-v99.0.0-win-x64/'], ROOT) ?? '', /不在/);
  assert.match(validateRuntimeEntries([`${ROOT}/dup`, `${ROOT}/dup`], ROOT) ?? '', /重复/);
  // The root itself is a release-metadata value, never something read from the archive.
  assert.match(validateRuntimeEntries([`${ROOT}/node.exe`], '../x') ?? '', /无效/);
});

test('archive: extraction validates before tar runs', async () => {
  const calls: string[][] = [];
  const run: ArchiveRunner = async (_command, args) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };

  // A hostile name aborts the whole extraction: tar must not have run at all.
  await assert.rejects(
    extractRuntimeArchive('node.zip', 'D:/runtime', ROOT, { entries: [`${ROOT}/../../evil.sh`], run }),
    /不安全的路径段/,
  );
  assert.equal(calls.length, 0, 'no extractor may start before validation passes');

  await extractRuntimeArchive('node.zip', 'D:/runtime', ROOT, { entries: [`${ROOT}/node.exe`], run });
  assert.deepEqual(calls[0], ['-xf', 'node.zip', '-C', 'D:/runtime']);
});

test('archive: a failed extractor is reported, not swallowed', async () => {
  const run: ArchiveRunner = async () => ({ code: 2, stdout: '', stderr: 'corrupt archive' });
  await assert.rejects(
    extractRuntimeArchive('node.zip', 'D:/runtime', ROOT, { entries: [`${ROOT}/node.exe`], run }),
    /corrupt archive/,
  );
});

/** A ZIP with a central directory only; readZipEntryNames never reads local records. */
function writeCentralOnlyZip(path: string, names: string[]): void {
  const records: Buffer[] = [];
  for (const name of names) {
    const nameBytes = Buffer.from(name, 'utf8');
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt16LE(nameBytes.length, 28);
    records.push(record, nameBytes);
  }
  const directory = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(0, 16);
  writeFileSync(path, Buffer.concat([directory, end]));
}

test('archive: the real ZIP reader feeds the same validation', async () => {
  const { root, cleanup } = tempRoot();
  mkdirSync(root, { recursive: true });
  const good = join(root, 'good.zip');
  const bad = join(root, 'bad.zip');
  writeCentralOnlyZip(good, [`${ROOT}/`, `${ROOT}/node.exe`, `${ROOT}/node_modules/npm/package.json`]);
  writeCentralOnlyZip(bad, [`${ROOT}/node.exe`, '../escape.sh']);

  const calls: string[][] = [];
  const run: ArchiveRunner = async (_command, args) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  // No `entries`/`list` provided: this exercises the central-directory parser path.
  await extractRuntimeArchive(good, root, ROOT, { run });
  assert.deepEqual(calls[0], ['-xf', good, '-C', root]);

  await assert.rejects(extractRuntimeArchive(bad, root, ROOT, { run }), /不安全的路径段/);
  assert.equal(calls.length, 1, 'the hostile zip never reaches tar');
  cleanup();
});

test('manager: a hostile entry name aborts before the injected extractor runs', async () => {
  let extracted = false;
  const { manager: m, cleanup } = manager({}, {
    entries: () => [`${ROOT}/node.exe`, '/etc/passwd'],
    extract: async () => { extracted = true; },
  });
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.match(result.detail, /解压失败.*绝对路径/);
  assert.equal(extracted, false, 'validation must happen before extraction, even for an injected extractor');
  cleanup();
});

test('manager: a refused archive leaves no runtime and no downloaded bytes', async () => {
  const { manager: m, root, cleanup } = manager({}, { entries: () => ['wrong-root/file'] });
  const result = await m.install('v22.14.0');
  assert.equal(result.ok, false);
  assert.equal(m.installed(), null, 'a refused archive must not become a runtime');
  assert.equal(readdirSync(root).length, 0, 'the downloaded archive is cleaned up in every outcome');
  cleanup();
});
