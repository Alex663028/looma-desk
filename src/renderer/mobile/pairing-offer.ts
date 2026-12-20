// Reads the pairing offer carried in the QR URL fragment.
//
// The desktop prints the offer (URL, server key, short code) on its own screen and
// QR. The phone must use that out-of-band copy as the trust anchor, not the identity
// document served by whatever TLS endpoint it happened to reach. A fragment is never
// sent to a server, so the short code also stays out of access logs.
import { fingerprintOf, isEd25519PublicKey } from './phone-crypto.ts';

export interface MobilePairingOffer {
  serverKey: string;
  fingerprint: string;
  url: string;
  code: string;
  expiresAt: number;
}

function decodeBase64Url(text: string): string {
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)));
}

/**
 * Parses `#offer=<base64url(JSON)>`, verifies its self-consistency and that it
 * points at this page's origin. Returns null when the URL carries no offer.
 */
export async function readPairingOffer(
  hash: string = typeof location !== 'undefined' ? location.hash : '',
  origin: string = typeof location !== 'undefined' ? location.origin : '',
  now: number = Date.now(),
): Promise<MobilePairingOffer | null> {
  if (!hash.includes('offer=')) return null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const encoded = params.get('offer');
  if (!encoded) throw new Error('pairing offer is empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeBase64Url(encoded));
  } catch {
    throw new Error('pairing offer is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('pairing offer must be an object');
  }
  const offer = parsed as Partial<MobilePairingOffer> & { v?: unknown };
  if (offer.v !== 1) throw new Error('unsupported pairing offer version');
  if (typeof offer.url !== 'string' || typeof offer.serverKey !== 'string'
    || typeof offer.fingerprint !== 'string' || typeof offer.code !== 'string'
    || typeof offer.expiresAt !== 'number' || !Number.isFinite(offer.expiresAt)) {
    throw new Error('pairing offer is incomplete');
  }
  if (!isEd25519PublicKey(offer.serverKey)) throw new Error('pairing offer carries an invalid server key');
  if (await fingerprintOf(offer.serverKey) !== offer.fingerprint) {
    throw new Error('pairing offer fingerprint does not match its server key');
  }
  if (now > offer.expiresAt) throw new Error('pairing offer has expired');
  if (origin) {
    try {
      if (new URL(offer.url).origin !== origin) throw new Error('pairing offer points at a different origin');
    } catch (error) {
      if (error instanceof Error && error.message.includes('different origin')) throw error;
      throw new Error('pairing offer URL is invalid');
    }
  }
  return {
    url: offer.url,
    serverKey: offer.serverKey,
    fingerprint: offer.fingerprint,
    code: offer.code,
    expiresAt: offer.expiresAt,
  };
}
