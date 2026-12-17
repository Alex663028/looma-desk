import { constantTimeEqual, newId } from '../util.ts';
import { randomInt } from 'node:crypto';

export interface PairingChallenge {
  id: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  /** failed attempts against this code; a code dies rather than being ground down */
  attempts?: number;
}

/** Codes are 40 bits, but a burned code is cheaper than one an attacker keeps trying. */
export const MAX_PAIRING_ATTEMPTS = 10;

export interface PairingConfig {
  clock?: () => number;
  ttlMs?: number;
  codeFactory?: () => string;
}

export class PairingError extends Error {}

// Short-lived, single-use pairing material. Real key exchange arrives with the
// TLS gateway in M4; this module owns the lifecycle and validation rules.
export class PairingService {
  challenges = new Map<string, PairingChallenge>();
  active: PairingChallenge | null = null;
  clock: () => number;
  ttlMs: number;
  codeFactory: () => string;

  constructor(config: PairingConfig = {}) {
    this.clock = config.clock ?? (() => Date.now());
    this.ttlMs = config.ttlMs ?? 120_000;
    this.codeFactory = config.codeFactory ?? defaultCodeFactory;
  }

  start(): PairingChallenge {
    const ts = this.clock();
    // Each start replaces the one active code. Without pruning, the map kept every
    // code ever issued (used, expired or superseded) for the life of the process.
    for (const [id, existing] of this.challenges) {
      if (existing.used || ts > existing.expiresAt || existing.id === this.active?.id) {
        this.challenges.delete(id);
      }
    }
    const challenge: PairingChallenge = {
      id: newId('pair'),
      code: this.codeFactory(),
      createdAt: ts,
      expiresAt: ts + this.ttlMs,
      used: false,
    };
    this.challenges.set(challenge.id, challenge);
    this.active = challenge;
    return challenge;
  }

  verify(presentedCode: string): { ok: boolean; reason: string; challenge?: PairingChallenge } {
    const c = this.active;
    if (!c) return { ok: false, reason: 'no pairing in progress' };
    if (c.used) return { ok: false, reason: 'pairing code already used' };
    if (this.clock() > c.expiresAt) {
      this.active = null;
      return { ok: false, reason: 'pairing code expired' };
    }
    if ((c.attempts ?? 0) >= MAX_PAIRING_ATTEMPTS) {
      // The code is dead; a person who mistyped ten times asks for a new one.
      this.active = null;
      return { ok: false, reason: 'pairing code invalidated after too many attempts' };
    }
    if (!constantTimeEqual(c.code, presentedCode.trim())) {
      c.attempts = (c.attempts ?? 0) + 1;
      if (c.attempts >= MAX_PAIRING_ATTEMPTS) {
        this.active = null;
        return { ok: false, reason: 'pairing code invalidated after too many attempts' };
      }
      return { ok: false, reason: 'pairing code mismatch' };
    }
    return { ok: true, reason: 'ok', challenge: c };
  }

  consume(challenge: PairingChallenge): void {
    challenge.used = true;
    this.challenges.set(challenge.id, challenge);
    if (this.active?.id === challenge.id) this.active = null;
  }

  cancel(): void {
    this.active = null;
  }
}

/**
 * Eight characters from a 32-symbol alphabet, i.e. 40 bits.
 *
 * `randomInt` rather than `Math.random`: a pairing code authorises a device, and
 * `Math.random` is a predictable PRNG whose state can be recovered from a handful of
 * outputs. The rest of this codebase already uses `randomBytes`/`randomInt` for
 * every other secret, so this was also the one inconsistent spot. The alphabet omits
 * characters that are easy to confuse when read off a screen (I, O, 0, 1).
 */
function defaultCodeFactory(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += alphabet[randomInt(alphabet.length)];
  }
  return out;
}
