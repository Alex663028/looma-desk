// Update discovery for packaged builds.
//
// There is no silent self-installer: the build is unsigned, and replacing the
// executable behind the person's back would be indistinguishable from tampering.
// Instead, the client asks GitHub's Releases API whether a newer release exists and
// surfaces it in the interface; downloading and installing are separate, explicit
// steps the person confirms (see `src/host/update-service.ts`). Every URL that is
// followed is checked against this repository's release path, so a compromised or
// malformed API response cannot redirect the person elsewhere.

export const UPDATE_OWNER = 'Alex663028';
export const UPDATE_REPO = 'looma-desk';
export const UPDATE_FEED_URL = `https://api.github.com/repos/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;
export const UPDATE_RELEASE_URL = `https://github.com/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;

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

export type UpdateFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface CheckUpdateOptions {
  currentVersion: string;
  arch?: string;
  feedUrl?: string;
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

/**
 * Asks the Releases feed for the newest version.
 *
 * Returns null when there is nothing newer. A non-2xx answer throws with its
 * HTTP status: GitHub rate-limits unauthenticated API calls (403/429), and
 * treating that as "up to date" made a manual check appear to do nothing.
 * The caller decides visibility — the automatic launch check stays silent,
 * a manual one surfaces the error. Network and JSON failures also throw.
 */
export async function checkForUpdate(options: CheckUpdateOptions): Promise<UpdateInfo | null> {
  const fetchImpl: UpdateFetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  timer.unref?.();
  try {
    const response = await fetchImpl(options.feedUrl ?? UPDATE_FEED_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'looma-desk-update-check',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      // An HTTP answer already came back; retrying changes nothing, so the
      // service's retry-once must skip it (see checkWithRetry).
      const error = new Error(
        response.status === 403 || response.status === 429
          ? `GitHub API rate limit (HTTP ${response.status}); try again later`
          : `update feed answered HTTP ${response.status}`,
      );
      (error as { httpStatus?: number }).httpStatus = response.status;
      throw error;
    }
    const raw: unknown = await response.json();
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const release = raw as Record<string, unknown>;
    if (release['draft'] === true || release['prerelease'] === true) return null;
    const tag = typeof release['tag_name'] === 'string' ? release['tag_name'] : '';
    if (!parseVersion(tag) || !isNewerVersion(tag, options.currentVersion)) return null;
    const version = tag.trim().replace(/^v/, '');
    const pageUrl = typeof release['html_url'] === 'string' && isRepoReleaseUrl(release['html_url'])
      ? release['html_url']
      : UPDATE_RELEASE_URL;
    const assets = readAssets(release['assets']);
    const asset = selectUpdateAsset(assets, version, options.arch ?? 'x64');
    // The checksum file is only trusted from the same release path as the asset
    // itself; `readAssets` has already dropped anything pointing elsewhere.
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
  } finally {
    clearTimeout(timer);
  }
}
