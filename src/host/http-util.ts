// Shared HTTP helpers for the three local servers (desktop UI, headless UI, phone).
//
// Two invariants live here so the three copies cannot drift:
// - an oversized body is refused before it can be buffered or slow-fed, and the
//   connection is dropped afterwards rather than left open for more bytes;
// - a static path must stay inside its root *by directory*, which `startsWith`
//   alone does not prove (`/srv/ui-evil` starts with `/srv/ui`).
import type { IncomingMessage } from 'node:http';
import { normalize, sep } from 'node:path';

export class BodyTooLargeError extends Error {
  limit: number;
  constructor(limit: number) {
    super(`request body too large (limit ${limit} bytes)`);
    this.name = 'BodyTooLargeError';
    this.limit = limit;
  }
}

/** Longest caller-facing error text; anything beyond this is cut, not echoed. */
const MAX_DISPLAYABLE_ERROR = 400;

/**
 * Returns the message of an error that explicitly opted in to being shown to the
 * caller (`safeToDisplay === true`), or null for everything else.
 *
 * HTTP surfaces otherwise replace every non-persistence failure with a fixed
 * "request failed", because an error message can name a path or a SQL fragment.
 * Caller mistakes such as an invalid document are the exception: the person can
 * only fix what the message tells them, so those errors carry the marker.
 */
export function displayableError(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if ((error as { safeToDisplay?: unknown }).safeToDisplay !== true) return null;
  const message = error.message.trim();
  if (!message) return null;
  return message.length > MAX_DISPLAYABLE_ERROR
    ? `${message.slice(0, MAX_DISPLAYABLE_ERROR - 1)}…`
    : message;
}

/**
 * Reads a JSON request body with a hard byte limit.
 *
 * The declared `Content-Length` is checked before a single byte is read, so an
 * honest oversized client is rejected immediately. A body that grows past the limit
 * anyway is abandoned: the caller answers 413 and destroys the socket, which is what
 * stops a client from trickling bytes into a connection the server already refused.
 */
export function readJsonBody(
  req: IncomingMessage,
  limit: number,
): Promise<Record<string, unknown>> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    return Promise.reject(new BodyTooLargeError(limit));
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // Do not destroy the request here. The caller must first flush the 413
      // response; destroying inside a `for await` loop would discard that reply.
      req.pause();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > limit) {
        fail(new BodyTooLargeError(limit));
        return;
      }
      chunks.push(b);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (size === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    };
    const onError = (error: Error): void => fail(error);
    const onAborted = (): void => fail(new Error('request aborted'));

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    // Registering a reader starts flow. Otherwise an already-buffered body can
    // reach the size limit without another readable event and leave the caller
    // waiting forever (or answering after the peer has given up).
    req.resume();
  });
}

/**
 * True when `target` is `root` itself or a file beneath it.
 *
 * `normalize` turns `a/../b` into `b`; the separator check then proves a directory
 * boundary, so a sibling whose name merely begins with the root's name is rejected.
 * Windows comparison is case-insensitive because its filesystem is.
 */
export function isInsideDir(root: string, target: string): boolean {
  let r = normalize(root);
  let t = normalize(target);
  if (process.platform === 'win32') {
    r = r.toLowerCase();
    t = t.toLowerCase();
  }
  if (t === r) return true;
  const withSep = r.endsWith(sep) ? r : r + sep;
  return t.startsWith(withSep);
}
