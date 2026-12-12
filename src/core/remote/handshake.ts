// Mutual challenge-response. Both sides prove possession of their device key, so
// neither a stolen pairing code nor a passive eavesdropper is enough to connect.
//
// Flow (three messages, no round-trip waste):
//   client -> server  hello    { clientPublicKey, clientNonce }
//   server -> client  challenge{ serverNonce, serverPublicKey, serverSignature over (clientNonce|serverNonce|clientKey|serverKey) }
//   client -> server  proof    { clientSignature over (serverNonce|clientNonce|serverKey|clientKey) }
//
// The server verifies the client signature before minting a session token.
import {
  isEd25519PublicKey, randomToken, safeEqual, signBytes, verifyBytes, type PrivateIdentity,
} from './device-identity.ts';

export class HandshakeError extends Error {}

export interface HelloMessage {
  clientPublicKey: string;
  clientNonce: string;
}

export interface ChallengeMessage {
  serverPublicKey: string;
  serverNonce: string;
  serverSignature: string;
}

export interface ProofMessage {
  clientSignature: string;
}

const MAX_NONCE_AGE_MS = 60_000;

/**
 * Pending challenges are cheap for a caller and cost the server a signature each.
 * The endpoint is unauthenticated by necessity, so it is also the one place a peer
 * can make the process do unbounded work; this cap bounds it.
 */
export const MAX_PENDING_HANDSHAKES = 128;

// Canonical transcript: fixed field order and separator so both sides hash the
// exact same bytes. Ordering is deliberate and documented here, not implicit.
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

export interface PendingHandshake {
  clientPublicKey: string;
  clientNonce: string;
  serverNonce: string;
  createdAt: number;
  completed: boolean;
}

/**
 * Server side of the handshake. Stateful and single-use per client attempt.
 */
export class ServerHandshake {
  identity: PrivateIdentity;
  clock: () => number;
  issuesTtlMs: number;
  pending = new Map<string, PendingHandshake>();

  constructor(identity: PrivateIdentity, clock: () => number = () => Date.now(), issuesTtlMs = MAX_NONCE_AGE_MS) {
    this.identity = identity;
    this.clock = clock;
    this.issuesTtlMs = ttlSanity(issuesTtlMs);
  }

  /** Step 1: accept the client hello, answer with our own challenge. */
  acceptHello(hello: HelloMessage): { challenge: ChallengeMessage; handle: string } {
    if (!hello || typeof hello.clientPublicKey !== 'string' || typeof hello.clientNonce !== 'string') {
      throw new HandshakeError('hello requires clientPublicKey and clientNonce');
    }
    if (!isEd25519PublicKey(hello.clientPublicKey)) {
      throw new HandshakeError('clientPublicKey must be a canonical Ed25519 SPKI key');
    }
    if (hello.clientNonce.length < 16 || hello.clientNonce.length > 256) {
      throw new HandshakeError('clientNonce must be between 16 and 256 characters');
    }

    // Drop expired entries first, so a burst of legitimate retries is not punished
    // for state that was already dead.
    this.prune();
    if (this.pending.size >= MAX_PENDING_HANDSHAKES) {
      throw new HandshakeError('too many pending handshakes; retry shortly');
    }

    const serverNonce = randomToken(32);
    const transcript = clientChallengeTranscript(
      hello.clientNonce, serverNonce, hello.clientPublicKey, this.identity.publicKey,
    );
    const serverSignature = signBytes(this.identity, transcript);

    const handle = randomToken(16);
    this.pending.set(handle, {
      clientPublicKey: hello.clientPublicKey,
      clientNonce: hello.clientNonce,
      serverNonce,
      createdAt: this.clock(),
      completed: false,
    });
    this.prune();
    return {
      handle,
      challenge: {
        serverPublicKey: this.identity.publicKey,
        serverNonce,
        serverSignature,
      },
    };
  }

  /** Step 2: verify the client's proof. Returns the verified client public key. */
  verifyProof(handle: string, proof: ProofMessage): { clientPublicKey: string } {
    const state = this.pending.get(handle);
    if (!state) throw new HandshakeError('unknown or expired handshake');
    // A proof is a one-shot capability. Consume it before validation so a failed
    // attempt cannot be retried with different signatures until the challenge expires.
    this.pending.delete(handle);
    if (state.completed) throw new HandshakeError('handshake already completed');
    if (this.clock() - state.createdAt > this.issuesTtlMs) {
      throw new HandshakeError('handshake expired');
    }
    if (!proof || typeof proof.clientSignature !== 'string'
      || proof.clientSignature.length === 0 || proof.clientSignature.length > 256) {
      throw new HandshakeError('client proof signature is invalid');
    }
    const transcript = clientProofTranscript(
      state.serverNonce, state.clientNonce, this.identity.publicKey, state.clientPublicKey,
    );
    if (!verifyBytes(state.clientPublicKey, transcript, proof.clientSignature)) {
      throw new HandshakeError('client proof signature is invalid');
    }
    state.completed = true;
    return { clientPublicKey: state.clientPublicKey };
  }

  /** Pending handshakes expire; a stale handle must never be reusable. */
  prune(): void {
    const cutoff = this.clock() - this.issuesTtlMs;
    for (const [handle, state] of this.pending) {
      if (state.createdAt < cutoff) this.pending.delete(handle);
    }
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

/** Client side: pure functions so a phone client can implement the same steps. */
export function buildHello(clientPublicKey: string): HelloMessage {
  return { clientPublicKey, clientNonce: randomToken(32) };
}

export function verifyServerChallenge(
  clientNonce: string,
  clientPublicKey: string,
  challenge: ChallengeMessage,
  expectedServerKey: string | null,
): ChallengeMessage {
  if (expectedServerKey !== null && !safeEqual(challenge.serverPublicKey, expectedServerKey)) {
    // Reject a substituted server key before checking the signature.
    throw new HandshakeError('server public key does not match the paired computer');
  }
  const transcript = clientChallengeTranscript(
    clientNonce, challenge.serverNonce, clientPublicKey, challenge.serverPublicKey,
  );
  if (!verifyBytes(challenge.serverPublicKey, transcript, challenge.serverSignature)) {
    throw new HandshakeError('server challenge signature is invalid');
  }
  return challenge;
}

export function buildProof(
  clientIdentity: PrivateIdentity,
  clientNonce: string,
  challenge: ChallengeMessage,
): ProofMessage {
  const transcript = clientProofTranscript(
    challenge.serverNonce, clientNonce, challenge.serverPublicKey, clientIdentity.publicKey,
  );
  return { clientSignature: signBytes(clientIdentity, transcript) };
}

function ttlSanity(ttl: number): number {
  if (!Number.isFinite(ttl) || ttl <= 0) throw new HandshakeError('handshake TTL must be positive');
  return Math.min(ttl, 5 * 60_000);
}
