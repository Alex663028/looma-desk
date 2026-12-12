// Reads the central directory of a ZIP archive without extracting it.
//
// The release gate needs to prove that electron-builder put the renderer and
// notices in the zip and did not include runtime state. Extraction would be slow
// (the archive is >100 MB) and would execute no code but still create untrusted
// files on disk. Reading the central directory gives us the file names without
// either problem. The SHA-256 check covers the archive bytes themselves.
import { openSync, fstatSync, readSync, closeSync } from 'node:fs';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

export function readZipEntryNames(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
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
    const names = [];
    let offset = 0;
    for (let i = 0; i < entryCount; i += 1) {
      if (offset + 46 > directory.length) throw new Error('truncated zip central directory');
      if (directory.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
        throw new Error(`invalid zip central directory entry ${i + 1}`);
      }
      const flags = directory.readUInt16LE(offset + 8);
      const compressedSize = directory.readUInt32LE(offset + 20);
      const nameLength = directory.readUInt16LE(offset + 28);
      const extraLength = directory.readUInt16LE(offset + 30);
      const commentLength = directory.readUInt16LE(offset + 32);
      const nameStart = offset + 46;
      const next = nameStart + nameLength + extraLength + commentLength;
      if (next > directory.length) throw new Error('truncated zip file name');
      const encoding = (flags & 0x0800) !== 0 ? 'utf8' : 'latin1';
      const name = directory.subarray(nameStart, nameStart + nameLength).toString(encoding);
      if (!name) throw new Error('zip contains an empty file name');
      if (compressedSize === 0xffffffff) throw new Error('ZIP64 entries are not supported');
      names.push(name);
      offset = next;
    }
    return names;
  } finally {
    closeSync(fd);
  }
}
