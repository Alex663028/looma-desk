// Phone-side protocol client. Pure logic with an injected fetch, so the exact code
// the mobile UI runs is testable in Node against the real gateway.
import {
  buildHello,
  buildProof,
  verifyServerChallenge,
  type ChallengeMessage,
} from './handshake.ts';
import { signRequest, type SignedRequest } from './signed-request.ts';
import { generateIdentity, fingerprintOf, type PrivateIdentity } from './device-identity.ts';
import { parseRemoteCapabilities } from './remote-capabilities.ts';
import type { RemoteCapability } from '../../contracts/domain.ts';
import { createHash } from 'node:crypto';

export interface PhoneClientOptions {
  serverUrl: string;
  fetchImpl?: typeof fetch;
  clock?: () => number;
  identity?: PrivateIdentity;
}

export interface PairResult {
  deviceId: string;
}

export interface SessionState {
  deviceId: string;
  sessionToken: string;
  expiresAt: number;
  /** Capabilities asserted by the authenticated host at handshake time. */
  capabilities: RemoteCapability[];
}

export class PhoneClientError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export class PhoneClient {
  serverUrl: string;
  fetchImpl: typeof fetch;
  clock: () => number;
  identity: PrivateIdentity;
  session: SessionState | null = null;
  /** pinned during pairing; the phone refuses to talk to a different computer */
  pinnedServerKey: string | null = null;
  pinnedFingerprint: string | null = null;
  /** Device id returned by the last successful pairing. */
  pairedDeviceId: string | null = null;

  constructor(options: PhoneClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock ?? (() => Date.now());
    this.identity = options.identity ?? generateIdentity(this.clock);
  }

  /** Reads and verifies the computer's public identity before pairing or pinning it. */
  async fetchIdentity(): Promise<{ publicKey: string; fingerprint: string }> {
    const res = await this.fetchImpl(`${this.serverUrl}/identity`);
    const body = await readPhoneJson<{
      identity?: { publicKey?: unknown; fingerprint?: unknown };
      error?: unknown;
    }>(res, 'cannot read the computer identity');
    const publicKey = body.identity?.publicKey;
    const fingerprint = body.identity?.fingerprint;
    if (!res.ok || typeof publicKey !== 'string' || publicKey.length === 0
      || typeof fingerprint !== 'string' || fingerprint.length === 0) {
      throw new PhoneClientError(readError(body.error) ?? 'cannot read the computer identity', res.status);
    }
    // Never display, pin, or pair with an identity that does not match its own key.
    let computed: string;
    try {
      computed = fingerprintOf(publicKey);
    } catch {
      throw new PhoneClientError('the computer presented an invalid public key', res.status);
    }
    if (computed !== fingerprint) {
      throw new PhoneClientError('the computer identity fingerprint does not match its key', res.status);
    }
    return { publicKey, fingerprint };
  }

