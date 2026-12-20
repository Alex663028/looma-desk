// Extracts a downloaded Node.js runtime without trusting the archive.
//
// The checksum proves the bytes are the ones nodejs.org published; it says nothing
// about what those bytes will do when unpacked over an existing tree. Every entry
// is therefore read from the archive first and checked against the one directory
// this release is allowed to create, before an extractor may run.
//
// Name checks alone are not enough. A symlink (or a hardlink, device node or other
// special entry) can point outside the expected directory while carrying a perfectly
// ordinary name, and a small archive can expand to an enormous tree. The readers in
// this file therefore report an entry's type, link target and uncompressed size as
// well as its name. Official Node.js tar archives contain relative symlinks such as
// bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js, so safe symlinks are allowed;
// a target that is absolute or resolves outside the runtime root is refused, as are
// hardlinks, devices and other special entries.
//
// ZIP parsing is shared with the release gate (`scripts/zip-entries.mjs`), so there
// is one implementation of the central-directory format rather than two that can
// disagree. POSIX tar archives are parsed here instead of shelling out to `tar -t`:
// listing output is locale-dependent (types and sizes are formatted for humans) and
// cannot report PAX/long-name overrides reliably.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { readZipEntries } from '../../../scripts/zip-entries.mjs';
import { t } from '../i18n.ts';

export interface ArchiveCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ArchiveRunner = (command: string, args: string[]) => Promise<ArchiveCommandResult>;

export type ArchiveEntryKind = 'file' | 'directory' | 'symlink' | 'other';

/** One archive member as read from the archive's own metadata. */
export interface RuntimeArchiveEntry {
  name: string;
  kind: ArchiveEntryKind;
  /** uncompressed byte size; 0 for directories and special entries */
  size: number;
  /**
   * Target of a symlink. Relative targets are required; validation resolves them
   * lexically against the entry's parent and refuses anything outside the root.
   */
  target?: string;
}

/**
 * A historical name-only entry. Real readers always report metadata; strings remain
 * accepted so a caller that already has a validated name list (and tests) need not
 * invent types. A string is treated as an unknown regular file of size 0.
 */
export type RuntimeArchiveEntryInput = string | RuntimeArchiveEntry;

export interface ExtractDeps {
  /** runs the archive tool; injectable so tests never spawn a process */
  run?: ArchiveRunner;
  /** lists archive entries; injectable for tests that do not build a real archive */
  list?: (archivePath: string) => Promise<RuntimeArchiveEntryInput[]> | RuntimeArchiveEntryInput[];
  /** an already-read entry list, so a caller that validated it need not read twice */
  entries?: readonly RuntimeArchiveEntryInput[];
}

const MAX_TOOL_OUTPUT = 16 * 1024 * 1024;
const EXTRACT_TIMEOUT_MS = 5 * 60_000;
/** A Node.js runtime unpacked is well under 500 MB; this leaves room for another major. */
export const MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024;
const MAX_ENTRIES = 200_000;

/** Runs a command and captures its output; never inherits stdio. */
function runTool(command: string, args: string[]): Promise<ArchiveCommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: EXTRACT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_TOOL_OUTPUT,
        env: process.env,
      },
      (error, stdout, stderr) => {
        resolve({
          code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function asEntry(input: RuntimeArchiveEntryInput): RuntimeArchiveEntry {
  if (typeof input === 'string') return { name: input, kind: 'file', size: 0 };
  return input;
}

/**
 * Lists the entries of a runtime archive with their type and size.
 *
 * Windows Node.js archives are zips and go through the central-directory reader;
 * POSIX archives are tar.gz and are parsed here. Both lists go through the same
 * name/type/size validation, so the rule does not depend on the archive format.
 */
export async function listRuntimeArchiveEntries(
  archivePath: string,
  _run: ArchiveRunner = runTool,
): Promise<RuntimeArchiveEntry[]> {
  if (/\.zip$/i.test(archivePath)) {
    return readZipEntries(archivePath).map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      size: entry.size,
    }));
  }
  return readTarEntries(readFileSync(archivePath));
}

/**
 * Checks every entry against the single directory a runtime release owns.
 *
 * Returns the first problem, or null when the archive is safe. An entry may be the
 * expected directory itself or anything under `expectedRoot/`; anything else — an
 * absolute path, a Windows drive letter, a backslash-separated path, a `.`/`..`
 * segment, or a sibling whose name merely starts with the same text — is refused.
 * The entry must be a regular file, a directory, or a relative symlink whose target
 * stays inside the root; the summed uncompressed size of regular files must stay
 * under `maxBytes`.
 */
