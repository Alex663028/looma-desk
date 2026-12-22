// Update notices for packaged builds.
//
// There is no silent self-installer: the build is unsigned, and replacing the
// executable behind the person's back would be indistinguishable from tampering.
// Instead, a packaged app asks GitHub's Releases API once per launch whether a newer
// release exists, and only offers to open the official download page in the browser.
// Every URL that opens externally is checked against this repository's release path,
// so a compromised or malformed API response cannot redirect the person elsewhere.

export const UPDATE_OWNER = 'Alex663028';
export const UPDATE_REPO = 'looma-desk';
export const UPDATE_FEED_URL = `https://api.github.com/repos/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;
export const UPDATE_RELEASE_URL = `https://github.com/${UPDATE_OWNER}/${UPDATE_REPO}/releases/latest`;

export interface UpdateAsset {
  name: string;
  browser_download_url: string;
}

export interface UpdateInfo {
  /** Version without the leading `v`, e.g. `0.5.4`. */
  version: string;
  /** Trusted GitHub URL to open: the matching installer asset, or the release page. */
  downloadUrl: string;
  /** Name of the matched asset, or null when only the release page can be offered. */
  assetName: string | null;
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

function isTrustedAssetUrl(raw: string): boolean {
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
function comparableAssetName(name: string): string {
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
    assets.push({ name, browser_download_url: url });
  }
  return assets;
}

/**
 * Asks the Releases feed for the newest version.
 *
 * Returns null when there is nothing newer (including an unreachable or empty feed:
 * 404 is the normal answer for a private repository or a release-less one, and a
 * failed update check must never be presented as an error to the person). Network
 * and JSON failures throw; the caller logs them and carries on.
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
    if (!response.ok) return null;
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
    const asset = selectUpdateAsset(readAssets(release['assets']), version, options.arch ?? 'x64');
    return {
      version,
      downloadUrl: asset ? asset.browser_download_url : pageUrl,
      assetName: asset ? asset.name : null,
    };
  } finally {
    clearTimeout(timer);
  }
}
