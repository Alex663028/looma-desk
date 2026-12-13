// Reads the central directory of a ZIP archive without extracting it.
//
// The release gate needs to prove that electron-builder put the renderer and
// notices in the zip and did not include runtime state. Extraction would be slow
// (the archive is >100 MB) and would execute no code but still create untrusted
// files on disk. Reading the central directory gives us the file names without
// either problem. The SHA-256 check covers the archive bytes themselves.
//
// The runtime downloader uses the same parser for a different reason: an archive
// entry's name is not enough to decide whether unpacking it is safe. A symlink
// entry can point outside the expected directory even when its name is perfect,
// and an entry's size is the only way to bound what a hostile archive expands to.
// That is why the parser reports type and uncompressed size too. There is one
// implementation of the format, so the release gate and the installer cannot
// disagree about what the archive contains.
import { openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const UNIX_FILE_TYPE = 0o170000;
const UNIX_REGULAR = 0o100000;
const UNIX_DIRECTORY = 0o040000;
const UNIX_SYMLINK = 0o120000;
// A single compressed member may not expand past this ceiling. The build-info and
// asar files this reader is used for are megabytes; the limit exists so a crafted
// archive cannot turn a small verification read into an out-of-memory event.
const MAX_INFLATED_BYTES = 512 * 1024 * 1024;

/** Locates and reads the end-of-central-directory record and the directory. */
function readCentralDirectory(fd, size) {
  if (size < 22) throw new Error('file is too short to be a zip archive');
  const tailLength = Math.min(size, 22 + 0xffff);
  const tail = Buffer.alloc(tailLength);
  readSync(fd, tail, 0, tailLength, size - tailLength);

  let eocd = -1;
  for (let i = tailLength - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip end-of-central-directory record not found');

  const disk = tail.readUInt16LE(eocd + 4);
  const centralDisk = tail.readUInt16LE(eocd + 6);
  const entriesOnDisk = tail.readUInt16LE(eocd + 8);
  const entryCount = tail.readUInt16LE(eocd + 10);
  const centralSize = tail.readUInt32LE(eocd + 12);
  const centralOffset = tail.readUInt32LE(eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error('multi-volume zip archives are not supported');
  }
  if (entryCount === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported');
  }
  if (centralOffset + centralSize > size) throw new Error('zip central directory is out of bounds');

  const directory = Buffer.alloc(centralSize);
  readSync(fd, directory, 0, centralSize, centralOffset);
  return { directory, entryCount };
}

/** Parses every central-directory record into the fields validation needs. */
function parseCentralEntries(directory, entryCount) {
  const entries = [];
  let offset = 0;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > directory.length) throw new Error('truncated zip central directory');
    if (directory.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new Error(`invalid zip central directory entry ${i + 1}`);
    }
    const flags = directory.readUInt16LE(offset + 8);
    const method = directory.readUInt16LE(offset + 10);
    const compressedSize = directory.readUInt32LE(offset + 20);
    const uncompressedSize = directory.readUInt32LE(offset + 24);
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const externalAttributes = directory.readUInt32LE(offset + 38);
    const localOffset = directory.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > directory.length) throw new Error('truncated zip file name');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error('ZIP64 entries are not supported');
    }
    // The release only ever needs stored or deflated members. Refusing anything
    // else before validation keeps the extractor (which may support a different
    // set than this reader) from receiving an entry we did not reason about.
    if (method !== 0 && method !== 8) {
      throw new Error(`zip compression method ${method} is not supported`);
    }
    const encoding = (flags & 0x0800) !== 0 ? 'utf8' : 'latin1';
    const name = directory.subarray(nameStart, nameStart + nameLength).toString(encoding);
    if (!name) throw new Error('zip contains an empty file name');

    // Bits 8-15 of "version made by" hold the host OS; only Unix stores a POSIX
    // mode in the external attributes. Windows-created archives mark directories
    // through the DOS attribute bit or a trailing slash instead.
    const madeByOs = directory.readUInt16LE(offset + 4) >>> 8;
    const unixMode = madeByOs === 3 ? (externalAttributes >>> 16) : 0;
    const typeBits = unixMode & UNIX_FILE_TYPE;
    const isDirectory = name.endsWith('/')
      || typeBits === UNIX_DIRECTORY
      || (externalAttributes & 0x10) !== 0;
    const kind = isDirectory
      ? 'directory'
      : typeBits === UNIX_SYMLINK
        ? 'symlink'
        : typeBits === 0 || typeBits === UNIX_REGULAR
          ? 'file'
          : 'other';
    entries.push({
      name,
      kind,
      size: kind === 'file' ? uncompressedSize : 0,
      method,
      compressedSize,
      localOffset,
    });
    offset = next;
  }
  return entries;
}

/**
 * Every entry with the type and uncompressed size needed by the extraction gate.
 * The returned size is metadata from the central directory, not a promise that the
 * archive actually contains that many bytes; a mismatched extractor still fails.
 */
export function readZipEntries(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    const { directory, entryCount } = readCentralDirectory(fd, size);
    return parseCentralEntries(directory, entryCount);
  } finally {
    closeSync(fd);
  }
}

/** Backwards-compatible name-only view used by the release gates. */
export function readZipEntryNames(filePath) {
  return readZipEntries(filePath).map((entry) => entry.name);
}

/**
 * Reads one member's bytes, bounded before inflation.
 *
 * Used by the release gate to prove that the build-info file and app.asar inside
 * the zip are the same files that were verified in the unpacked tree. Only stored
 * and deflated members are accepted; an archive using an exotic method is refused
 * rather than handed to a system tool whose behaviour varies by platform.
 */
export function readZipEntryBytes(filePath, entryName, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_INFLATED_BYTES;
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    const { directory, entryCount } = readCentralDirectory(fd, size);
    const entries = parseCentralEntries(directory, entryCount);
    const entry = entries.find((candidate) => candidate.name === entryName);
    if (!entry) throw new Error(`zip does not contain ${JSON.stringify(entryName)}`);
    if (entry.kind !== 'file') throw new Error(`zip member ${JSON.stringify(entryName)} is not a regular file`);
    if (entry.size > maxBytes) {
      throw new Error(`zip member ${JSON.stringify(entryName)} expands to ${entry.size} bytes (limit ${maxBytes})`);
    }
    if (entry.localOffset + 30 > size) throw new Error('zip local header is out of bounds');
    const header = Buffer.alloc(30);
    readSync(fd, header, 0, 30, entry.localOffset);
    if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error('invalid zip local header');
    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    const dataStart = entry.localOffset + 30 + nameLength + extraLength;
    if (dataStart + entry.compressedSize > size) throw new Error('zip member data is out of bounds');
    const compressed = Buffer.alloc(entry.compressedSize);
    if (compressed.length > 0) readSync(fd, compressed, 0, compressed.length, dataStart);
    let bytes;
    if (entry.method === 0) {
      bytes = compressed;
    } else if (entry.method === 8) {
      // The central-directory size is metadata, not a guarantee. Bound the actual
      // inflation too, so a forged small size cannot turn this read into a bomb.
      bytes = inflateRawSync(compressed, { maxOutputLength: Math.max(1, maxBytes) });
    } else {
      throw new Error(`zip compression method ${entry.method} is not supported`);
    }
    if (bytes.length !== entry.size) {
      throw new Error(`zip member ${JSON.stringify(entryName)} has size ${bytes.length}, expected ${entry.size}`);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}
