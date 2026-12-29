// Update discovery for packaged builds.
//
// There is no silent self-installer: the build is unsigned, and replacing the
// executable behind the person's back would be indistinguishable from tampering.
// Instead, the client asks GitHub's Releases API whether a newer release exists and
// surfaces it in the interface; downloading and installing are separate, explicit
// steps the person confirms (see `src/host/update-service.ts`). Every URL that is
// followed is checked against this repository's release path, so a compromised or
// malformed response cannot redirect the person elsewhere.
//
// Discovery deliberately avoids api.github.com on the happy path: unauthenticated
// API calls are limited to 60/hour per IP, and behind a shared proxy egress that
// budget is spent by strangers, so a manual check answered "rate limit" instead
// of an update. The github.com `releases/latest` redirect names the newest tag
// without the API; asset URLs follow this repository's fixed naming rule and are
// probed for existence (including the checksum signature, whose presence is a
// promise the download path enforces). The Releases API remains as fallback for
// when the redirect path cannot answer conclusively.

export const UPDATE_OWNER = 'Alex663028';
export const UPDATE_REPO = 'looma-desk';
export const UPDATE_FEED_URL = `https://api.github.com/repos/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;
export const UPDATE_RELEASE_URL = `https://github.com/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;
/** Atom feed of releases; carries notes/dates the redirect path cannot. */
export const UPDATE_ATOM_URL = `https://github.com/${UPDATE_OWNER}/${UPDATE_REPO}/releases.atom`;

export interface UpdateAsset {
  name: string;
  browser_download_url: string;
  /** Byte size reported by the Releases API, when it reports a sane one. */
  size?: number | null;
}

/** Release notes are shown as a summary in the client, never in full. */
export const MAX_UPDATE_NOTES_LENGTH = 2_000;

export interface UpdateInfo {
  /** Version without the leading `v`, e.g. `0.5.4`. */
  version: string;
  /** Trusted GitHub URL to open: the matching installer asset, or the release page. */
  downloadUrl: string;
  /** Name of the matched asset, or null when only the release page can be offered. */
  assetName: string | null;
  /** Release body, trimmed and truncated to a summary; empty when none was published. */
  notes: string;
  /** Byte size of the matched asset, or null when the feed did not report one. */
  assetSize: number | null;
  /** Trusted URL of the release's `SHA256SUMS.txt`, or null when it has none. */
  checksumsUrl: string | null;
  /**
   * Trusted URL of the release's `SHA256SUMS.txt.sig` (detached Ed25519
   * signature over the checksum file), or null when the release is unsigned.
   * Presence is a promise the update service enforces: a published signature
   * that does not verify refuses the download (see update-signature.ts).
   */
  checksumsSignatureUrl: string | null;
  /** ISO timestamp the release was published, or null when the feed omitted it. */
  publishedAt: string | null;
}

export interface UpdateFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type UpdateFetch = (
  url: string,
  init: {
    headers: Record<string, string>;
    signal: AbortSignal;
    method?: string;
    redirect?: 'manual' | 'follow';
  },
) => Promise<UpdateFetchResponse>;

export interface CheckUpdateOptions {
  currentVersion: string;
  arch?: string;
  feedUrl?: string;
  latestUrl?: string;
  atomUrl?: string;
  fetchImpl?: UpdateFetch;
  timeoutMs?: number;
}

interface ParsedVersion {
  core: [number, number, number];
  prerelease: boolean;
}

/** Parses `1.2.3`, `v1.2.3` and `1.2.3-rc.1`; returns null for anything else. */
export function parseVersion(raw: string): ParsedVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: Boolean(match[4]),
  };
}

/** True when `candidate` is a strictly newer release than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseVersion(candidate);
  const now = parseVersion(current);
  if (!next || !now) return false;
  if (next.core[0] !== now.core[0]) return next.core[0] > now.core[0];
  if (next.core[1] !== now.core[1]) return next.core[1] > now.core[1];
  if (next.core[2] !== now.core[2]) return next.core[2] > now.core[2];
  // Same numeric core: a final release supersedes its own prerelease, never the reverse.
  if (next.prerelease === now.prerelease) return false;
  return !next.prerelease;
}

/**
 * Whether a release should be offered again, given the version the person chose to
 * skip earlier. A skipped version stays quiet until something strictly newer appears.
 */
