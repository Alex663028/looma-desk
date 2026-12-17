// Credential key material for headless runs.
//
// The desktop shell uses the OS keystore. A headless server has only a key file, and
// putting that key beside the database is the weakest useful option: it stops casual
// reads and backups, not someone who already reads the data directory. Callers can
// supply the key from the environment or an explicit path, and rotate it by keeping
// the previous key available while stored entries are re-sealed.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import {
  CredentialError,
  type CredentialsFile,
  type SecretsCodec,
} from '../core/models/credentials.ts';

export interface CredentialKeyEnv {
  current: Buffer;
  previous: Buffer[];
}

/** Decodes a 32-byte key written as 64 hex characters or base64url. */
export function parseCredentialKey(raw: string, label = 'credential key'): Buffer {
  const value = raw.trim();
  if (!value) throw new CredentialError(`${label} must not be empty`);
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(value)) key = Buffer.from(value, 'hex');
  else if (/^[A-Za-z0-9_-]{43}=?$/.test(value)) key = Buffer.from(value, 'base64url');
  else throw new CredentialError(`${label} must be 32 bytes as hex or base64url`);
  if (key.length !== 32) throw new CredentialError(`${label} must be 32 bytes`);
  return key;
}

/**
 * Reads the key and optional previous keys from the environment.
 *
 * Returns null when no key is configured, so the caller can fall back to a key file.
 * Error messages name the variable, never the value.
 */
export function credentialKeysFromEnv(env: NodeJS.ProcessEnv = process.env): CredentialKeyEnv | null {
  const raw = env['LOOMA_CREDENTIAL_KEY'];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const current = parseCredentialKey(raw, 'LOOMA_CREDENTIAL_KEY');
  const previous = (env['LOOMA_CREDENTIAL_KEY_PREVIOUS'] ?? '')
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map((value, index) => parseCredentialKey(value, `LOOMA_CREDENTIAL_KEY_PREVIOUS[${index}]`));
  return { current, previous };
}

/**
 * Reads the 32-byte key at `path`, creating it atomically on first run.
 *
 * An existing file of the wrong length is refused rather than overwritten: replacing
 * it would silently make every stored credential unreadable. The new file is written
 * to a temporary sibling and renamed, with an owner-only mode where POSIX honours it.
 */
export function loadOrCreateKeyFile(path: string): Buffer {
  const target = resolve(path);
  try {
    const existing = readFileSync(target);
    if (existing.length === 32) return existing;
    throw new CredentialError(`credential key at ${target} is ${existing.length} bytes, expected 32`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(target), { recursive: true });
  const key = randomBytes(32);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, key, { mode: 0o600 });
    try { chmodSync(temp, 0o600); } catch { /* Windows ignores POSIX modes */ }
    renameSync(temp, target);
    try { chmodSync(target, 0o600); } catch { /* Windows ignores POSIX modes */ }
  } catch (error) {
    try { if (existsSync(temp)) unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
  return key;
}

export interface RotateResult {
  rotated: number;
  skipped: number;
}

/**
 * Re-seals every entry `codec` can open with its current key.
 *
 * Entries the codec cannot open are left byte-for-byte in place instead of being
 * dropped, so a partial key ring never destroys a credential it did not understand.
 */
export function rotateCredentialsFile(path: string, codec: SecretsCodec): RotateResult | null {
  if (!existsSync(path)) return null;
  let parsed: Partial<CredentialsFile>;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<CredentialsFile>;
  } catch (error) {
    throw new CredentialError(`credential file at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
  const next: Record<string, string> = {};
  let rotated = 0;
  let skipped = 0;
  for (const [ref, sealed] of Object.entries(entries)) {
    if (typeof sealed !== 'string') continue;
    const plain = codec.open(sealed);
    const resealed = plain === null ? null : codec.seal(plain);
    if (resealed === null || resealed === sealed) {
      next[ref] = sealed;
      if (resealed === null) skipped += 1;
      continue;
    }
    next[ref] = resealed;
    rotated += 1;
  }
  if (rotated > 0) {
    const temp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, entries: next }, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(temp, 0o600); } catch { /* Windows ignores POSIX modes */ }
      renameSync(temp, path);
      try { chmodSync(path, 0o600); } catch { /* Windows ignores POSIX modes */ }
    } catch (error) {
      try { if (existsSync(temp)) unlinkSync(temp); } catch { /* best effort */ }
      throw error;
    }
  }
  return { rotated, skipped };
}
