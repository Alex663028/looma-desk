// Reading and writing the sealed credential file.
//
// Split from AppHost so the write-then-rename and permission rules live in one place.
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import type { CredentialsFile } from '../core/models/credentials.ts';

/** A missing file is an empty store. An unreadable/corrupt one throws:
 * treating it as empty would let the next write overwrite every sealed
 * entry. Callers that must not fail startup should catch at that layer. */
export function readCredentialsFile(
  file: string,
  log: (step: string, detail?: string) => void,
): CredentialsFile {
  try {
    if (!existsSync(file)) return { version: 1, entries: {} };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CredentialsFile>;
    const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
    const clean: Record<string, string> = {};
    for (const [ref, value] of Object.entries(entries)) {
      if (typeof value === 'string') clean[ref] = value;
    }
    return { version: 1, entries: clean };
  } catch (e) {
    log('credentials read failed', e instanceof Error ? e.message : String(e));
    throw e;
  }
}

/**
 * Writes the credential file, readable only by the current user.
 *
 * `mode` does most of this on POSIX and is ignored on Windows, where the data
 * directory already belongs to the user profile; the explicit chmod keeps a
 * restrictive mode on a file that already existed with a looser one.
 */
export function writeCredentialsFile(file: string, data: CredentialsFile): void {
  mkdirSync(dirname(file), { recursive: true });
  // Unique tmp name + O_EXCL: a pre-planted symlink at a predictable tmp path
  // must not redirect the sealed entries elsewhere.
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(data, null, 2), null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Write-then-rename: a crash mid-write cannot leave a half-parsed key file that
    // would report every credential as absent on the next launch.
    renameSync(tmp, file);
  } catch (e) {
    // A failed write/rename must not strand a sealed-entries temp file.
    rmSync(tmp, { force: true });
    throw e;
  }
  try { chmodSync(file, 0o600); } catch { /* Windows ignores POSIX modes */ }
}