export function shouldOfferUpdate(offeredVersion: string, skippedVersion: string | null | undefined): boolean {
  if (!skippedVersion) return true;
  if (!parseVersion(offeredVersion) || !parseVersion(skippedVersion)) return true;
  return isNewerVersion(offeredVersion, skippedVersion);
}

function isRepoReleaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '') return false;
    if (url.username || url.password) return false;
    return url.pathname.startsWith(`/${UPDATE_OWNER}/${UPDATE_REPO}/releases/`);
  } catch {
    return false;
  }
}

/** True only for a download URL under this repository's own Releases path. */
export function isTrustedAssetUrl(raw: string): boolean {
  return isRepoReleaseUrl(raw) && new URL(raw).pathname.startsWith(
    `/${UPDATE_OWNER}/${UPDATE_REPO}/releases/download/`,
  );
}

/**
 * Normalises an asset name for comparison only.
 *
 * GitHub rewrites spaces in uploaded release asset names to dots, so the local
 * `Looma Desk-0.5.4-x64.exe` is served as `Looma.Desk-0.5.4-x64.exe`. Spaces,
 * dots and underscores are all separators here; the version's own dots are
 * normalised on both sides, so matching stays exact for the rest of the name.
 */
export function comparableAssetName(name: string): string {
  return name.trim().toLowerCase().replace(/[.\s_]+/g, '-');
}

/**
 * Picks the best Windows asset for this version and architecture.
 *
 * Preference order: the one-click NSIS installer (`<name>-<version>-<arch>.exe`),
 * then the single-file portable exe. The zip is deliberately not offered here
 * because it needs manual extraction; the release page still lists it.
 */
export function selectUpdateAsset(
  assets: readonly UpdateAsset[],
  version: string,
  arch = 'x64',
): UpdateAsset | null {
  const byName = new Map<string, UpdateAsset>();
  for (const asset of assets) {
    const key = comparableAssetName(asset.name);
    if (!byName.has(key)) byName.set(key, asset);
  }
  const wanted = [`Looma Desk-${version}-${arch}.exe`];
  // The portable build is produced for x64 only, so it must not be offered to arm64.
  if (arch === 'x64') wanted.push(`Looma Desk-${version}-portable.exe`);
  for (const name of wanted) {
    const found = byName.get(comparableAssetName(name));
    if (found) return found;
  }
  return null;
}

function readAssets(raw: unknown): UpdateAsset[] {
  if (!Array.isArray(raw)) return [];
  const assets: UpdateAsset[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const name = record['name'];
    const url = record['browser_download_url'];
    if (typeof name !== 'string' || typeof url !== 'string') continue;
    if (!isTrustedAssetUrl(url)) continue;
    const size = record['size'];
    assets.push({
      name,
      browser_download_url: url,
      size: typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null,
    });
  }
  return assets;
}

function summariseNotes(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const notes = raw.trim();
  if (notes.length <= MAX_UPDATE_NOTES_LENGTH) return notes;
  return `${notes.slice(0, MAX_UPDATE_NOTES_LENGTH).trimEnd()}…`;
}

function httpError(status: number, what: string): Error {
  const error = new Error(
    status === 403 || status === 429
      ? `${what} rate limit (HTTP ${status}); try again later`
      : `${what} answered HTTP ${status}`,
  );
  (error as { httpStatus?: number }).httpStatus = status;
  return error;
}

interface CheckContext {
  fetchImpl: UpdateFetch;
  signal: AbortSignal;
  arch: string;
  currentVersion: string;
}

const REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/**
 * Whether a constructed release-asset URL exists, by HEAD without following
 * the download redirect. `null` means "cannot tell" (an unexpected status or
 * an untrusted redirect target) and sends discovery to the API fallback —
 * guessing here could silently drop a published checksum signature.
 */
async function probeAsset(ctx: CheckContext, url: string): Promise<boolean | null> {
  const response = await ctx.fetchImpl(url, {
    method: 'HEAD',
    redirect: 'manual',
    headers: { 'User-Agent': 'looma-desk-update-check' },
    signal: ctx.signal,
  });
  if (response.status === 404) return false;
  if (response.status >= 200 && response.status < 300) return true;
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers?.get('location');
    if (!location) return null;
    try {
      const next = new URL(location, url);
      const trusted = next.protocol === 'https:'
        && REDIRECT_HOSTS.has(next.hostname)
        && next.port === '' && next.username === '' && next.password === '';
      return trusted ? true : null;
    } catch {
      return null;
    }
  }
  return null;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
}

