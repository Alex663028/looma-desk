// Session-level failures on the phone surface.
//
// The UI needs to tell three cases apart: a network hiccup (keep the old data),
// a stale/revoked session (re-handshake), and a missing capability (show the
// refusal without pretending the device is gone). A plain Error loses the status,
// so every `/invoke` refusal carries it explicitly.
export type MobileRequestErrorCode = 'capability-not-granted';

export class MobileRequestError extends Error {
  status: number;
  /** Stable host classification; recovery must not parse translated error prose. */
  readonly code: MobileRequestErrorCode | null;
  constructor(status: number, message: string, code: MobileRequestErrorCode | null = null) {
    super(message);
    this.name = 'MobileRequestError';
    this.status = status;
    this.code = code;
  }
}

/** 401 means the session is gone; 403 can also mean its capability snapshot is stale. */
export function isSessionFailure(error: unknown): boolean {
  return error instanceof MobileRequestError && (error.status === 401 || error.status === 403);
}

/** A computer grant is already effective; only the phone's snapshot needs refreshing. */
export function isCapabilityRefusal(error: unknown): boolean {
  return error instanceof MobileRequestError
    && error.status === 403
    && error.code === 'capability-not-granted';
}

export type MobileRefreshFailure =
  | { kind: 'session-invalid' }
  | { kind: 'error'; message: string };

/**
 * Classify a refresh without parsing translated error prose. Any failed read is
 * reported while successful reads keep their fresh data; only a 401, or a 403
 * when every read failed, proves the session itself is no longer usable.
 */
export function classifyMobileRefreshFailure(
  failures: readonly unknown[],
  attempts: number,
): MobileRefreshFailure | null {
  if (failures.length === 0) return null;
  const unauthorized = failures.find(
    (error) => error instanceof MobileRequestError && error.status === 401,
  );
  const authFailure = unauthorized ?? (failures.length === attempts ? failures.find(isSessionFailure) : undefined);
  if (authFailure) return { kind: 'session-invalid' };
  const first = failures[0];
  return { kind: 'error', message: first instanceof Error ? first.message : String(first) };
}