export function validateRuntimeEntries(
  inputs: readonly RuntimeArchiveEntryInput[],
  expectedRoot: string,
  options: { maxBytes?: number } = {},
): string | null {
  // The caller derives this from its own release metadata. A malformed value would
  // make every comparison meaningless, so it is refused rather than trusted.
  if (!/^node-v\d+\.\d+\.\d+-(?:win|linux|darwin)-(?:x64|arm64|x86)$/.test(expectedRoot)) {
    return t('extract.err.badRoot', { root: expectedRoot });
  }
  if (inputs.length === 0) return t('extract.err.empty');
  if (inputs.length > MAX_ENTRIES) return t('extract.err.tooMany', { count: inputs.length, max: MAX_ENTRIES });
  const maxBytes = options.maxBytes ?? MAX_EXTRACTED_BYTES;
  const prefix = `${expectedRoot}/`;
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const input of inputs) {
    const entry = asEntry(input);
    const name = entry.name;
    if (typeof name !== 'string' || name.length === 0) return t('extract.err.emptyName');
    if (name.includes('\0')) return t('extract.err.nulName', { name: JSON.stringify(name) });
    if (name.includes('\\')) return t('extract.err.backslashName', { name: JSON.stringify(name) });
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return t('extract.err.absoluteName', { name });
    const body = name.endsWith('/') ? name.slice(0, -1) : name;
    const segments = body.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      return t('extract.err.unsafeSegment', { name: JSON.stringify(name) });
    }
    if (body !== expectedRoot && !name.startsWith(prefix)) {
      return t('extract.err.outsidePrefix', { prefix, name });
    }
    if (seen.has(name)) return t('extract.err.duplicate', { name });
    seen.add(name);

    // A symlink can sit at a name inside the tree and point anywhere outside it.
    // Official Node.js tar archives contain relative links under bin/, so they are
    // not refused outright; the target is resolved lexically and must stay inside
    // the runtime root. Hardlinks, devices, FIFOs and unknown types are refused.
    if (entry.kind === 'symlink') {
      const linkProblem = validateLinkTarget(name, entry.target, expectedRoot);
      if (linkProblem) return linkProblem;
    } else if (entry.kind !== 'file' && entry.kind !== 'directory') {
      return t('extract.err.badKind', { kind: entry.kind, name });
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      return t('extract.err.badSize', { name });
    }
    if (entry.kind === 'file') {
      totalBytes += entry.size;
      if (totalBytes > maxBytes) {
        return t('extract.err.tooLarge', { total: totalBytes, max: maxBytes });
      }
    }
  }
  return null;
}

/**
 * Resolves a symlink target against the entry's parent directory.
 *
 * Only POSIX separators are accepted. An absolute target, a Windows drive, a
 * backslash, an empty/'.' segment, or enough '..' to climb above the runtime root
 * is refused. The check is lexical: the link itself is never followed.
 */
function validateLinkTarget(name: string, target: string | undefined, expectedRoot: string): string | null {
  if (typeof target !== 'string' || target.length === 0) {
    return t('extract.err.symlinkNoTarget', { name });
  }
  if (target.includes('\0')) return t('extract.err.symlinkNul', { name });
  if (target.includes('\\')) return t('extract.err.symlinkBackslash', { name });
  if (target.startsWith('/') || /^[A-Za-z]:/.test(target)) {
    return t('extract.err.symlinkAbsolute', { name });
  }
  const body = name.endsWith('/') ? name.slice(0, -1) : name;
  const stack = body.split('/');
  stack.pop(); // the entry itself; its target is resolved from the parent
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') {
      return t('extract.err.symlinkUnsafe', { name });
    }
    if (segment === '..') {
      if (stack.length <= 1) return t('extract.err.symlinkEscape', { name });
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  const resolved = stack.join('/');
  if (resolved !== expectedRoot && !resolved.startsWith(`${expectedRoot}/`)) {
    return t('extract.err.symlinkEscape', { name });
  }
  return null;
}

/** Reads a NUL-padded string field. */
function readString(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const nul = field.indexOf(0);
  return field.subarray(0, nul >= 0 ? nul : field.length).toString('utf8');
}