/**
 * Release notes and date from the atom feed, best effort: notes are display
 * only, so any failure here yields empty notes rather than failing a check
 * that already knows the version and assets.
 */
async function atomNotes(
  ctx: CheckContext,
  atomUrl: string,
  tag: string,
): Promise<{ notes: string; publishedAt: string | null }> {
  try {
    const response = await ctx.fetchImpl(atomUrl, {
      headers: { Accept: 'application/atom+xml', 'User-Agent': 'looma-desk-update-check' },
      signal: ctx.signal,
    });
    if (!response.ok || !response.text) return { notes: '', publishedAt: null };
    const xml = (await response.text()).slice(0, 512 * 1024);
    for (const entry of xml.split('<entry>').slice(1)) {
      if (!entry.includes(`/releases/tag/${tag}`)) continue;
      const updated = /<updated>([^<]+)<\/updated>/.exec(entry)?.[1]?.trim() || null;
      const content = /<content[^>]*>([\s\S]*?)<\/content>/.exec(entry)?.[1] ?? '';
      const notes = summariseNotes(
        decodeEntities(content).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '),
      );
      return { notes, publishedAt: updated };
    }
  } catch { /* display-only; see above */ }
  return { notes: '', publishedAt: null };
}

/**
 * The no-API path: `releases/latest` redirects to the newest non-draft,
 * non-prerelease tag; asset URLs are constructed from the fixed naming rule
 * and probed. Throws when anything is inconclusive, so the caller can fall
 * back to the API instead of guessing.
 */
async function checkViaLatestRedirect(
  ctx: CheckContext,
  latestUrl: string,
  atomUrl: string,
): Promise<UpdateInfo | null> {
  const response = await ctx.fetchImpl(latestUrl, {
    redirect: 'manual',
    headers: { 'User-Agent': 'looma-desk-update-check' },
    signal: ctx.signal,
  });
  if (![301, 302, 303, 307, 308].includes(response.status)) {
    throw httpError(response.status, 'GitHub releases page');
  }
  const location = response.headers?.get('location');
  if (!location) throw new Error('the releases page redirected without a destination');
  let target: URL;
  try {
    target = new URL(location, latestUrl);
  } catch {
    throw new Error('the releases page redirected to a malformed URL');
  }
  const prefix = `/${UPDATE_OWNER}/${UPDATE_REPO}/releases/tag/`;
  const tag = target.pathname.startsWith(prefix)
    ? decodeURIComponent(target.pathname.slice(prefix.length).replace(/\/$/, ''))
    : '';
  if (
    target.protocol !== 'https:' || target.hostname !== 'github.com' || target.port !== ''
    || target.username !== '' || target.password !== '' || !tag || tag.includes('/')
    || !parseVersion(tag)
  ) {
    throw new Error('the releases page redirected outside this repository\'s releases');
  }
  if (!isNewerVersion(tag, ctx.currentVersion)) return null;
  const version = tag.trim().replace(/^v/, '');
  const base = `https://github.com/${UPDATE_OWNER}/${UPDATE_REPO}/releases/download/${encodeURIComponent(tag)}`;
  const wanted = [`Looma.Desk-${version}-${ctx.arch}.exe`];
  if (ctx.arch === 'x64') wanted.push(`Looma.Desk-${version}-portable.exe`);
  let assetName: string | null = null;
  for (const name of wanted) {
    const exists = await probeAsset(ctx, `${base}/${name}`);
    if (exists === null) throw new Error(`could not confirm whether ${name} is published`);
    if (exists) { assetName = name; break; }
  }
  const checksumsExist = await probeAsset(ctx, `${base}/SHA256SUMS.txt`);
  if (checksumsExist === null) throw new Error('could not confirm whether SHA256SUMS.txt is published');
  const signatureExists = await probeAsset(ctx, `${base}/SHA256SUMS.txt.sig`);
  if (signatureExists === null) {
    // Never guess "unsigned": a published signature that discovery dropped
    // would downgrade verification to hash-only without anyone deciding that.
    throw new Error('could not confirm whether SHA256SUMS.txt.sig is published');
  }
  const { notes, publishedAt } = await atomNotes(ctx, atomUrl, tag);
  return {
    version,
    downloadUrl: assetName ? `${base}/${assetName}` : `${target.origin}${target.pathname}`,
    assetName,
    notes,
    // The redirect path does not learn the size; download progress falls
    // back to the response content-length.
    assetSize: null,
    checksumsUrl: checksumsExist ? `${base}/SHA256SUMS.txt` : null,
    checksumsSignatureUrl: signatureExists ? `${base}/SHA256SUMS.txt.sig` : null,
    publishedAt,
  };
}

