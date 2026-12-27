// Preferred network path for in-client updates: Chromium first, Node second.
//
// The host runs in the Electron main process, but Node's global fetch uses
// Node's own HTTP stack: it ignores the system proxy and the OS certificate
// store. On networks where GitHub is only reachable through a proxy (the
// common case for the person who reported `update check failed: fetch
// failed`), that makes every update check fail while the browser works fine.
// Electron's `net` module goes through Chromium's network stack instead, so
// it honours the system proxy and certificates like the browser does.
//
// One wrinkle shapes this file: `net.fetch` cannot do manual redirects — a
// 3xx answer rejects with "Redirect was cancelled" instead of returning the
// response (electron/electron#43715). Release-asset downloads are always a
// 302 and the update service must inspect each hop against its host
// allow-list, so manual-redirect requests go through `net.request`, whose
// `redirect` event exposes the target synchronously; the adapter turns it
// back into the 3xx `Response` the service expects. Same Chromium stack,
// same proxy behaviour, redirect trust rules unchanged.
//
// When Chromium fails before a response arrives (or is unavailable, e.g. a
// headless run), the request falls back to Node fetch. If both fail, the
// thrown error names both causes so the failure stays diagnosable.

/** The slice of Electron's `net` module this adapter needs; injected for tests. */
export interface ElectronNetLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  request(options: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    redirect?: 'follow' | 'error' | 'manual';
    credentials?: 'include' | 'omit' | 'same-origin';
    bypassCustomProtocolHandlers?: boolean;
  }): ElectronClientRequestLike;
}

export interface ElectronClientRequestLike {
  on(event: 'redirect', listener: (
    statusCode: number,
    method: string,
    redirectUrl: string,
    responseHeaders: Record<string, string[]>,
  ) => void): unknown;
  on(event: 'response', listener: (response: ElectronIncomingMessageLike) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'abort', listener: () => void): unknown;
  followRedirect(): void;
  abort(): void;
  end(): void;
}

export interface ElectronIncomingMessageLike {
  statusCode: number;
  statusMessage?: string;
  headers: Record<string, string | string[]>;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'aborted', listener: () => void): unknown;
}

function isAbort(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function causeText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  const code = (error as { code?: unknown }).code
    ?? (cause instanceof Error ? (cause as { code?: unknown }).code : undefined);
  const detail = cause instanceof Error && cause.message !== error.message
    ? `: ${cause.message}`
    : '';
  return `${error.message}${detail}${typeof code === 'string' ? ` (${code})` : ''}`;
}

/** Both stacks failed; keep both causes so classification sees either one. */
function bothFailed(primary: unknown, fallback: unknown): Error {
  const error = new Error(
    `Chromium network stack failed (${causeText(primary)}); `
    + `Node fetch fallback also failed (${causeText(fallback)})`,
  );
  (error as { cause?: unknown }).cause = fallback instanceof Error
    ? (fallback as { cause?: unknown }).cause ?? fallback
    : fallback;
  return error;
}

function headerRecord(headers: RequestInit['headers']): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  new Headers(headers).forEach((value, name) => { record[name] = value; });
  return record;
}

/**
 * One manual-redirect request through `net.request`, answered as a `Response`.
 *
 * A redirect resolves immediately with a synthetic 3xx response carrying the
 * `Location` header — exactly what Node fetch returns for
 * `redirect: 'manual'` — so the caller's per-hop host validation runs
 * unchanged. The body streams through a `ReadableStream` so large installer
 * downloads are never buffered whole.
 */
function electronManualFetch(
  net: ElectronNetLike,
  url: string,
  init: RequestInit,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const request = net.request({
      method: init.method ?? 'GET',
      url,
      headers: headerRecord(init.headers),
      redirect: 'manual',
      credentials: 'omit',
      bypassCustomProtocolHandlers: true,
    });
    const signal = init.signal ?? null;
    const onAbort = (): void => {
      try { request.abort(); } catch { /* already closed */ }
      if (!settled) {
        settled = true;
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        reject(error);
      }
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = (): void => signal?.removeEventListener('abort', onAbort);

    request.on('redirect', (statusCode, _method, redirectUrl) => {
      // Not calling followRedirect() cancels the redirect; the synthetic
      // response below is the answer, and the caller decides the next hop.
      if (settled) return;
      settled = true;
      done();
      resolve(new Response(null, {
        status: statusCode,
        headers: { location: redirectUrl },
      }));
    });
    request.on('response', (incoming) => {
      if (settled) return;
      settled = true;
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else {
          headers.set(name, value);
        }
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          incoming.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk)));
          incoming.on('end', () => { done(); controller.close(); });
          incoming.on('error', (error) => { done(); controller.error(error); });
          incoming.on('aborted', () => {
            done();
            controller.error(new Error('the update download was aborted mid-stream'));
          });
        },
        cancel() {
          done();
          try { request.abort(); } catch { /* already closed */ }
        },
      });
      resolve(new Response(body, {
        status: incoming.statusCode,
        statusText: incoming.statusMessage ?? '',
        headers,
      }));
    });
    request.on('error', (error) => {
      if (settled) return;
      settled = true;
      done();
      reject(error);
    });
    request.on('abort', () => {
      if (settled) return;
      settled = true;
      done();
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    });
    request.end();
  });
}

/**
 * A fetch for update traffic: Chromium's stack when Electron provides it,
 * Node's fetch as fallback (and as the only path headless).
 */
export function createPreferredUpdateFetch(
  net: ElectronNetLike | null | undefined,
  fallback: typeof fetch = fetch,
): typeof fetch {
  if (!net) return fallback;
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    try {
      if (init.redirect === 'manual') return await electronManualFetch(net, url, init);
      return await net.fetch(url, { ...init, credentials: 'omit' });
    } catch (primary) {
      // An abort is the caller's decision (timeout), not a stack failure:
      // retrying it through Node would just burn the same budget twice.
      if (isAbort(primary, init.signal)) throw primary;
      try {
        return await fallback(input as never, init);
      } catch (fallbackError) {
        if (isAbort(fallbackError, init.signal)) throw fallbackError;
        throw bothFailed(primary, fallbackError);
      }
    }
  };
  return impl as typeof fetch;
}
