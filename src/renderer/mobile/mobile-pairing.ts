import type { RemoteCapability } from '../../contracts/domain.ts';
import { parseRemoteCapabilities } from '../../core/remote/remote-capabilities.ts';
import { t } from '../view-model/i18n.ts';
import {
  clientChallengeTranscript,
  clientProofTranscript,
  fingerprintOf,
  randomToken,
  signBytes,
  verifyBytes,
  type BrowserIdentity,
} from './phone-crypto.ts';

/** The computer's public identity. The phone pins this for the life of the pairing. */
export interface ServerIdentity {
  publicKey: string;
  fingerprint: string;
}

export interface MobileSession {
  deviceId: string;
  token: string;
  expiresAt: number;
  /** Capabilities asserted by the authenticated host at handshake time. */
  capabilities: RemoteCapability[];
  /** The computer key pinned at pairing; every later handshake must match it. */
  serverPublicKey: string;
  serverFingerprint: string;
}

export interface PairMobileOptions {
  identity: BrowserIdentity;
  code: string;
  label: string;
  /**
   * Public key shown to the person before pairing. When supplied, a substituted
   * identity between the display step and the handshake is refused instead of
   * silently trusted.
   */
  expectedServerKey?: string;
  /** Same-origin by default; tests and alternate hosts can provide an absolute base. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface HandshakeOptions {
  identity: BrowserIdentity;
  /** The device id minted by a previous successful pairing. */
  deviceId: string;
  /** The server key pinned at pairing time. */
  serverPublicKey: string;
  /** Same-origin by default; tests and alternate hosts can provide an absolute base. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface IdentityBody {
  identity?: { publicKey?: string; fingerprint?: string };
  error?: string;
}

interface PairBody {
  deviceId?: string;
  error?: string;
}

interface HelloBody {
  handle?: string;
  challenge?: { serverPublicKey: string; serverNonce: string; serverSignature: string };
  error?: string;
}

export interface ProofBody {
  deviceId?: string;
  sessionToken?: string;
  expiresInMs?: number;
  capabilities?: unknown;
  error?: string;
}

/**
 * Stable classification for recovery decisions. The UI must not parse translated
 * prose (or an English-only regex) to decide whether a pinned identity is unsafe.
 */
export type MobileProtocolErrorCode =
  | 'identity-read'
  | 'identity-key'
  | 'identity-missing'
  | 'identity-fingerprint'
  | 'identity-changed'
  | 'pairing-refused'
  | 'handshake-refused'
  | 'identity-changed-mid'
  | 'identity-proof'
  | 'phone-rejected'
  | 'device-mismatch'
  | 'session-lifetime';

const ERROR_KEYS: Record<MobileProtocolErrorCode, string> = {
  'identity-read': 'mobile.error.identityRead',
  'identity-key': 'mobile.error.identityKey',
  'identity-missing': 'mobile.error.identityMissing',
  'identity-fingerprint': 'mobile.error.identityFingerprint',
  'identity-changed': 'mobile.error.identityChanged',
  'pairing-refused': 'mobile.error.pairingRefused',
  'handshake-refused': 'mobile.error.handshakeRefused',
  'identity-changed-mid': 'mobile.error.identityChangedMid',
  'identity-proof': 'mobile.error.identityProof',
  'phone-rejected': 'mobile.error.phoneRejected',
  'device-mismatch': 'mobile.error.deviceMismatch',
  'session-lifetime': 'mobile.error.sessionLifetime',
};

export class MobileProtocolError extends Error {
  readonly code: MobileProtocolErrorCode;
  readonly phase: 'pairing' | 'handshake';

  constructor(
    code: MobileProtocolErrorCode,
    phase: 'pairing' | 'handshake' = 'pairing',
    detail?: string,
  ) {
    super(detail ?? t(ERROR_KEYS[code], {
      phase: t(phase === 'pairing' ? 'mobile.phase.pairing' : 'mobile.phase.handshake'),
    }));
    this.name = 'MobileProtocolError';
    this.code = code;
    this.phase = phase;
  }
}

/** Only these failures invalidate the displayed pin; network/refusal errors do not. */
export function isMobileIdentityError(error: unknown): boolean {
  return error instanceof MobileProtocolError && (
    error.code === 'identity-key'
    || error.code === 'identity-missing'
    || error.code === 'identity-fingerprint'
    || error.code === 'identity-changed'
    || error.code === 'identity-changed-mid'
    || error.code === 'identity-proof'
  );
}

/**
 * Reads the computer identity for display and pinning.
 *
 * The key is checked against its own fingerprint. This proves the response is
 * internally consistent; it does not prove it came from the intended computer.
 * That last step is the human fingerprint comparison, which is why the pairing
 * screen shows this value before the person presses Pair.
 */
export async function fetchServerIdentity(options: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  expectedServerKey?: string;
  phase?: 'pairing' | 'handshake';
} = {}): Promise<ServerIdentity> {
  const phase = options.phase ?? 'pairing';
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const res = await fetchImpl(`${baseUrl}/identity`, { cache: 'no-store' });
  const body = await readJson<IdentityBody>(res, 'identity-read', phase);
  const publicKey = body.identity?.publicKey;
  const fingerprint = body.identity?.fingerprint;
  if (!res.ok || typeof publicKey !== 'string' || publicKey.length === 0
    || typeof fingerprint !== 'string' || fingerprint.length === 0) {
    throw new MobileProtocolError('identity-missing', phase, body.error || undefined);
  }
  let actualFingerprint: string;
  try {
    actualFingerprint = await fingerprintOf(publicKey);
  } catch {
    // A malformed key is an identity failure too. Leaving it as a raw crypto error
    // would bypass the typed recovery decision in the UI.
    throw new MobileProtocolError('identity-key', phase);
  }
  if (actualFingerprint !== fingerprint) {
    throw new MobileProtocolError('identity-fingerprint', phase);
  }
  if (options.expectedServerKey && publicKey !== options.expectedServerKey) {
    throw new MobileProtocolError('identity-changed', phase);
  }
  return { publicKey, fingerprint };
}

