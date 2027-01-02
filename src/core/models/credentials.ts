// Credential storage. Secrets live only in the host process and only in memory by
// default; an optional pluggable backend can persist them locally. Secrets are
// never included in snapshots, exports, logs or anything sent to the renderer.
import type { CredentialStore } from './types.ts';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class CredentialError extends Error {}

/** Validates the store key and secret shared by both credential backends. */
function cleanRef(ref: unknown): string {
  if (typeof ref !== 'string' || !ref.trim()) throw new CredentialError('credential ref must be a non-empty string');
  return ref;
}

function cleanSecret(secret: unknown): string {
  if (typeof secret !== 'string') throw new CredentialError('secret must be a string');
  const clean = secret.trim();
  if (!clean) throw new CredentialError('secret must not be empty');
  return clean;
}

/** In-memory store. The default: nothing is written to disk. */
export class MemoryCredentialStore implements CredentialStore {
  secrets = new Map<string, string>();
  persistent = false;

  get(ref: string): string | null {
    return this.secrets.get(ref) ?? null;
  }

  set(ref: string, secret: string): void {
    this.secrets.set(cleanRef(ref), cleanSecret(secret));
  }

  remove(ref: string): void {
    this.secrets.delete(ref);
  }

  list(): string[] {
    return [...this.secrets.keys()];
  }

  /** Explicit rotation helper so callers cannot forget to invalidate caches. */
  rotate(ref: string, secret: string): string {
    this.set(ref, secret);
    return ref;
  }
}

/**
 * Persisting store backed by a pluggable read/write pair, so the same class works
 * with a file, an OS keychain bridge, or a test double. Values are opaque blobs;
 * encryption at rest, if desired, is the backend's responsibility.
 */
/**
 * `removed` names refs the caller is deleting. It is separate from `all` because a
 * backend that cannot currently read its own storage has an empty cache: without the
 * explicit list, the only surviving refs would look like deletions and be wiped.
 */
export type PersistWrite = (all: Record<string, string>, removed?: string[]) => void;

export class PersistentCredentialStore implements CredentialStore {
  read: () => Record<string, string>;
  write: PersistWrite;
  cache: Record<string, string> | null = null;
  private readError: Error | null = null;
  /** Probe for whether the backend can work right now; absent means always. */
  private available: () => boolean;

  constructor(read: () => Record<string, string>, write: PersistWrite, available?: () => boolean) {
    this.read = read;
    this.write = write;
    this.available = available ?? (() => true);
  }

  /**
   * What the store does with a secret, so the UI can tell the truth about it.
   *
   * Computed, not fixed: an OS keystore that is unusable right now leaves the value
   * in memory for this session, so claiming "survives a restart" would be a lie the
   * person acts on.
   */
  get persistent(): boolean {
    return this.available();
  }

  private load(): Record<string, string> {
    if (this.cache === null) {
      try {
        this.cache = this.read() ?? {};
      } catch (e) {
        // A read failure is NOT an empty store. Reads report absent (no
        // startup crash), but readError makes every write refuse rather
        // than persist this emptiness over the sealed entries on disk.
        this.readError = e instanceof Error ? e : new Error(String(e));
        this.cache = {};
      }
    }
    return this.cache;
  }

  private assertWritable(): void {
    this.load();
    if (this.readError) {
      throw new CredentialError(
        'credential store could not be read (' + this.readError.message + '); refusing to write'
        + ' so existing sealed entries are not destroyed — fix or move the credential file, then restart',
      );
    }
  }

  get(ref: string): string | null {
    return this.load()[ref] ?? null;
  }

  set(ref: string, secret: string): void {
    this.assertWritable();
    const key = cleanRef(ref);
    const all = { ...this.load(), [key]: cleanSecret(secret) };
    // Commit the cache only after the write lands: a failed write must not
    // leave this session using a key that is not on disk (or, for remove,
    // not using one that still is and would resurrect on restart).
    this.write(all);
    this.cache = all;
  }

  remove(ref: string): void {
    this.assertWritable();
    const all = { ...this.load() };
    delete all[ref];
    // A removal is always safe to persist, even while sealing is unavailable: it
    // only drops bytes, so passing the ref lets the backend delete the dead entry
    // instead of silently leaving a key on disk that nothing can reach.
    this.write(all, [ref]);
    this.cache = all;
  }

  list(): string[] {
    return Object.keys(this.load());
  }
}

/**
 * Turns a secret into what may be written to disk, and back.
 *
 * It is an interface rather than a hardcoded cipher because the best available
 * protection differs per platform: the desktop shell can borrow the OS keystore
 * (DPAPI on Windows, Keychain on macOS), while a headless run has only a key file.
 * Both satisfy this shape, so the store never has to know which is in use.
 */
export interface SecretsCodec {
  /**
   * Returns null when this codec cannot seal right now — e.g. the OS keystore is
   * available only after the app is ready, or a Linux session has no keyring.
   * A codec that returns null must never be written to: an empty blob is
   * indistinguishable from "no credential" on the next launch.
   */
  seal(plain: string): string | null;
  /** Returns null when the blob cannot be opened, e.g. a rotated or missing key. */
  open(sealed: string): string | null;
  /**
   * Whether sealing can work at all right now. Absent means "assume yes".
   *
   * The store uses this to report `persistent`, so a key held only because the
   * keystore is missing is described as "this session only" rather than promised
   * to survive a restart it will not survive.
   */
  available?(): boolean;
}

