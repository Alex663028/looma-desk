// A private Node.js runtime.
//
// Depending on the machine's Node.js has proven unreliable: it may be absent, on a
// PATH the app does not inherit, or a version the installers reject. Shipping a
// runtime the application owns removes that entire class of failure — the same reason
// a database bundles its own storage engine.
//
// Everything here is a pure function of the release metadata, so the URL, naming and
// checksum rules are testable without a network or a 30 MB download.
import { t } from '../i18n.ts';

export interface PlatformSpec {
  /** nodejs.org platform segment */
  platform: 'win' | 'linux' | 'darwin';
  arch: 'x64' | 'arm64' | 'x86';
  /** archive extension */
  ext: 'zip' | 'tar.gz';
}

export function platformFor(platform: string, arch: string): PlatformSpec | null {
  const normalizedArch = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : arch === 'ia32' ? 'x86' : null;
  if (!normalizedArch) return null;
  if (platform === 'win32') return { platform: 'win', arch: normalizedArch, ext: 'zip' };
  if (platform === 'darwin') return { platform: 'darwin', arch: normalizedArch, ext: 'tar.gz' };
  if (platform === 'linux') return { platform: 'linux', arch: normalizedArch, ext: 'tar.gz' };
  return null;
}

/** Version strings are `vX.Y.Z`; a leading `v` is required by the dist server. */
export function normalizeRelease(version: string): string | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? `v${match[1]}.${match[2]}.${match[3]}` : null;
}

/** `node-v22.14.0-win-x64.zip` */
export function archiveName(version: string, spec: PlatformSpec): string {
  return `node-${version}-${spec.platform}-${spec.arch}.${spec.ext}`;
}

/** The directory an extracted archive creates. */
export function extractedDirName(version: string, spec: PlatformSpec): string {
  return `node-${version}-${spec.platform}-${spec.arch}`;
}

export function distUrl(version: string, file: string): string {
  return `https://nodejs.org/dist/${version}/${file}`;
}

export function shasumsUrl(version: string): string {
  return `https://nodejs.org/dist/${version}/SHASUMS256.txt`;
}

/**
 * Finds the expected hash for a file in a SHASUMS256.txt document.
 *
 * The format is `<hex>  <filename>` per line. A missing entry must be a hard failure,
 * never a silent skip: installing an unverified binary is exactly what the checksum
 * exists to prevent.
 */
export function parseShasums(text: string, file: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match && match[2] === file) return match[1]!.toLowerCase();
  }
  return null;
}

/** Constant-time comparison of two hex digests. */
export function digestMatches(expected: string, actual: string): boolean {
  const a = expected.toLowerCase();
  const b = actual.toLowerCase();
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface RuntimePaths {
  /** absolute path to the node executable */
  node: string;
  /** absolute path to the package manager launcher, when the archive has one */
  npm: string | null;
  /** the directory to prepend to PATH */
  binDir: string;
  /**
   * The global npm prefix this runtime's npm installs into.
   *
   * It is the extracted archive's root on both platforms: on Windows npm lays the
   * command shims directly in the Node install directory, and on POSIX it lays them
   * in `<prefix>/bin` — which is exactly `binDir`. Passing this explicitly keeps a
   * global install inside the runtime the app owns instead of trusting npm to infer
   * a prefix from wherever its own executable happens to live.
   */
  prefix: string;
}

/**
 * Paths inside an extracted runtime.
 *
 * Windows keeps `node.exe` and `npm.cmd` together; POSIX puts both in `bin/`.
 */
export function runtimePaths(root: string, version: string, spec: PlatformSpec, join: (...parts: string[]) => string): RuntimePaths {
  const base = join(root, extractedDirName(version, spec));
  if (spec.platform === 'win') {
    return { node: join(base, 'node.exe'), npm: join(base, 'npm.cmd'), binDir: base, prefix: base };
  }
  const bin = join(base, 'bin');
  return { node: join(bin, 'node'), npm: join(bin, 'npm'), binDir: bin, prefix: base };
}

export interface ReleaseEntry {
  version: string;
  lts: string | false;
  date: string;
}

/**
 * Picks the newest LTS release from the dist index.
 *
 * LTS rather than current: the point of a bundled runtime is stability, and the
 * installers people run are tested against LTS.
 */
export function pickLatestLts(entries: ReleaseEntry[]): string | null {
  const lts = entries.filter((entry) => entry.lts !== false && normalizeRelease(entry.version) !== null);
  if (lts.length === 0) return null;
  lts.sort((a, b) => compareRelease(a.version, b.version));
  return normalizeRelease(lts[lts.length - 1]!.version);
}

/** Numeric comparison, so v22.9.0 sorts above v22.10.0 only when it should. */
export function compareRelease(a: string, b: string): number {
  const parse = (v: string): number[] => v.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Parses the dist index into release entries, tolerating junk. */
export function parseIndex(document: unknown): ReleaseEntry[] {
  if (!Array.isArray(document)) return [];
  const entries: ReleaseEntry[] = [];
  for (const item of document) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const version = typeof record['version'] === 'string' ? record['version'] : null;
    if (!version || normalizeRelease(version) === null) continue;
    entries.push({
      version,
      lts: typeof record['lts'] === 'string' ? record['lts'] : false,
      date: typeof record['date'] === 'string' ? record['date'] : '',
    });
  }
  return entries;
}

export interface RuntimeStatus {
  kind: 'downloaded' | 'shipped' | 'system' | 'none';
  version: string | null;
  /** where it was found */
  path: string | null;
  detail: string;
}

/** Human-readable status for the store panel. */
export function describeRuntime(status: RuntimeStatus): string {
  switch (status.kind) {
    case 'downloaded': return t('runtime.desc.downloaded', { version: status.version ?? '' }).trim();
    case 'shipped': return t('runtime.desc.shipped', { version: status.version ?? '' }).trim();
    case 'system': return t('runtime.desc.system', { version: status.version ?? '' }).trim();
    default: return t('runtime.desc.none');
  }
}
