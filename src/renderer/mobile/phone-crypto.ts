// Browser-side device identity and request signing.
//
// The phone must hold its own Ed25519 key and sign every request, so this uses
// WebCrypto. `phone-storage.ts` persists the non-extractable CryptoKey in IndexedDB
// so a page refresh does not mint a new device identity. Exporting the private key
// as text is deliberately not supported.
//
// The wire format matches src/core/remote/device-identity.ts exactly: base64url of
// the PKCS8 / SPKI DER encodings, and raw Ed25519 signatures.

export interface BrowserIdentity {
  /** base64url SPKI DER */
  publicKey: string;
  /** CryptoKey for signing; never exported */
  privateKey: CryptoKey;
  /** human-readable fingerprint */
  fingerprint: string;
}

export class PhoneCryptoError extends Error {}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

const ED25519_SPKI_PREFIX = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

/** Exact wire form accepted by the desktop: canonical base64url of Ed25519 SPKI DER. */
export function isEd25519PublicKey(encoded: string): boolean {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(encoded)) return false;
  const der = fromBase64Url(encoded);
  if (der.length !== 44 || toBase64Url(der) !== encoded) return false;
  return ED25519_SPKI_PREFIX.every((byte, index) => der[index] === byte);
}

export function isEd25519Available(): boolean {
  return typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.subtle !== 'undefined';
}

export async function createIdentity(): Promise<BrowserIdentity> {
  if (!isEd25519Available()) throw new PhoneCryptoError('WebCrypto is unavailable in this browser');
  let pair: CryptoKeyPair;
  try {
    pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  } catch (e) {
    throw new PhoneCryptoError(
      `this browser cannot generate Ed25519 keys: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const publicKey = toBase64Url(spki);
  return { publicKey, privateKey: pair.privateKey, fingerprint: await fingerprintOf(publicKey) };
}

/** Matches the desktop's fingerprint format: 4 groups of 4 hex chars. */
export async function fingerprintOf(publicKeyB64Url: string): Promise<string> {
  if (!isEd25519PublicKey(publicKeyB64Url)) throw new PhoneCryptoError('public key must be a canonical Ed25519 SPKI key');
  const der = fromBase64Url(publicKeyB64Url);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
  const hex = [...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export async function signBytes(identity: BrowserIdentity, message: string): Promise<string> {
  const data = new TextEncoder().encode(message);
  const signature = await crypto.subtle.sign({ name: 'Ed25519' }, identity.privateKey, data);
  return toBase64Url(new Uint8Array(signature));
}

export async function verifyBytes(publicKeyB64Url: string, message: string, signatureB64Url: string): Promise<boolean> {
  try {
    if (!isEd25519PublicKey(publicKeyB64Url)) return false;
    const key = await crypto.subtle.importKey(
      'spki',
      fromBase64Url(publicKeyB64Url),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      fromBase64Url(signatureB64Url),
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

// --- protocol transcripts (must match src/core/remote/handshake.ts) ---------

export function clientChallengeTranscript(
  clientNonce: string,
  serverNonce: string,
  clientPublicKey: string,
  serverPublicKey: string,
): string {
  return ['v1', 'server-proof', clientNonce, serverNonce, clientPublicKey, serverPublicKey].join('\u0000');
}

export function clientProofTranscript(
  serverNonce: string,
  clientNonce: string,
  serverPublicKey: string,
  clientPublicKey: string,
): string {
  return ['v1', 'client-proof', serverNonce, clientNonce, serverPublicKey, clientPublicKey].join('\u0000');
}

export function signingPayload(
  deviceId: string,
  nonce: string,
  issuedAt: number,
  channel: string,
  digest: string,
): string {
  return ['v1', 'request', deviceId, nonce, String(issuedAt), channel, digest].join('\u0000');
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

/** SHA-256 of the canonical `{channel, payload}` JSON, base64url. */
export async function requestDigest(channel: string, payload: unknown): Promise<string> {
  const canonical = JSON.stringify({ channel, payload: payload ?? null });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return toBase64Url(new Uint8Array(digest));
}

export { toBase64Url, fromBase64Url };