/** Parses an octal or GNU base-256 numeric field. */
function readNumber(block: Buffer, start: number, length: number): number {
  const field = block.subarray(start, start + length);
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256: the high bit is a flag, the rest is a big-endian integer.
    let value = field[0]! & 0x7f;
    for (let i = 1; i < field.length; i += 1) value = value * 256 + field[i]!;
    if (!Number.isSafeInteger(value)) throw new Error('tar header contains an unrepresentable number');
    return value;
  }
  const text = field.toString('latin1').replace(/\0.*$/, '').trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`tar header contains an invalid number: ${JSON.stringify(text)}`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new Error('tar header number is too large');
  return value;
}

/** Verifies the header checksum so a corrupt block cannot steer the parser. */
function verifyTarChecksum(header: Buffer): void {
  const stored = readNumber(header, 148, 8);
  if (stored === 0) {
    // Some writers leave the checksum blank only for an all-zero end block, which
    // the caller has already handled; a zero checksum here is malformed.
    throw new Error('tar header has no checksum');
  }
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  if (stored !== unsigned && stored !== signed) throw new Error('tar header checksum mismatch');
}

interface PaxFields {
  path: string | null;
  size: number | null;
  linkpath: string | null;
}

/** Parses a POSIX pax extended-header payload. */
function parsePax(payload: Buffer): PaxFields {
  // Record lengths are byte counts, not JavaScript character counts. A non-ASCII
  // path would make a UTF-16 offset drift and either misparse a later record or
  // reject a valid archive. Keys are ASCII; values are decoded as UTF-8.
  const fields: PaxFields = { path: null, size: null, linkpath: null };
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space < 0 || space === offset) throw new Error('tar pax header is malformed');
    const lengthText = payload.subarray(offset, space).toString('latin1');
    if (!/^\d+$/.test(lengthText)) throw new Error('tar pax header is malformed');
    const length = Number.parseInt(lengthText, 10);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || length <= 0 || end > payload.length) {
      throw new Error('tar pax header is malformed');
    }
    const record = payload.subarray(space + 1, end - 1).toString('utf8');
    if (payload[end - 1] !== 0x0a) throw new Error('tar pax header record is not newline terminated');
    const equals = record.indexOf('=');
    if (equals > 0) {
      const key = record.slice(0, equals);
      const value = record.slice(equals + 1);
      if (key === 'path') fields.path = value;
      if (key === 'linkpath') fields.linkpath = value;
      if (key.startsWith('GNU.sparse.')) {
        // Sparse metadata changes how an entry is laid out on disk and is not used
        // by Node.js releases. Accepting it would let the extractor disagree with
        // the size cap, so it is refused.
        throw new Error('tar pax sparse entries are not supported');
      }
      if (key === 'size') {
        const size = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('tar pax size is invalid');
        fields.size = size;
      }
    }
    offset = end;
  }
  return fields;
}

/** Maps a tar typeflag to the small set of kinds the installer reasons about. */
function tarKind(typeflag: string): ArchiveEntryKind {
  if (typeflag === '0' || typeflag === '\0') return 'file';
  if (typeflag === '5') return 'directory';
  if (typeflag === '2') return 'symlink';
  return 'other';
}

/**
 * Parses a tar archive (uncompressed) into validated-entry metadata.
 *
 * GNU long-name and pax overrides are applied before the name is returned, so an
 * archive cannot hide a hostile path behind a harmless 100-byte header. Metadata
 * headers are consumed rather than reported. A missing end-of-archive marker is a
 * truncation, not an empty tail.
 */
