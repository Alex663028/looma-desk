// Browser/Electron HTTP invoker. Talks to the host's local API so the exact same
// renderer bundle runs in the desktop window and in a browser tab.
import type { IpcChannel } from '../../contracts/ipc.ts';
import type { Invoker } from '../state/app-store.ts';
import { readLocalToken } from '../view-model/bootstrap.ts';
import { getLocale, t } from '../view-model/i18n.ts';

export interface HttpInvokerOptions {
  baseUrl?: string;
  /** session token for the remote gateway */
  token?: string;
  /** explicit local token; tests inject one, the app reads the URL fragment */
  localToken?: string;
  fetchImpl?: typeof fetch;
}

/** The per-launch token, from the URL fragment or an injected global. */
function localToken(explicit?: string): string {
  return explicit ?? readLocalToken();
}

export function createHttpInvoker(options: HttpInvokerOptions = {}): Invoker {
  const baseUrl = options.baseUrl ?? '';
  const doFetch = options.fetchImpl ?? fetch;
  return async (channel, payload) => {
    const token = localToken(options.localToken);
    const res = await doFetch(`${baseUrl}/api/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // Lets the host answer catalog/runtime messages in the interface language.
        'accept-language': getLocale(),
        ...(options.token ? { 'x-session-token': options.token } : {}),
        // Delivered in the URL fragment by the host; it is what keeps another
        // local process from driving the API.
        ...(token ? { 'x-looma-local-token': token } : {}),
      },
      body: JSON.stringify({ channel, payload }),
    });
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (!res.ok) throw new Error(body.error ?? t('common.requestFailed', { status: res.status }));
    return body.result;
  };
}

// Both surfaces use the same loopback HTTP path: the desktop window and a browser
// tab load the same renderer bundle. There is no Electron preload bridge to select
// between, so the token travels in the URL fragment instead of the document.
export function resolveInvoker(): Invoker {
  return createHttpInvoker();
}

export type { IpcChannel };