/**
 * Re-runs the mutual handshake for an already-paired device, minting a fresh
 * session token and capability snapshot. The server key is mandatory: a new
 * identity at the same URL must not be accepted just because it can sign its own
 * challenge.
 */
export async function handshakeMobile(options: HandshakeOptions): Promise<MobileSession> {
  const server = await fetchServerIdentity({
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
    expectedServerKey: options.serverPublicKey,
    phase: 'handshake',
  });
  return completeHandshake({
    identity: options.identity,
    server,
    expectedDeviceId: options.deviceId,
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
    now: options.now,
    phase: 'handshake',
  });
}

/**
 * Runs the browser side of pairing as one self-contained operation.
 *
 * The returned session includes the server key and fingerprint, so every later
 * handshake can prove it is still talking to the computer that was paired.
 */
export async function pairMobile(options: PairMobileOptions): Promise<MobileSession> {
  const server = await fetchServerIdentity({
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
    expectedServerKey: options.expectedServerKey,
  });
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const url = (path: string): string => `${baseUrl}${path}`;

  const pairRes = await fetchImpl(url('/pair'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: options.code.trim(),
      label: options.label.trim(),
      publicKey: options.identity.publicKey,
    }),
  });
  const pairBody = await readJson<PairBody>(pairRes, 'pairing-refused');
  if (!pairRes.ok || !pairBody.deviceId) {
    throw new MobileProtocolError('pairing-refused', 'pairing', pairBody.error || undefined);
  }

  return completeHandshake({
    identity: options.identity,
    server,
    expectedDeviceId: pairBody.deviceId,
    baseUrl: options.baseUrl,
    fetchImpl: options.fetchImpl,
    now: options.now,
    phase: 'pairing',
  });
}

async function completeHandshake(input: {
  identity: BrowserIdentity;
  server: ServerIdentity;
  expectedDeviceId: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  phase: 'pairing' | 'handshake';
}): Promise<MobileSession> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => Date.now());
  const baseUrl = (input.baseUrl ?? '').replace(/\/+$/, '');
  const url = (path: string): string => `${baseUrl}${path}`;

  const clientNonce = randomToken(32);
  const helloRes = await fetchImpl(url('/handshake/hello'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientPublicKey: input.identity.publicKey, clientNonce }),
  });
  const helloBody = await readJson<HelloBody>(helloRes, 'handshake-refused');
  const challenge = helloBody.challenge;
  if (!helloRes.ok || !helloBody.handle || !challenge) {
    throw new MobileProtocolError('handshake-refused', input.phase, helloBody.error || undefined);
  }
  if (challenge.serverPublicKey !== input.server.publicKey) {
    throw new MobileProtocolError('identity-changed-mid', input.phase);
  }
  const challengeTranscript = clientChallengeTranscript(
    clientNonce,
    challenge.serverNonce,
    input.identity.publicKey,
    challenge.serverPublicKey,
  );
  if (!await verifyBytes(challenge.serverPublicKey, challengeTranscript, challenge.serverSignature)) {
    throw new MobileProtocolError('identity-proof', input.phase);
  }

  const proofTranscript = clientProofTranscript(
    challenge.serverNonce,
    clientNonce,
    challenge.serverPublicKey,
    input.identity.publicKey,
  );
  const proof = await signBytes(input.identity, proofTranscript);
  const proofRes = await fetchImpl(url('/handshake/proof'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: helloBody.handle, clientSignature: proof }),
  });
  const proofBody = await readJson<ProofBody>(proofRes, 'phone-rejected');
  if (!proofRes.ok || typeof proofBody.sessionToken !== 'string' || proofBody.sessionToken.length === 0
    || typeof proofBody.deviceId !== 'string' || proofBody.deviceId.length === 0) {
    throw new MobileProtocolError('phone-rejected', input.phase, proofBody.error || undefined);
  }
  if (proofBody.deviceId !== input.expectedDeviceId) {
    throw new MobileProtocolError('device-mismatch', input.phase);
  }

  const expiresInMs = proofBody.expiresInMs;
  const issuedAt = now();
  if (typeof expiresInMs !== 'number' || !Number.isSafeInteger(expiresInMs) || expiresInMs <= 0
    || !Number.isSafeInteger(issuedAt) || issuedAt < 0 || !Number.isSafeInteger(issuedAt + expiresInMs)) {
    throw new MobileProtocolError('session-lifetime', input.phase);
  }

  return {
    deviceId: proofBody.deviceId,
    token: proofBody.sessionToken,
    expiresAt: issuedAt + expiresInMs,
    capabilities: parseRemoteCapabilities(proofBody.capabilities),
    serverPublicKey: input.server.publicKey,
    serverFingerprint: input.server.fingerprint,
  };
}

async function readJson<T>(
  res: Response,
  fallback: MobileProtocolErrorCode,
  phase: 'pairing' | 'handshake' = 'pairing',
): Promise<T> {
  try {
    const body = await res.json() as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new MobileProtocolError(fallback, phase);
    }
    return body as T;
  } catch (error) {
    if (error instanceof MobileProtocolError) throw error;
    throw new MobileProtocolError(fallback, phase);
  }
}
