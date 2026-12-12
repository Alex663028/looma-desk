// Per-request authentication. Even inside an established session every request is
// individually signed and replay-protected, so a captured request cannot be
// replayed to repeat an action (approve a hire twice, send twice, and so on).
import { signBytes, verifyBytes, type PrivateIdentity } from './device-identity.ts';

export class SignatureError extends Error {}

export interface SignedRequest {
  deviceId: string;
  nonce: string;
  /** milliseconds since epoch, produced by the caller's clock */
  issuedAt: number;
  /** canonical request body digest, see digestOf() */
  digest: string;
  signature: string;
}

export interface VerifierOptions {
  clock?: () => number;
  maxSkewMs?: number;
  /** how long a nonce stays burned, must be >= maxSkewMs * 2 */
  nonceRetentionMs?: number;
}

// Canonical string that is signed. Field order is part of the protocol.
export function signingPayload(
  deviceId: string,
  nonce: string,
  issuedAt: number,
  channel: string,
  digest: string,
): string {
  return ['v1', 'request', deviceId, nonce, String(issuedAt), channel, digest].join('\u0000');
}

export function signRequest(
  identity: PrivateIdentity,
  deviceId: string,
  channel: string,
  digest: string,
  clock: () => number = () => Date.now(),
  nonceFactory: () => string = defaultNonce,
): SignedRequest {
  const nonce = nonceFactory();
  const issuedAt = clock();
  const signature = signBytes(identity, signingPayload(deviceId, nonce, issuedAt, channel, digest));
  return { deviceId, nonce, issuedAt, digest, signature };
}

export class RequestVerifier {
  clock: () => number;
  maxSkewMs: number;
  nonceRetentionMs: number;
  seen = new Map<string, number>();

  constructor(options: VerifierOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.maxSkewMs = options.maxSkewMs ?? 120_000;
    this.nonceRetentionMs = options.nonceRetentionMs ?? Math.max(240_000, this.maxSkewMs * 2);
  }

  /**
   * Verifies signature, freshness and nonce uniqueness.
   * Throws SignatureError with a concrete reason; callers must fail closed.
   */
  verify(
    request: SignedRequest,
    channel: string,
    expectedDigest: string,
    publicKeyOf: (deviceId: string) => string | null,
  ): void {
    // These values cross a JSON boundary. TypeScript types do not make a string,
    // null or NaN safe: in particular, arithmetic on a nonnumeric timestamp makes
    // both freshness comparisons false and would bypass the replay window.
    if (!request || typeof request !== 'object') throw new SignatureError('request must be an object');
    if (typeof request.deviceId !== 'string' || request.deviceId.length === 0 || request.deviceId.length > 256) {
      throw new SignatureError('request deviceId is invalid');
    }
    if (typeof request.nonce !== 'string' || request.nonce.length === 0 || request.nonce.length > 256) {
      throw new SignatureError('request nonce is invalid');
    }
    if (!Number.isSafeInteger(request.issuedAt) || request.issuedAt < 0) {
      throw new SignatureError('request issuedAt must be a nonnegative safe integer');
    }
    if (typeof request.digest !== 'string' || request.digest.length === 0 || request.digest.length > 256) {
      throw new SignatureError('request digest is invalid');
    }
    if (typeof request.signature !== 'string' || request.signature.length === 0 || request.signature.length > 256) {
      throw new SignatureError('request signature is invalid');
    }

    const publicKey = publicKeyOf(request.deviceId);
    if (!publicKey) throw new SignatureError('unknown device');

    if (request.digest !== expectedDigest) {
      throw new SignatureError('body digest does not match the signature');
    }
    const now = this.clock();
    const skew = now - request.issuedAt;
    if (skew > this.maxSkewMs) throw new SignatureError('request is too old');
    if (-skew > this.maxSkewMs) throw new SignatureError('request is from the future');

    this.prune();
    const key = `${request.deviceId}\u0000${request.nonce}`;
    if (this.seen.has(key)) throw new SignatureError('request nonce was already used');

    const payload = signingPayload(request.deviceId, request.nonce, request.issuedAt, channel, request.digest);
    if (!verifyBytes(publicKey, payload, request.signature)) {
      throw new SignatureError('request signature is invalid');
    }
    // Burn the nonce only after the signature checks out, so an invalid request
    // cannot pre-consume a nonce a legitimate client was about to use.
    this.seen.set(key, now);
  }

  prune(): void {
    const cutoff = this.clock() - this.nonceRetentionMs;
    for (const [key, at] of this.seen) {
      if (at < cutoff) this.seen.delete(key);
    }
  }

  seenCount(): number {
    return this.seen.size;
  }
}

function defaultNonce(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}
