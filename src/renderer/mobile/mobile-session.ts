// Session-level failures on the phone surface.
//
// The UI needs to tell three cases apart: a network hiccup (keep the old data),
// a stale/revoked session (re-handshake), and a missing capability (show the
// refusal without pretending the device is gone). A plain Error loses the status,
// so every `/invoke` refusal carries it explicitly.
export class MobileRequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'MobileRequestError';
    this.status = status;
  }
}

/** 401 means the session is gone; 403 can also mean its capability snapshot is stale. */
export function isSessionFailure(error: unknown): boolean {
  return error instanceof MobileRequestError && (error.status === 401 || error.status === 403);
}
