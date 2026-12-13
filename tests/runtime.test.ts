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
  extractRuntimeArchive, listRuntimeArchiveEntries, parseTarEntries, readTarEntries,
  validateRuntimeEntries, type ArchiveRunner,
} from '../src/core/agents/runtime-extract.ts';
import { readZipEntries, readZipEntryBytes } from '../scripts/zip-entries.mjs';
import { gzipSync } from 'node:zlib';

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

/** A ZIP with a central directory only; name validation never reads local records. */
interface CentralEntry {
  name: string;
  kind?: 'file' | 'directory' | 'symlink' | 'other';
  size?: number;
}

function writeCentralOnlyZip(path: string, entries: (string | CentralEntry)[]): void {
  const records: Buffer[] = [];
  for (const entry of entries) {
    const spec: CentralEntry = typeof entry === 'string' ? { name: entry } : entry;
    const nameBytes = Buffer.from(spec.name, 'utf8');
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    // Version made by 3.20 (Unix) so the parser reads the POSIX mode from the
    // external attributes; Windows-created archives keep the DOS directory bit.
    record.writeUInt16LE(spec.kind === 'symlink' ? 0x0314 : 0x0014, 4);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt32LE(0, 20);
    record.writeUInt32LE(spec.size ?? 0, 24);
    record.writeUInt16LE(nameBytes.length, 28);
    if (spec.kind === 'symlink') record.writeUInt32LE((0o120777 << 16) >>> 0, 38);
    else if (spec.kind === 'directory') record.writeUInt32LE(0x10, 38);
    else if (spec.kind === 'other') record.writeUInt32LE((0o060644 << 16) >>> 0, 38);
    records.push(record, nameBytes);
  }
  const directory = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(0, 16);
  writeFileSync(path, Buffer.concat([directory, end]));
}

/** A minimal stored ZIP with local headers, for readZipEntryBytes. */
function writeStoredZip(path: string, files: { name: string; body: Buffer }[]): void {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(file.body.length, 18);
    local.writeUInt32LE(file.body.length, 22);
    local.writeUInt16LE(name.length, 26);
    const data = Buffer.concat([local, name, file.body]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(file.body.length, 20);
    central.writeUInt32LE(file.body.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(data);
    centrals.push(Buffer.concat([central, name]));
    offset += data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...locals, directory, end]));
}

/** TAR header and archive builders. */
function octalField(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function tarBlock(name: string, typeflag: string, body: Uint8Array = Buffer.alloc(0), prefix = '', link = ''): Buffer {
  const header = Buffer.alloc(512);
  const nameBytes = Buffer.from(name, 'utf8');
  nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100));
  if (prefix) Buffer.from(prefix, 'utf8').copy(header, 345, 0, 155);
  if (link) Buffer.from(link, 'utf8').copy(header, 157, 0, 100);
  header.write(octalField(typeflag === '5' ? 0o755 : 0o644, 8), 100, 'latin1');
  header.write(octalField(0, 8), 108, 'latin1');
  header.write(octalField(0, 8), 116, 'latin1');
  header.write(octalField(body.length, 12), 124, 'latin1');
  header.write(octalField(0, 12), 136, 'latin1');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 'latin1');
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0'), 148, 'latin1');
  header[154] = 0;
  header[155] = 0x20;
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

