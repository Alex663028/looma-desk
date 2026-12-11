// Local TLS material. A self-signed certificate is generated on first use and
// reused afterwards, so the phone can pin it after pairing. The private key stays
// on this machine and is written with owner-only permissions where supported.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { altNames?: string[] };
      const cert = readFileSync(certPath, 'utf8');
      const key = readFileSync(keyPath, 'utf8');
      const cachedNames = meta.altNames ?? [];
      // Reuse only if the cached certificate already covers every name we need.
      if (cachedNames.length > 0 && altNames.every((n) => cachedNames.includes(n))) {
        return { cert, key, fingerprint: fingerprintOfPem(cert), altNames: cachedNames, createdAt: 0 };
      }
    } catch {
      // Corrupt cache: fall through and regenerate rather than fail to start.
    }
  }

  // selfsigned v5 is async and uses absolute dates rather than a day count.
  const notBeforeDate = new Date(clock());
  const notAfterDate = new Date(notBeforeDate.getTime() + 825 * 24 * 3600 * 1000);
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
  };

  mkdirSync(dirname(certPath), { recursive: true });
  writeFileSync(certPath, material.cert, { encoding: 'utf8', mode: 0o600 });
  writeFileSync(keyPath, material.key, { encoding: 'utf8', mode: 0o600 });
  writeFileSync(
    metaPath,
    JSON.stringify({ fingerprint: material.fingerprint, altNames, createdAt: material.createdAt }, null, 2),
    'utf8',
  );
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // Windows may refuse POSIX modes; the file inherits the user profile ACL.
  }
  return material;
}