export function parseTarEntries(data: Buffer): RuntimeArchiveEntry[] {
  const entries: RuntimeArchiveEntry[] = [];
  let offset = 0;
  let pendingName: string | null = null;
  let pendingPath: string | null = null;
  let pendingSize: number | null = null;
  let pendingLink: string | null = null;
  let pendingLinkPath: string | null = null;
  let ended = false;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    verifyTarChecksum(header);
    const typeflag = String.fromCharCode(header[156] ?? 0x30);
    const headerSize = readNumber(header, 124, 12);
    const dataStart = offset + 512;
    const paddedLength = Math.ceil(headerSize / 512) * 512;
    if (dataStart + paddedLength > data.length) throw new Error('tar entry data is truncated');
    const body = data.subarray(dataStart, dataStart + headerSize);

    if (typeflag === 'L') {
      // GNU long name: applies to the next header.
      pendingName = readString(body, 0, body.length);
    } else if (typeflag === 'K') {
      // GNU long link target: applies to the next header and is validated there.
      pendingLink = readString(body, 0, body.length);
    } else if (typeflag === 'x') {
      const pax = parsePax(body);
      if (pax.path !== null) pendingPath = pax.path;
      if (pax.size !== null) pendingSize = pax.size;
      if (pax.linkpath !== null) pendingLinkPath = pax.linkpath;
    } else if (typeflag === 'g') {
      // Global pax headers may carry timestamps and similar metadata. A path or
      // size override would apply to every following entry; this release does not
      // use that form, and ignoring it could make the parser and tar disagree about
      // where an entry starts. Refuse it instead.
      const pax = parsePax(body);
      if (pax.path !== null || pax.size !== null || pax.linkpath !== null) {
        throw new Error('tar global pax header cannot override a path, size or link');
      }
    } else if (typeflag === 'V') {
      // Volume label: metadata, not a file.
    } else {
      const baseName = readString(header, 0, 100);
      const prefix = readString(header, 345, 155);
      let name = prefix ? `${prefix}/${baseName}` : baseName;
      if (pendingName !== null) { name = pendingName; pendingName = null; }
      if (pendingPath !== null) { name = pendingPath; pendingPath = null; }
      // A pax size is normally written only for values the 12-byte octal field
      // cannot hold. If it disagrees with the header, our parser and tar would
      // disagree about where the next entry starts, which is exactly the parser
      // differential this validation exists to prevent. Refuse the override.
      if (pendingSize !== null && pendingSize !== headerSize) {
        throw new Error('tar pax size override is not supported');
      }
      pendingSize = null;
      const kind = tarKind(typeflag);
      let target: string | null = null;
      if (kind === 'symlink') {
        target = pendingLinkPath ?? pendingLink ?? readString(header, 157, 100);
      } else if (pendingLink !== null || pendingLinkPath !== null) {
        // Link metadata followed by a non-link entry means this parser and tar can
        // disagree about which entry the target belongs to.
        throw new Error('tar link metadata is not followed by a link entry');
      }
      pendingLink = null;
      pendingLinkPath = null;
      entries.push({
        name,
        kind,
        size: kind === 'directory' ? 0 : headerSize,
        ...(target === null ? {} : { target }),
      });
    }
    offset = dataStart + paddedLength;
  }
  if (!ended) throw new Error('tar archive is truncated (no end-of-archive marker)');
  return entries;
}


/** Reads and gunzips a runtime tar.gz, then parses its headers. */
export function readTarEntries(archive: Buffer): RuntimeArchiveEntry[] {
  // Bound gzip expansion before parsing. The entry-size cap is enforced after
  // parsing, but a hostile gzip could otherwise allocate an unbounded buffer first.
  // Header and padding overhead is included because it is not counted as file bytes.
  const maxExpanded = MAX_EXTRACTED_BYTES + MAX_ENTRIES * 512 + 1024 * 1024;
  return parseTarEntries(gunzipSync(archive, { maxOutputLength: maxExpanded }));
}

/**
 * Extracts a verified runtime archive into `dest`.
 *
 * The order is the guarantee: read the entry list, validate every name/type/size,
 * and only then invoke tar. `expectedRoot` comes from the release metadata rather
 * than from the archive, so an archive cannot nominate its own destination.
 */
export async function extractRuntimeArchive(
  archivePath: string,
  dest: string,
  expectedRoot: string,
  deps: ExtractDeps = {},
): Promise<void> {
  const inputs = deps.entries
    ?? (deps.list ? await deps.list(archivePath) : await listRuntimeArchiveEntries(archivePath, deps.run));
  const problem = validateRuntimeEntries(inputs, expectedRoot);
  if (problem) throw new Error(problem);

  const flags = /\.zip$/i.test(archivePath) ? '-xf' : '-xzf';
  const result = await (deps.run ?? runTool)('tar', [flags, archivePath, '-C', dest]);
  if (result.code !== 0) {
    const detail = result.stderr.trim();
    throw new Error(detail
      ? t('extract.err.extractFailedDetail', { code: result.code, detail })
      : t('extract.err.extractFailed', { code: result.code }));
  }
}