function tarArchive(blocks: Buffer[]): Buffer {
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

function paxBody(key: string, value: string): Buffer {
  const record = `${key}=${value}\n`;
  const length = Buffer.byteLength(record);
  let total = length + 2;
  while (String(total).length + 1 + length !== total) total += 1;
  return Buffer.from(`${total} ${record}`, 'utf8');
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

// --- archive entry type and expansion limits --------------------------------

test('archive: safe relative symlinks are accepted and escaping ones are refused', () => {
  assert.equal(validateRuntimeEntries([
    { name: `${ROOT}/node.exe`, kind: 'file', size: 10 },
    { name: `${ROOT}/bin/`, kind: 'directory', size: 0 },
    { name: `${ROOT}/bin/npm`, kind: 'symlink', size: 0, target: '../lib/node_modules/npm/bin/npm-cli.js' },
  ], ROOT), null, 'the official Node.js Linux archive links bin/npm to ../lib');
  assert.match(validateRuntimeEntries([
    { name: `${ROOT}/link`, kind: 'symlink', size: 0 },
  ], ROOT) ?? '', /缺少目标/);
  assert.match(validateRuntimeEntries([
    { name: `${ROOT}/bin/link`, kind: 'symlink', size: 0, target: '../../../escape' },
  ], ROOT) ?? '', /越出/);
  assert.match(validateRuntimeEntries([
    { name: `${ROOT}/bin/absolute`, kind: 'symlink', size: 0, target: '/etc/passwd' },
  ], ROOT) ?? '', /绝对路径/);
  assert.match(validateRuntimeEntries([
    { name: `${ROOT}/hard`, kind: 'other', size: 0 },
  ], ROOT) ?? '', /不是普通文件或目录/);
});

test('archive: the summed uncompressed size is capped', () => {
  assert.equal(validateRuntimeEntries([
    { name: `${ROOT}/a`, kind: 'file', size: 6 },
    { name: `${ROOT}/b`, kind: 'file', size: 4 },
  ], ROOT, { maxBytes: 10 }), null);
  assert.match(validateRuntimeEntries([
    { name: `${ROOT}/a`, kind: 'file', size: 6 },
    { name: `${ROOT}/b`, kind: 'file', size: 5 },
  ], ROOT, { maxBytes: 10 }) ?? '', /总量超过上限/);
  assert.match(validateRuntimeEntries([
    { name: `${ROOT}/a`, kind: 'file', size: -1 },
  ], ROOT) ?? '', /大小无效/);
});

test('archive: tar metadata reports type and size', () => {
  const tar = tarArchive([
    tarBlock(`${ROOT}/`, '5'),
    tarBlock(`${ROOT}/node`, '0', Buffer.from('binary')),
  ]);
  assert.deepEqual(parseTarEntries(tar), [
    { name: `${ROOT}/`, kind: 'directory', size: 0 },
    { name: `${ROOT}/node`, kind: 'file', size: 6 },
  ]);
  assert.deepEqual(readTarEntries(gzipSync(tar)), parseTarEntries(tar));
  assert.equal(validateRuntimeEntries(parseTarEntries(tar), ROOT), null);
});

test('archive: tar symlinks must resolve inside the expected root', async () => {
  const { root, cleanup } = tempRoot();
  mkdirSync(root, { recursive: true });
  const calls: string[][] = [];
  const run: ArchiveRunner = async (_command, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };

  const safe = join(root, 'safe.tar.gz');
  writeFileSync(safe, gzipSync(tarArchive([
    tarBlock(`${ROOT}/bin/npm`, '2', Buffer.alloc(0), '', '../lib/node_modules/npm/bin/npm-cli.js'),
  ])));
  const safeEntries = await listRuntimeArchiveEntries(safe);
  assert.equal(safeEntries[0]?.kind, 'symlink');
  assert.equal(safeEntries[0]?.target, '../lib/node_modules/npm/bin/npm-cli.js');
  assert.equal(validateRuntimeEntries(safeEntries, ROOT), null);
  await extractRuntimeArchive(safe, root, ROOT, { run });
  assert.deepEqual(calls[0], ['-xzf', safe, '-C', root]);

  const hostile = join(root, 'hostile.tar.gz');
  writeFileSync(hostile, gzipSync(tarArchive([
    tarBlock(`${ROOT}/bin/evil`, '2', Buffer.alloc(0), '', '../../../escape'),
  ])));
  const hostileEntries = await listRuntimeArchiveEntries(hostile);
  assert.match(validateRuntimeEntries(hostileEntries, ROOT) ?? '', /越出/);
  await assert.rejects(extractRuntimeArchive(hostile, root, ROOT, { run }), /越出/);
  assert.equal(calls.length, 1, 'tar never runs for an escaping symlink');
  cleanup();
});

test('archive: GNU long names and pax paths are applied before validation', () => {
  const hostile = `${ROOT}/../../escape.sh`;
  const gnu = tarArchive([
    tarBlock('././@LongLink', 'L', Buffer.from(`${hostile}\0`)),
    tarBlock('safe-name', '0', Buffer.from('x')),
  ]);
  assert.equal(parseTarEntries(gnu)[0]?.name, hostile);
  assert.match(validateRuntimeEntries(parseTarEntries(gnu), ROOT) ?? '', /不安全/);

  const pax = tarArchive([
    tarBlock('PaxHeader', 'x', paxBody('path', hostile)),
    tarBlock('safe-name', '0', Buffer.from('x')),
  ]);
  assert.equal(parseTarEntries(pax)[0]?.name, hostile);
  assert.match(validateRuntimeEntries(parseTarEntries(pax), ROOT) ?? '', /不安全/);
});

test('archive: pax record lengths are bytes, including a non-ASCII path', () => {
  const name = `${ROOT}/数据/文件.txt`;
  const pax = tarArchive([
    tarBlock('PaxHeader', 'x', paxBody('path', name)),
    tarBlock('safe-name', '0', Buffer.from('x')),
  ]);
  assert.equal(parseTarEntries(pax)[0]?.name, name);
  assert.equal(validateRuntimeEntries(parseTarEntries(pax), ROOT), null);
});

test('archive: a global pax header cannot override a path or size', () => {
  const pathOverride = tarArchive([
    tarBlock('PaxHeader', 'g', paxBody('path', `${ROOT}/../../escape.sh`)),
    tarBlock('safe-name', '0', Buffer.from('x')),
  ]);
  assert.throws(() => parseTarEntries(pathOverride), /global pax/);

  const sizeOverride = tarArchive([
    tarBlock('PaxHeader', 'g', paxBody('size', '99')),
    tarBlock('safe-name', '0', Buffer.from('x')),
  ]);
  assert.throws(() => parseTarEntries(sizeOverride), /global pax/);

  // A per-entry pax size that disagrees with the header makes the next entry's
  // offset ambiguous: tar may honour one value and this parser the other.
  const localMismatch = tarArchive([
    tarBlock('PaxHeader', 'x', paxBody('size', '99')),
    tarBlock('safe-name', '0', Buffer.from('x')),
  ]);
  assert.throws(() => parseTarEntries(localMismatch), /pax size override/);
});

test('archive: a corrupt or truncated tar is refused', () => {
  const block = tarBlock(`${ROOT}/node`, '0', Buffer.from('abc'));
  const corrupt = Buffer.from(block);
  corrupt[0] = corrupt[0]! ^ 0xff;
  assert.throws(() => parseTarEntries(tarArchive([corrupt])), /checksum/);
  assert.throws(() => parseTarEntries(block), /truncated/);
});

test('archive: the ZIP reader reports symlink entries and yields stored bytes', async () => {
  const { root, cleanup } = tempRoot();
  mkdirSync(root, { recursive: true });
  const linkZip = join(root, 'link.zip');
  writeCentralOnlyZip(linkZip, [{ name: `${ROOT}/node`, kind: 'symlink' }]);
  const entries = await listRuntimeArchiveEntries(linkZip);
  assert.equal(entries[0]?.kind, 'symlink');
  assert.match(validateRuntimeEntries(entries, ROOT) ?? '', /缺少目标/);

  const bytesZip = join(root, 'bytes.zip');
  writeStoredZip(bytesZip, [{ name: 'resources/build-info.json', body: Buffer.from('{"commit":"abc"}') }]);
  assert.deepEqual(readZipEntries(bytesZip).map((entry) => ({ name: entry.name, kind: entry.kind, size: entry.size })), [
    {
      name: 'resources/build-info.json',
      kind: 'file',
      size: Buffer.byteLength('{"commit":"abc"}'),
    },
  ]);
  assert.equal(readZipEntryBytes(bytesZip, 'resources/build-info.json').toString('utf8'), '{"commit":"abc"}');
  assert.throws(() => readZipEntryBytes(bytesZip, 'missing.json'), /does not contain/);
  cleanup();
});
