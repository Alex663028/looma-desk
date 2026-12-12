// URL policy for the desktop shell. Keep it independent of Electron so the exact
// navigation boundary can be regression-tested without opening a window.
import { redactUrlToken } from '../host/local-auth.ts';

/** True only for a child path of the local UI origin, never a lookalike host. */
export function isLocalAppUrl(candidate: string, appUrl: string): boolean {
  try {
    const target = new URL(candidate);
    const app = new URL(appUrl);
    if (target.origin !== app.origin || target.username || target.password) return false;
    const basePath = app.pathname.endsWith('/') ? app.pathname : `${app.pathname}/`;
    return target.pathname === app.pathname || target.pathname.startsWith(basePath);
  } catch {
    return false;
  }
}

/**
 * Schemes the shell may hand to the operating system. In particular, file:,
 * javascript: and custom application protocols are never opened implicitly.
 * Markdown deliberately supports mailto:, so keep it alongside web links.
 */
export function isAllowedExternalUrl(candidate: string): boolean {
  try {
    const protocol = new URL(candidate).protocol;
    return protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** Diagnostic text that cannot put the local API token into the startup log. */
export function safeNavigationDetail(url: string): string {
  try {
    const parsed = new URL(url);
    // Drop userinfo and query values; retain the destination shape for diagnosis.
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    return redactUrlToken(parsed.toString());
  } catch {
    return '<invalid URL>';
  }
}
