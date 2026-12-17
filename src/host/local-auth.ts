// Local API authentication.
//
// The local API binds 127.0.0.1, but "loopback" is not an authorisation boundary: any
// other process running as the same user can reach it. A per-run bearer token raises
// the bar from "anything on this machine" to "anything that can read this process's
// token file", and it means an unrelated local app cannot silently drive paid model
// calls or approve work.
//
// The token is generated per launch and handed to the renderer out of band. It
// travels in the URL *fragment* (`#looma-token=…`), which browsers never transmit to
// a server — but a fragment still ends up in history, in a copied link, and in any
// string that logs a URL. Anything that records a URL therefore has to go through
// `redactUrlToken()` first.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { TOKEN_FRAGMENT_KEY } from '../contracts/ipc.ts';

export const TOKEN_HEADER = 'x-looma-local-token';

/**
 * Removes the API token from a URL before it is logged or stored.
 *
 * The token moved out of the served document so it could not be read by an
 * unauthenticated `GET /`; leaving it in a URL that gets written to `startup.log`
 * would hand it back to anything that can read the data folder, which is the same
 * class of leak in a new place. The rest of the URL is kept so a diagnostic still
 * says which page failed to load.
 *
 * A hand-rolled scan rather than `new URL()`: the value here may be a `file:` or
 * `about:` URL, and this must never throw while handling an error.
 */
export function redactUrlToken(url: string): string {
  if (!url.includes(TOKEN_FRAGMENT_KEY)) return url;
  return url.replace(
    // Stops at any delimiter a log line may put around the value: `&` for another
    // fragment parameter, whitespace and quotes for an Electron error message such as
    // `ERR_FILE_NOT_FOUND (-6) loading 'http://127.0.0.1:4311/#looma-token=…'`.
    // Swallowing the closing quote would make the line harder to read, not safer.
    new RegExp(`([#&]${TOKEN_FRAGMENT_KEY}=)[^&\\s'"]*`, 'g'),
    '$1redacted',
  );
}

// Re-exported so host callers have one import for both the header name and the
// fragment key, without a second definition of the key.
export { TOKEN_FRAGMENT_KEY };

export function generateLocalToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time comparison so a wrong token cannot be found by timing. */
export function tokenMatches(expected: string, presented: string | null | undefined): boolean {
  if (!expected) return false;
  if (typeof presented !== 'string' || presented.length === 0) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface AuthDecision {
  allowed: boolean;
  reason: string;
  status: number;
}

/**
 * Decides whether a local request may proceed.
 *
 * `exempt` lets a caller keep specific endpoints open (the health probe), because a
 * liveness check that requires a secret cannot be used by a supervisor.
 */
export function authorizeLocalRequest(
  expected: string,
  presented: string | null | undefined,
  path: string,
  exempt: string[] = [],
): AuthDecision {
  if (exempt.includes(path)) {
    return { allowed: true, reason: 'exempt endpoint', status: 200 };
  }
  if (!expected) {
    // No token configured means the caller must decide; refuse rather than silently
    // allowing an unauthenticated API.
    return { allowed: false, reason: 'local token is not configured', status: 503 };
  }
  if (tokenMatches(expected, presented)) {
    return { allowed: true, reason: 'token accepted', status: 200 };
  }
  return { allowed: false, reason: 'missing or invalid local token', status: 401 };
}

// --- pairing rate limiting ----------------------------------------------------

export interface RateLimitConfig {
  /** attempts allowed inside the window */
  maxAttempts: number;
  windowMs: number;
  /** how long an offending client is locked out */
  lockoutMs: number;
}

export const DEFAULT_PAIR_LIMIT: RateLimitConfig = {
  maxAttempts: 5,
  windowMs: 60_000,
  lockoutMs: 5 * 60_000,
};

export interface RateVerdict {
  allowed: boolean;
  /** remaining attempts in the current window */
  remaining: number;
  /** when the caller may try again, 0 when allowed */
  retryAfterMs: number;
  reason: string;
}

/**
 * Sliding-window limiter keyed by client identity.
 *
 * Pairing codes are short and human-typable, so without a limit an attacker on the
 * network could grind them. Five attempts per minute, then a five-minute lockout,
 * makes that impractical while a person mistyping twice is unaffected.
 */
export class PairRateLimiter {
  config: RateLimitConfig;
  clock: () => number;
  attempts = new Map<string, number[]>();
  lockedUntil = new Map<string, number>();

  constructor(config: Partial<RateLimitConfig> = {}, clock: () => number = () => Date.now()) {
    this.config = { ...DEFAULT_PAIR_LIMIT, ...config };
    this.clock = clock;
  }

  private prune(key: string, now: number): number[] {
    const cutoff = now - this.config.windowMs;
    const kept = (this.attempts.get(key) ?? []).filter((t) => t > cutoff);
    if (kept.length === 0) this.attempts.delete(key);
    else this.attempts.set(key, kept);
    return kept;
  }

  /** Checks without recording; used before doing any work. */
  check(key: string): RateVerdict {
    const now = this.clock();
    const locked = this.lockedUntil.get(key);
    if (locked !== undefined && locked > now) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: locked - now,
        reason: 'too many attempts; locked out',
      };
    }
    if (locked !== undefined && locked <= now) this.lockedUntil.delete(key);

    const recent = this.prune(key, now);
    if (recent.length >= this.config.maxAttempts) {
      // The window is full but not yet locked: lock now.
      this.lockedUntil.set(key, now + this.config.lockoutMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: this.config.lockoutMs,
        reason: 'too many attempts; locked out',
      };
    }
    return {
      allowed: true,
      remaining: this.config.maxAttempts - recent.length,
      retryAfterMs: 0,
      reason: 'within limits',
    };
  }

  /** Records a failed attempt and returns the verdict for the *next* one. */
  recordFailure(key: string): RateVerdict {
    return this.recordAttempt(key);
  }

  /**
   * Consumes one unit of an endpoint's work budget, whether it later succeeds or
   * fails. Unauthenticated endpoints must use this rather than clearing the counter
   * on success: otherwise anyone able to generate a fresh valid key can reset their
   * own allowance and make the server sign challenges without limit.
   */
  recordAttempt(key: string): RateVerdict {
    const now = this.clock();
    const recent = this.prune(key, now);
    recent.push(now);
    this.attempts.set(key, recent);
    if (recent.length >= this.config.maxAttempts) {
      this.lockedUntil.set(key, now + this.config.lockoutMs);
      return { allowed: false, remaining: 0, retryAfterMs: this.config.lockoutMs, reason: 'locked out' };
    }
    return {
      allowed: true,
      remaining: this.config.maxAttempts - recent.length,
      retryAfterMs: 0,
      reason: 'recorded',
    };
  }

  /** A success clears the counter for that client. */
  recordSuccess(key: string): void {
    this.attempts.delete(key);
    this.lockedUntil.delete(key);
  }

  /** Housekeeping so the maps do not grow with every address ever seen. */
  pruneAll(): void {
    const now = this.clock();
    for (const key of [...this.attempts.keys()]) this.prune(key, now);
    for (const [key, until] of this.lockedUntil) {
      if (until <= now) this.lockedUntil.delete(key);
    }
  }
}