/** The Releases API path, kept as fallback; see the file header for why. */
async function checkViaApi(ctx: CheckContext, feedUrl: string): Promise<UpdateInfo | null> {
  const response = await ctx.fetchImpl(feedUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'looma-desk-update-check',
    },
    signal: ctx.signal,
  });
  if (!response.ok) throw httpError(response.status, 'GitHub API');
  const raw: unknown = await response.json();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const release = raw as Record<string, unknown>;
  if (release['draft'] === true || release['prerelease'] === true) return null;
  const tag = typeof release['tag_name'] === 'string' ? release['tag_name'] : '';
  if (!parseVersion(tag) || !isNewerVersion(tag, ctx.currentVersion)) return null;
  const version = tag.trim().replace(/^v/, '');
  const pageUrl = typeof release['html_url'] === 'string' && isRepoReleaseUrl(release['html_url'])
    ? release['html_url']
    : UPDATE_RELEASE_URL;
  const assets = readAssets(release['assets']);
  const asset = selectUpdateAsset(assets, version, ctx.arch);
  const checksums = assets.find(
    (candidate) => comparableAssetName(candidate.name) === comparableAssetName('SHA256SUMS.txt'),
  );
  const checksumsSignature = assets.find(
    (candidate) => comparableAssetName(candidate.name) === comparableAssetName('SHA256SUMS.txt.sig'),
  );
  const publishedAt = typeof release['published_at'] === 'string' && release['published_at'].trim()
    ? release['published_at']
    : null;
  return {
    version,
    downloadUrl: asset ? asset.browser_download_url : pageUrl,
    assetName: asset ? asset.name : null,
    notes: summariseNotes(release['body']),
    assetSize: asset?.size ?? null,
    checksumsUrl: checksums ? checksums.browser_download_url : null,
    checksumsSignatureUrl: checksumsSignature ? checksumsSignature.browser_download_url : null,
    publishedAt,
  };
}

/**
 * Asks GitHub whether a newer release exists.
 *
 * Returns null when there is nothing newer. The github.com redirect path is
 * tried first (no API rate limit); the Releases API is the fallback when it
 * cannot answer conclusively. Only when both fail does this throw, naming
 * both causes — a non-2xx answer must never masquerade as "up to date",
 * which made a manual check appear to do nothing. The caller decides
 * visibility: the automatic launch check stays silent, a manual one
 * surfaces the error.
 */
export async function checkForUpdate(options: CheckUpdateOptions): Promise<UpdateInfo | null> {
  const fetchImpl: UpdateFetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  timer.unref?.();
  const ctx: CheckContext = {
    fetchImpl,
    signal: controller.signal,
    arch: options.arch ?? 'x64',
    currentVersion: options.currentVersion,
  };
  try {
    try {
      return await checkViaLatestRedirect(
        ctx,
        options.latestUrl ?? UPDATE_RELEASE_URL,
        options.atomUrl ?? UPDATE_ATOM_URL,
      );
    } catch (primary) {
      if (controller.signal.aborted) throw primary;
      try {
        return await checkViaApi(ctx, options.feedUrl ?? UPDATE_FEED_URL);
      } catch (fallback) {
        const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
        const error = new Error(
          `${message(primary)}; GitHub API fallback also failed: ${message(fallback)}`,
        );
        // An HTTP answer from either path means retrying immediately only
        // burns budget; the service's retry-once keys off this marker.
        const status = (fallback as { httpStatus?: unknown })?.httpStatus
          ?? (primary as { httpStatus?: unknown })?.httpStatus;
        // Keep the fallback's cause chain so error classification (dns,
        // refused, …) still sees the underlying network failure.
        (error as { cause?: unknown }).cause = fallback;
        if (typeof status === 'number') {
          (error as { httpStatus?: number }).httpStatus = status;
        }
        throw error;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
