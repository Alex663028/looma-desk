// Reading and writing the sealed credential file.
//
// Split from AppHost so the write-then-rename and permission rules live in one place.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CredentialsFile } from '../core/models/credentials.ts';

/** A missing or unreadable file is an empty store, never a startup failure. */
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
    return { version: 1, entries: {} };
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
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  // Write-then-rename: a crash mid-write cannot leave a half-parsed key file that
  // would report every credential as absent on the next launch.
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* Windows ignores POSIX modes */ }
}
