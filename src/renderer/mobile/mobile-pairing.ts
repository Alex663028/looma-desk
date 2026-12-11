import type { RemoteCapability } from '../../contracts/domain.ts';
import { parseRemoteCapabilities } from '../../core/remote/remote-capabilities.ts';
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

interface ProofBody {
  deviceId?: string;
  sessionToken?: string;
  expiresInMs?: number;
  capabilities?: unknown;
  error?: string;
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
} = {}): Promise<ServerIdentity> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const res = await fetchImpl(`${baseUrl}/identity`, { cache: 'no-store' });
  const body = await readJson<IdentityBody>(res, 'cannot read the computer identity');
  const publicKey = body.identity?.publicKey;
  const fingerprint = body.identity?.fingerprint;
  if (!res.ok || typeof publicKey !== 'string' || publicKey.length === 0
    || typeof fingerprint !== 'string' || fingerprint.length === 0) {
    throw new Error(body.error ?? 'the computer did not present an identity');
  }
  if (await fingerprintOf(publicKey) !== fingerprint) {
    throw new Error('the computer identity fingerprint does not match its key');
  }
  if (options.expectedServerKey && publicKey !== options.expectedServerKey) {
    throw new Error('the computer identity changed since pairing');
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
  const pairBody = await readJson<PairBody>(pairRes, 'pairing was refused');
  if (!pairRes.ok || !pairBody.deviceId) {
    throw new Error(pairBody.error ?? 'pairing was refused');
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
  const helloBody = await readJson<HelloBody>(helloRes, 'handshake refused');
  const challenge = helloBody.challenge;
  if (!helloRes.ok || !helloBody.handle || !challenge) {
    throw new Error(helloBody.error ?? 'handshake refused');
  }
  if (challenge.serverPublicKey !== input.server.publicKey) {
    throw new Error(`the computer identity changed mid-${input.phase}`);
  }
  const challengeTranscript = clientChallengeTranscript(
    clientNonce,
    challenge.serverNonce,
    input.identity.publicKey,
    challenge.serverPublicKey,
  );
  if (!await verifyBytes(challenge.serverPublicKey, challengeTranscript, challenge.serverSignature)) {
    throw new Error('the computer failed to prove its identity');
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
  const proofBody = await readJson<ProofBody>(proofRes, 'the computer rejected this phone');
  if (!proofRes.ok || typeof proofBody.sessionToken !== 'string' || proofBody.sessionToken.length === 0
    || typeof proofBody.deviceId !== 'string' || proofBody.deviceId.length === 0) {
    throw new Error(proofBody.error ?? 'the computer rejected this phone');
  }
  if (proofBody.deviceId !== input.expectedDeviceId) {
    throw new Error('the computer proved a different device identity');
  }

  const expiresInMs = proofBody.expiresInMs;
  if (expiresInMs !== undefined && (!Number.isSafeInteger(expiresInMs) || expiresInMs <= 0)) {
    throw new Error('the computer returned an invalid session lifetime');
  }

  return {
    deviceId: proofBody.deviceId,
    token: proofBody.sessionToken,
    expiresAt: now() + (expiresInMs ?? 0),
    capabilities: parseRemoteCapabilities(proofBody.capabilities),
    serverPublicKey: input.server.publicKey,
    serverFingerprint: input.server.fingerprint,
  };
}

async function readJson<T>(res: Response, fallback: string): Promise<T> {
  try {
    return await res.json() as T;
  } catch {
    throw new Error(fallback);
  }
}