/** Shape written by `credentialsFileStore`. A version field leaves room to migrate. */
export interface CredentialsFile {
  version: 1;
  /** opaque sealed blobs, keyed by credential ref */
  entries: Record<string, string>;
}

/**
 * A persistent store in which every value is sealed by `codec` before it is written.
 *
 * A secret that cannot be opened on read is reported as absent rather than thrown:
 * a key file lost to a reinstall must cost a re-entry, not a startup crash.
 */
export function credentialsFileStore(
  read: () => CredentialsFile,
  write: (file: CredentialsFile) => void,
  codec: SecretsCodec,
): PersistentCredentialStore {
  const available = (): boolean => (codec.available ? codec.available() : true);
  return new PersistentCredentialStore(
    () => {
      const file = read();
      const out: Record<string, string> = {};
      for (const [ref, sealed] of Object.entries(file.entries ?? {})) {
        const plain = codec.open(sealed);
        if (plain !== null) out[ref] = plain;
      }
      return out;
    },
    (all, removed) => {
      const previous = read().entries ?? {};
      const canSeal = available();
      // Start from previous and only replace/remove what this write touches.
      // Entries the codec cannot open right now (keystore down, rotated key)
      // are absent from `all` through no deletion intent; rebuilding from
      // `all` alone would silently destroy them on the next unrelated set().
      // Only refs named in `removed` are ever dropped.
      const entries: Record<string, string> = { ...previous };
      for (const [ref, plain] of Object.entries(all)) {
        if (removed?.includes(ref)) continue;
        if (!canSeal) continue;
        const sealed = codec.seal(plain);
        // A refused seal must never become an empty entry: that reads back as "no
        // credential" on the next launch.
        if (sealed !== null) entries[ref] = sealed;
      }
      for (const ref of removed ?? []) delete entries[ref];
      write({ version: 1, entries });
    },
    available,
  );
}

/**
 * Writes secrets as-is.
 *
 * Named rather than expressed as "no codec", so choosing it is a visible decision at
 * the call site instead of an omission that silently stores plaintext.
 */
export const plaintextCodec: SecretsCodec = {
  available: () => true,
  seal: (plain) => plain,
  open: (sealed) => sealed,
};

/**
 * AES-256-GCM under a key kept beside the credential file.
 *
 * This is not protection from a process running as the same user — it cannot be,
 * without an OS keystore. It does keep a key out of a plain `cat`, an accidental
 * sync of the data directory, and any tool that greps for `sk-`. Values are
 * authenticated, so a corrupted file reports the secret as absent instead of
 * returning garbage that would be sent to a provider as an API key.
 */
export function deriveCodec(key: Buffer, previousKeys: Buffer[] = []): SecretsCodec {
  if (key.length !== 32) throw new CredentialError('credential key must be 32 bytes');
  for (const old of previousKeys) {
    if (old.length !== 32) throw new CredentialError('credential key must be 32 bytes');
  }
  const openWith = (candidate: Buffer, sealed: string): string | null => {
    try {
      const [version, ivB64, tagB64, bodyB64] = sealed.split('.');
      if (version !== 'v1' || !ivB64 || !tagB64 || bodyB64 === undefined) return null;
      const decipher = createDecipheriv('aes-256-gcm', candidate, Buffer.from(ivB64, 'base64url'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(bodyB64, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      // Wrong key, truncated file or tampered value: treat as "no credential".
      return null;
    }
  };
  return {
    seal(plain: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${body.toString('base64url')}`;
    },
    open(sealed: string): string | null {
      const current = openWith(key, sealed);
      if (current !== null) return current;
      for (const old of previousKeys) {
        const opened = openWith(old, sealed);
        if (opened !== null) return opened;
      }
      return null;
    },
  };
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk[-_][A-Za-z0-9_-]{4,}\b/g,
  /\bxai-[A-Za-z0-9_-]{4,}\b/g,
  /\bgsk_[A-Za-z0-9_-]{4,}\b/g,
  /\bak_[A-Za-z0-9_-]{4,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
];

const SECRET_ASSIGNMENT =
  /(["']?(?:api[_-]?key|apikey|access[_-]?token|secret|token|authorization|password)["']?\s*[:=]\s*["']?)([^"'\s,;}]+)/gi;

/**
 * Removes secrets from text that is about to be shown or logged.
 *
 * Unlike the old `redact()` this never preserves a prefix or suffix of the value:
 * four characters of a live key are still a fragment an attacker can correlate, and
 * two characters at the end narrow a brute-force search. Known secrets are replaced
 * first (case-sensitive, any shape), then common provider token formats and
 * `key: value` assignments are scrubbed generically.
 */
export function redactSecrets(value: string, known: (string | null | undefined)[] = []): string {
  if (!value) return value;
  let out = value;
  for (const secret of known) {
    if (typeof secret === 'string' && secret.length >= 3) out = out.split(secret).join('[redacted]');
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => (match.toLowerCase().startsWith('bearer ') ? 'Bearer [redacted]' : '[redacted]'));
  }
  out = out.replace(SECRET_ASSIGNMENT, (_match: string, prefix: string) => `${prefix}[redacted]`);
  return out;
}

/** Strips credentials from an object graph before it crosses a boundary. */
export function assertNoSecrets(payload: unknown): void {
  const json = JSON.stringify(payload);
  if (/"privateKey"\s*:/.test(json)) {
    throw new CredentialError('refusing to expose a private key across a boundary');
  }
  if (/"authorization"\s*:\s*"[^"]*sk-/i.test(json)) {
    throw new CredentialError('refusing to expose an API key across a boundary');
  }
}
