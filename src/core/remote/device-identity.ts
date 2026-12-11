// Ed25519 device identity. Zero-dependency (node:crypto), no crypto primitives
// written by hand: we only compose the platform primitives.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto';

export interface PublicIdentity {
  /** base64url of the SPKI DER encoding */
  publicKey: string;
  /** short human-comparable fingerprint, e.g. "A1B2-C3D4-E5F6-7890" */
  fingerprint: string;
}

export interface PrivateIdentity extends PublicIdentity {
  /** base64url of the PKCS8 DER encoding. Never leaves the process that owns it. */
  privateKey: string;
  createdAt: number;
}

export class IdentityError extends Error {}

export function exportSpki(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'der' }).toString('base64url');
}

export function importSpki(encoded: string): KeyObject {
  try {
    return createPublicKey({ key: Buffer.from(encoded, 'base64url'), format: 'der', type: 'spki' });
  } catch (e) {
    throw new IdentityError(`invalid public key: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function fingerprintOf(spkiB64: string): string {
  const digest = createHash('sha256').update(Buffer.from(spkiB64, 'base64url')).digest();
  // 8 bytes -> 4 groups of 4 hex chars: readable and comparable on two screens.
  const hex = digest.subarray(0, 8).toString('hex').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export function generateIdentity(clock: () => number = () => Date.now()): PrivateIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = exportSpki(publicKey);
  return {
    publicKey: spki,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    fingerprint: fingerprintOf(spki),
    createdAt: clock(),
  };
}

export function publicOf(identity: PrivateIdentity): PublicIdentity {
  return { publicKey: identity.publicKey, fingerprint: identity.fingerprint };
}

export function signBytes(identity: PrivateIdentity, message: Buffer | string): string {
  const data = typeof message === 'string' ? Buffer.from(message, 'utf8') : message;
  const key = createPrivateKey({
    key: Buffer.from(identity.privateKey, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });
  return sign(null, data, key).toString('base64url');
}

export function verifyBytes(publicKeyB64: string, message: Buffer | string, signatureB64: string): boolean {
  try {
    const data = typeof message === 'string' ? Buffer.from(message, 'utf8') : message;
    const key = importSpki(publicKeyB64);
    return verify(null, data, key, Buffer.from(signatureB64, 'base64url'));
  } catch {
    return false;
  }
}

/** Constant-time comparison for secrets (pairing codes, nonces). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Serializes private identity for local at-rest storage (never sent anywhere). */
export function serializeIdentity(identity: PrivateIdentity): string {
  return JSON.stringify(identity);
}

export function deserializeIdentity(json: string): PrivateIdentity {
  const parsed = JSON.parse(json) as Partial<PrivateIdentity>;
  if (!parsed.publicKey || !parsed.privateKey) throw new IdentityError('identity document is incomplete');
  if (fingerprintOf(parsed.publicKey) !== parsed.fingerprint) {
    throw new IdentityError('identity document fingerprint does not match its public key');
  }
  return {
    publicKey: parsed.publicKey,
    privateKey: parsed.privateKey,
    fingerprint: parsed.fingerprint,
    createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
  };
}
