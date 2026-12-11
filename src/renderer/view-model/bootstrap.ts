// Values the host hands to the document before the app runs.
//
// Reading them in one place keeps the global lookups out of components and makes
// their absence testable.

import { TOKEN_FRAGMENT_KEY } from '../../contracts/ipc.ts';

export interface InjectedBootstrap {
  localToken: string;
  startupNotice: string | null;
}

// The key lives in the contract: the host builds the URL, the renderer reads it, and
// the logger redacts it, so two copies could silently disagree.
export { TOKEN_FRAGMENT_KEY };

function readString(name: string): string {
  const value = (globalThis as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : '';
}

/**
 * Reads the local API token.
 *
 * The token arrives in the URL *fragment*, not in the document. A fragment is
 * never sent to the server, so unlike an inline `window.__LOOMA_LOCAL_TOKEN__` it
 * cannot be recovered by anything that merely fetches the app shell — which is
 * what made the token decorative when it lived in the HTML.
 *
 * Order: the fragment first (the real channel), then the global, which exists only
 * so a test or an embedded harness can inject a token without a URL.
 */
export function readLocalToken(hasher: { location?: { hash?: string } } = globalThis as never): string {
  const hash = (hasher as { location?: { hash?: string } })?.location?.hash ?? '';
  if (hash.length > 1) {
    // A fragment is not necessarily a query string; parse it defensively.
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const fromHash = params.get(TOKEN_FRAGMENT_KEY);
    if (fromHash) return fromHash;
  }
  return readString('__LOOMA_LOCAL_TOKEN__');
}

export function readBootstrap(): InjectedBootstrap {
  const notice = readString('__LOOMA_STARTUP_NOTICE__');
  return {
    localToken: readLocalToken(),
    startupNotice: notice.length > 0 ? notice : null,
  };
}
