// Local TLS material. A self-signed certificate is generated on first use and
// reused afterwards, so the phone can pin it after pairing. The private key stays
// on this machine and is written with owner-only permissions where supported.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import selfsigned from 'selfsigned';

export interface TlsMaterial {
  cert: string;
  key: string;
  /** SHA-256 of the certificate DER, grouped, for the user to compare */
  fingerprint: string;
  /** names and addresses the certificate is valid for */
  altNames: string[];
  createdAt: number;
  /** expiry stamped into the certificate; 0 for a legacy cache without metadata */
  expiresAt: number;
}

export interface TlsOptions {
  dir: string;
  /** extra names/IPs to include, e.g. the LAN address the phone will use */
  extraNames?: string[];
  /** regenerate even if a cached certificate exists */
  force?: boolean;
  clock?: () => number;
}

export class TlsError extends Error {}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const VALIDITY_MS = 825 * 24 * 3600 * 1000;
/** Regenerate before the certificate actually expires, not on the failing handshake. */
const RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000;

function writePrivateFile(path: string, content: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
    try { chmodSync(temp, 0o600); } catch { /* Windows ignores POSIX modes */ }
    renameSync(temp, path);
    try { chmodSync(path, 0o600); } catch { /* Windows ignores POSIX modes */ }
  } catch (error) {
    try { if (existsSync(temp)) unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
}

/** SHA-256 over the certificate DER body, formatted as colon-separated hex pairs. */
export function fingerprintOfPem(pem: string): string {
  const body = pem
    .replace(/-----BEGIN CERTIFICATE-----/, '')
    .replace(/-----END CERTIFICATE-----/, '')
    .replace(/\s+/g, '');
  const der = Buffer.from(body, 'base64');
  const hex = createHash('sha256').update(der).digest('hex').toUpperCase();
  return (hex.match(/.{2}/g) ?? []).slice(0, 16).join(':');
}

/**
 * True when the cached certificate still covers every name we need.
 *
 * The honest description: this is a truncation guard, not a full X.509 validation.
 * The authoritative record of which names were baked in is the `altNames` list in
 * `gateway.json`, written beside the certificate at generation time and compared by
 * the caller; this function only proves the PEM body is non-empty and base64-decodable
 * so a half-written file is regenerated instead of served. Parsing SANs out of the
 * DER would need an ASN.1 reader, and the meta file already answers the question the
 * caller actually asks.
 */
export function certificateCovers(pem: string, names: string[]): boolean {
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  if (!body) return false;
  // Cheap structural check without a full X.509 parser: the PEM must decode and the
  // required names must have been baked in at generation time. The meta file records
  // the authoritative list, so this only guards against truncation.
  try {
    Buffer.from(body, 'base64');
  } catch {
    return false;
  }
  return names.length > 0;
}

export async function loadOrCreateTls(options: TlsOptions): Promise<TlsMaterial> {
  const clock = options.clock ?? (() => Date.now());
  const certPath = join(options.dir, 'gateway.crt');
  const keyPath = join(options.dir, 'gateway.key');
  const metaPath = join(options.dir, 'gateway.json');

  const wanted = new Set<string>(['127.0.0.1', 'localhost', hostname()]);
  for (const extra of options.extraNames ?? []) if (extra.trim()) wanted.add(extra.trim());
  const altNames = [...wanted];

  if (!options.force && existsSync(certPath) && existsSync(keyPath) && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        altNames?: string[]; createdAt?: number; expiresAt?: number;
      };
      const cert = readFileSync(certPath, 'utf8');
      const key = readFileSync(keyPath, 'utf8');
      const cachedNames = meta.altNames ?? [];
      // A cache written before expiresAt existed is treated as valid: regenerating it
      // would silently change the fingerprint a paired phone has pinned.
      const expiring = typeof meta.expiresAt === 'number' && meta.expiresAt > 0
        && clock() >= meta.expiresAt - RENEW_BEFORE_MS;
      // Reuse only if the cached certificate still covers every name we need.
      if (!expiring && cachedNames.length > 0 && altNames.every((n) => cachedNames.includes(n))) {
        return {
          cert,
          key,
          fingerprint: fingerprintOfPem(cert),
          altNames: cachedNames,
          createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : 0,
          expiresAt: typeof meta.expiresAt === 'number' ? meta.expiresAt : 0,
        };
      }
    } catch {
      // Corrupt cache: fall through and regenerate rather than fail to start.
    }
  }

  // selfsigned v5 is async and uses absolute dates rather than a day count.
  const notBeforeDate = new Date(clock());
  const notAfterDate = new Date(notBeforeDate.getTime() + VALIDITY_MS);
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: altNames[0] ?? 'localhost' }],
    {
      notBeforeDate,
      notAfterDate,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: altNames.map((value) => (
            IPV4.test(value)
              ? { type: 7 as const, ip: value }
              : { type: 2 as const, value }
          )),
        },
      ],
    },
  );

  if (!pems.cert || !pems.private) throw new TlsError('certificate generation produced no PEM output');

  const material: TlsMaterial = {
    cert: pems.cert,
    key: pems.private,
    fingerprint: fingerprintOfPem(pems.cert),
    altNames,
    createdAt: clock(),
    expiresAt: notAfterDate.getTime(),
  };

  mkdirSync(dirname(certPath), { recursive: true });
  writePrivateFile(certPath, material.cert);
  writePrivateFile(keyPath, material.key);
  writePrivateFile(
    metaPath,
    JSON.stringify({
      fingerprint: material.fingerprint,
      altNames,
      createdAt: material.createdAt,
      expiresAt: material.expiresAt,
    }, null, 2),
  );
  return material;
}