  /**
   * Pairs this phone with the computer. The pairing code is relayed by the person
   * (typed or scanned); the phone keeps its private key locally.
   */
  async pair(code: string, label: string): Promise<PairResult> {
    const identity = await this.fetchIdentity();
    if (this.pinnedServerKey !== null && this.pinnedServerKey !== identity.publicKey) {
      throw new PhoneClientError('the computer identity changed since pairing');
    }

    const res = await this.fetchImpl(`${this.serverUrl}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code.trim(), label: label.trim(), publicKey: this.identity.publicKey }),
    });
    const body = await readPhoneJson<{ deviceId?: unknown; error?: unknown }>(res, 'pairing was refused');
    const deviceId = body.deviceId;
    if (!res.ok || typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new PhoneClientError(readError(body.error) ?? 'pairing was refused', res.status);
    }
    // A failed or incomplete pair must not replace a previously trusted pin.
    this.pinnedServerKey = identity.publicKey;
    this.pinnedFingerprint = identity.fingerprint;
    this.pairedDeviceId = deviceId;
    return { deviceId };
  }

  /** Mutual challenge-response. Establishes a session token. */
  async openSession(): Promise<SessionState> {
    if (!this.pinnedServerKey || !this.pairedDeviceId) {
      throw new PhoneClientError('not paired; complete pairing first', 403);
    }
    const hello = buildHello(this.identity.publicKey);
    const helloRes = await this.fetchImpl(`${this.serverUrl}/handshake/hello`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(hello),
    });
    const helloBody = await readPhoneJson<{
      handle?: unknown; challenge?: ChallengeMessage; error?: unknown;
    }>(helloRes, 'handshake was refused');
    if (!helloRes.ok || typeof helloBody.handle !== 'string' || helloBody.handle.length === 0
      || !helloBody.challenge) {
      throw new PhoneClientError(readError(helloBody.error) ?? 'handshake was refused', helloRes.status);
    }

    // Refuse a substituted server key before trusting the signature.
    const challenge = verifyServerChallenge(
      hello.clientNonce,
      this.identity.publicKey,
      helloBody.challenge,
      this.pinnedServerKey,
    );

    const proof = buildProof(this.identity, hello.clientNonce, challenge);
    const proofRes = await this.fetchImpl(`${this.serverUrl}/handshake/proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: helloBody.handle, clientSignature: proof.clientSignature }),
    });
    const proofBody = await readPhoneJson<{
      deviceId?: unknown; sessionToken?: unknown; expiresInMs?: unknown; capabilities?: unknown; error?: unknown;
    }>(proofRes, 'handshake proof was rejected');
    if (!proofRes.ok || typeof proofBody.sessionToken !== 'string' || proofBody.sessionToken.length === 0
      || typeof proofBody.deviceId !== 'string' || proofBody.deviceId.length === 0) {
      throw new PhoneClientError(readError(proofBody.error) ?? 'handshake proof was rejected', proofRes.status);
    }
    if (proofBody.deviceId !== this.pairedDeviceId) {
      throw new PhoneClientError('the computer proved a different device identity', proofRes.status);
    }
    const expiresInMs = proofBody.expiresInMs;
    const issuedAt = this.clock();
    if (typeof expiresInMs !== 'number' || !Number.isSafeInteger(expiresInMs) || expiresInMs <= 0
      || !Number.isSafeInteger(issuedAt) || issuedAt < 0 || !Number.isSafeInteger(issuedAt + expiresInMs)) {
      throw new PhoneClientError('the computer returned an invalid session lifetime', proofRes.status);
    }

    this.session = {
      deviceId: proofBody.deviceId,
      sessionToken: proofBody.sessionToken,
      expiresAt: issuedAt + expiresInMs,
      capabilities: parseRemoteCapabilities(proofBody.capabilities),
    };
    return this.session;
  }

  /** Sends one signed request. Unknown outcomes are never retried automatically. */
  async invoke(channel: string, payload: unknown): Promise<{ result: unknown; auditId?: string }> {
    const session = this.session;
    if (!session) throw new PhoneClientError('no session; call openSession first');
    if (this.clock() >= session.expiresAt) {
      this.session = null;
      throw new PhoneClientError('session expired; call openSession first', 401);
    }
    const digest = requestDigest(channel, payload);
    const signed: SignedRequest = signRequest(
      this.identity,
      session.deviceId,
      channel,
      digest,
      this.clock,
    );
    const res = await this.fetchImpl(`${this.serverUrl}/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-session-token': session.sessionToken,
      },
      body: JSON.stringify({ channel, payload, request: signed }),
    });
    const body = await readPhoneJson<{ result?: unknown; error?: unknown; auditId?: unknown }>(
      res, 'request refused',
    );
    if (!res.ok) {
      const error = new PhoneClientError(readError(body.error) ?? `request refused (${res.status})`, res.status);
      // A server-confirmed rejection needs no blind retry. Network failures have no
      // response and therefore leave the session alone for an explicit decision.
      if (res.status === 401) this.session = null;
      throw error;
    }
    return { result: body.result, auditId: typeof body.auditId === 'string' ? body.auditId : undefined };
  }

  close(): void {
    this.session = null;
  }
}

async function readPhoneJson<T>(res: Response, fallback: string): Promise<T> {
  try {
    const body = await res.json() as unknown;
    // Valid JSON is not necessarily a protocol object. Reject primitives, arrays
    // and null before callers access fields such as `identity` or `deviceId`.
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new PhoneClientError(fallback, res.status);
    }
    return body as T;
  } catch (error) {
    if (error instanceof PhoneClientError) throw error;
    throw new PhoneClientError(fallback, res.status);
  }
}

function readError(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Must match the server's digest exactly. */
export function requestDigest(channel: string, payload: unknown): string {
  const canonical = JSON.stringify({ channel, payload: payload ?? null });
  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}
