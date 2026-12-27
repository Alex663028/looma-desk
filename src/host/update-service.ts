// In-client updates: check, download, verify, then hand over to the installer.
//
// The trust rules are deliberately narrow. Discovery and both downloads only ever
// talk to this repository's GitHub Releases (see `src/shell/update-check.ts`);
// redirects are followed by hand so every hop can be checked against the small
// set of hosts GitHub serves release assets from. The downloaded installer is
// hashed while it streams in and compared with the release's `SHA256SUMS.txt`
// before it is ever offered for installation, and installing still takes an
// explicit confirmation from the person — the build is unsigned, so nothing here
// runs silently. A failed automatic check is silent; a failed manual one is not.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UpdateErrorKind, UpdatePhase, UpdateStatusView } from '../contracts/ipc.ts';
import {
  checkForUpdate,
  comparableAssetName,
  isTrustedAssetUrl,
  UPDATE_RELEASE_URL,
  type UpdateInfo,
} from '../shell/update-check.ts';

/** Hosts a release-asset redirect may land on. Everything else is refused. */
export const UPDATE_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/** Hard ceiling for one installer download, whatever the feed claims. */
export const MAX_UPDATE_BYTES = 512 * 1024 * 1024;

const MAX_REDIRECTS = 5;
/** `SHA256SUMS.txt` lists three files; anything near this size is not it. */
const MAX_CHECKSUM_BYTES = 1024 * 1024;
const SETTINGS_FILE = 'update-settings.json';

export type UpdateSpawn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: 'ignore' },
) => { unref(): void };

export interface UpdateServiceOptions {
  currentVersion: string;
  arch?: string;
  /** Directory holding `update-settings.json`; null keeps the setting in memory. */
  settingsDir: string | null;
  fetchImpl?: typeof fetch;
  spawnImpl?: UpdateSpawn;
  /** Where the verified installer waits; defaults to the OS temp directory. */
  tmpDir?: string;
  platform?: string;
  clock?: () => number;
  /** Injectable so tests can exercise the size ceiling without 512 MB. */
  maxDownloadBytes?: number;
  /** Pause before the one automatic retry of a failed check; tests set 0. */
  retryDelayMs?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Flattens an error and its `cause` chain into searchable text.
 *
 * Node's fetch hides the real failure one level down (`fetch failed` with a
 * cause carrying `ENOTFOUND`/`ECONNRESET`/…), and Chromium's stack reports
 * `net::ERR_NAME_NOT_RESOLVED`-style messages. Both spellings must classify,
 * because the preferred-fetch adapter may surface either — or both at once.
 */
function errorChainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.name, current.message);
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string') parts.push(code);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(' ');
}

/** Classifies an update failure so the interface can advise, not just echo. */
export function classifyUpdateError(error: unknown): UpdateErrorKind {
  const text = errorChainText(error);
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|getaddrinfo/i.test(text)) return 'dns';
  if (/CERT|TLS|SSL|ERR_CERT|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED/i.test(text)) return 'tls';
  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/i.test(text)) return 'refused';
  if (/AbortError|aborted|ETIMEDOUT|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|timeout/i.test(text)) return 'timeout';
  if (/ECONNRESET|EPIPE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_NETWORK_CHANGED|socket hang up/i.test(text)) return 'reset';
  if (/fetch failed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|ERR_ADDRESS_UNREACHABLE|EHOSTUNREACH|ENETUNREACH|network/i.test(text)) return 'network';
  return 'other';
}

/**
 * A one-line diagnostic: the message plus the cause summary Node hides.
 *
 * `fetch failed` alone tells the person nothing; `fetch failed
 * (ENOTFOUND: getaddrinfo ENOTFOUND api.github.com)` tells them (and us)
 * exactly which layer broke. Bounded, because it lands in the interface.
 */
export function describeUpdateError(error: unknown): string {
  const message = messageOf(error);
  let detail = '';
  let current: unknown = error instanceof Error
    ? (error as { cause?: unknown }).cause
    : undefined;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    const piece = typeof code === 'string' && !current.message.includes(code)
      ? `${code}: ${current.message}`
      : current.message;
    if (piece && piece !== message && !message.includes(piece)) {
      detail = detail ? `${detail} ← ${piece}` : piece;
    }
    current = (current as { cause?: unknown }).cause;
  }
  const full = detail ? `${message} (${detail})` : message;
  return full.length > 300 ? `${full.slice(0, 297)}…` : full;
}

/** The portable exe is not an installer; only the NSIS build may be installed. */
function isInstallerAsset(info: UpdateInfo): boolean {
  if (!info.assetName) return false;
  return !comparableAssetName(info.assetName).includes('-portable-');
}

export class UpdateService {
  private readonly currentVersion: string;
  private readonly arch: string;
  private readonly settingsDir: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: UpdateSpawn;
  private readonly tmpDir: string;
  private readonly platform: string;
  private readonly clock: () => number;
  private readonly maxDownloadBytes: number;
  private readonly retryDelayMs: number;

  private phase: UpdatePhase = 'idle';
  private autoCheck: boolean;
  private latest: UpdateInfo | null = null;
  private progress: { downloaded: number; total: number } | null = null;
  private error: string | null = null;
  private errorKind: UpdateErrorKind | null = null;
  private checkedAt: number | null = null;
  /** Verified installer on disk, set only in the `ready` phase. */
  private downloadedPath: string | null = null;

  constructor(options: UpdateServiceOptions) {
    this.currentVersion = options.currentVersion;
    this.arch = options.arch ?? process.arch;
    this.settingsDir = options.settingsDir;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.spawnImpl = options.spawnImpl
      ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
    this.tmpDir = options.tmpDir ?? tmpdir();
    this.platform = options.platform ?? process.platform;
    this.clock = options.clock ?? Date.now;
    this.maxDownloadBytes = options.maxDownloadBytes ?? MAX_UPDATE_BYTES;
    this.retryDelayMs = options.retryDelayMs ?? 1_500;
    this.autoCheck = this.readAutoCheck();
  }

  status(): UpdateStatusView {
    return {
      phase: this.phase,
      currentVersion: this.currentVersion,
      autoCheck: this.autoCheck,
      latest: this.latest
        ? {
          version: this.latest.version,
          notes: this.latest.notes,
          assetName: this.latest.assetName,
          assetSize: this.latest.assetSize,
        }
        : null,
      progress: this.progress ? { ...this.progress } : null,
      error: this.error,
      errorKind: this.errorKind,
      releasePageUrl: UPDATE_RELEASE_URL,
      checkedAt: this.checkedAt,
    };
  }

  setAutoCheck(enabled: boolean): UpdateStatusView {
    this.autoCheck = enabled;
    if (this.settingsDir) {
      try {
        mkdirSync(this.settingsDir, { recursive: true });
        writeFileSync(join(this.settingsDir, SETTINGS_FILE), JSON.stringify({ autoCheck: enabled }), 'utf8');
      } catch {
        // Best effort, like the toolchain dirs file: a setting that cannot be
        // persisted still applies for this run and must not fail the action.
      }
    }
    return this.status();
  }

  private readAutoCheck(): boolean {
    // The packaged build's long-standing off switch keeps its meaning: with it
    // set, the launch check never runs, whatever the settings file says.
    if (process.env['LOOMA_DISABLE_UPDATE_CHECK'] === '1') return false;
    if (!this.settingsDir) return true;
    try {
      const file = join(this.settingsDir, SETTINGS_FILE);
      if (!existsSync(file)) return true;
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null) return true;
      return (parsed as { autoCheck?: unknown }).autoCheck !== false;
    } catch {
      // A broken settings file means "default", never a failed launch.
      return true;
    }
  }

  private get busy(): boolean {
    return this.phase === 'checking'
      || this.phase === 'downloading'
      || this.phase === 'verifying'
      || this.phase === 'installing';
  }

  /**
   * Asks GitHub whether a newer release exists.
   *
   * A manual check reports its failure in the status; the automatic launch check
   * restores the previous phase and stays silent, because being offline is not
   * something the person did wrong.
   */
  async check(manual = false): Promise<UpdateStatusView> {
    if (this.busy || this.phase === 'ready') return this.status();
    const previous = this.phase;
    this.phase = 'checking';
    this.error = null;
    this.errorKind = null;
    try {
      const info = await this.checkWithRetry();
      this.checkedAt = this.clock();
      this.latest = info;
      this.progress = null;
      this.downloadedPath = null;
      this.phase = info ? 'available' : 'up-to-date';
    } catch (e) {
      if (manual) {
        this.phase = 'error';
        this.error = `update check failed: ${describeUpdateError(e)}`;
        this.errorKind = classifyUpdateError(e);
      } else {
        this.phase = previous === 'error' ? 'idle' : previous;
        this.error = null;
        this.errorKind = null;
      }
    }
    return this.status();
  }

  /**
   * One check, retried once after a short pause.
   *
   * A single dropped connection or a proxy that was still waking up should
   * not be reported as "updates are broken"; two failures in a row is a
   * network fact worth surfacing. The retry is only for thrown failures —
   * an HTTP answer (even 404) already came back and retrying changes nothing.
   */
  private async checkWithRetry(): Promise<UpdateInfo | null> {
    const attempt = (): Promise<UpdateInfo | null> => checkForUpdate({
      currentVersion: this.currentVersion,
      arch: this.arch,
      fetchImpl: (url, init) => this.fetchImpl(url, init),
    });
    try {
      return await attempt();
    } catch {
      if (this.retryDelayMs > 0) {
        await new Promise((resolve) => { setTimeout(resolve, this.retryDelayMs); });
      }
      try {
        return await attempt();
      } catch (second) {
        // The second failure is the current state of the network; the first
        // is history. Report the fresher one.
        throw second;
      }
    }
  }

  /**
   * Downloads the installer and verifies it against `SHA256SUMS.txt`.
   *
   * Only runs from `available` (or a retryable `error` with a known release) and
   * only for a real installer asset with a checksum file beside it: without the
   * hash there is nothing trustworthy to install, so the download does not start.
   * Every failure lands in the status with the partial file removed.
   */
  async download(): Promise<UpdateStatusView> {
    if (this.busy || this.phase === 'ready') return this.status();
    const info = this.latest;
    if (!info || (this.phase !== 'available' && this.phase !== 'error')) {
      return this.fail('no update is available to download');
    }
    if (!isInstallerAsset(info) || !info.assetName) {
      return this.fail(`release ${info.version} has no installer asset for this computer`);
    }
    if (!isTrustedAssetUrl(info.downloadUrl)) {
      return this.fail('the update download URL is not a trusted GitHub release URL');
    }
    if (!info.checksumsUrl || !isTrustedAssetUrl(info.checksumsUrl)) {
      return this.fail(`release ${info.version} publishes no SHA256SUMS.txt to verify against`);
    }
    this.phase = 'downloading';
    this.error = null;
    this.errorKind = null;
    this.progress = { downloaded: 0, total: info.assetSize ?? 0 };
    const dir = join(this.tmpDir, `looma-update-${info.version}`);
    const filePath = join(dir, info.assetName.replace(/[^A-Za-z0-9._-]/g, '-'));
    try {
      mkdirSync(dir, { recursive: true });
      const digest = await this.streamToFile(info, filePath);
      this.phase = 'verifying';
      const expected = await this.expectedDigest(info);
      if (expected === null) {
        throw new Error(`SHA256SUMS.txt has no entry for ${info.assetName}`);
      }
      if (expected !== digest) {
        throw new Error('the downloaded installer does not match its published SHA-256 checksum');
      }
      this.downloadedPath = filePath;
      this.phase = 'ready';
      return this.status();
    } catch (e) {
      rmSync(filePath, { force: true });
      this.downloadedPath = null;
      return this.fail(describeUpdateError(e), classifyUpdateError(e));
    }
  }

  /**
   * Starts the verified installer, detached, and reports whether it spawned.
   *
   * Windows only: the release publishes an NSIS installer and nothing this
   * service could run elsewhere. The person still confirms every installer
   * prompt (including SmartScreen for the unsigned build) themselves.
   */
  async install(): Promise<UpdateStatusView & { ok: boolean }> {
    if (this.platform !== 'win32') {
      this.fail(`in-client install is only supported on Windows (this is ${this.platform})`);
      return { ...this.status(), ok: false };
    }
    // `installing` may re-enter: cancelling the unsigned installer's SmartScreen
    // prompt leaves this process alive, and the person must be able to retry.
    if (this.phase === 'checking' || this.phase === 'downloading' || this.phase === 'verifying') {
      return { ...this.status(), ok: false };
    }
    if (!this.downloadedPath
      || (this.phase !== 'ready' && this.phase !== 'error' && this.phase !== 'installing')) {
      this.fail('no verified update is ready to install');
      return { ...this.status(), ok: false };
    }
    this.phase = 'installing';
    this.error = null;
    this.errorKind = null;
    try {
      const child = this.spawnImpl(this.downloadedPath, [], { detached: true, stdio: 'ignore' });
      child.unref();
      return { ...this.status(), ok: true };
    } catch (e) {
      this.fail(`could not start the installer: ${messageOf(e)}`);
      return { ...this.status(), ok: false };
    }
  }

  private fail(message: string, kind: UpdateErrorKind = 'other'): UpdateStatusView {
    this.phase = 'error';
    this.error = message;
    this.errorKind = kind;
    return this.status();
  }

  /**
   * Fetches a trusted release URL, following redirects by hand.
   *
   * `fetch` would happily follow a redirect anywhere; here each hop must stay on
   * https and on one of the hosts GitHub serves release assets from, so a
   * compromised response cannot bounce the download to a lookalike.
   */
  private async fetchReleaseAsset(url: string): Promise<Response> {
    if (!isTrustedAssetUrl(url)) {
      throw new Error('refusing to fetch an update URL outside this repository\'s releases');
    }
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.fetchImpl(current, {
        redirect: 'manual',
        headers: { 'User-Agent': 'looma-desk-update' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error('the update download redirected without a destination');
        if (hop === MAX_REDIRECTS) throw new Error('the update download redirected too many times');
        const next = new URL(location, current);
        if (
          next.protocol !== 'https:'
          || !UPDATE_DOWNLOAD_HOSTS.has(next.hostname)
          || next.port !== ''
          || next.username !== ''
          || next.password !== ''
        ) {
          throw new Error(`refusing update redirect to untrusted host ${next.hostname}`);
        }
        current = next.toString();
        continue;
      }
      if (!response.ok) throw new Error(`update download failed: HTTP ${response.status}`);
      return response;
    }
    throw new Error('the update download redirected too many times');
  }

  /** Streams the installer to disk, hashing as it goes; returns the hex digest. */
  private async streamToFile(info: UpdateInfo, filePath: string): Promise<string> {
    const response = await this.fetchReleaseAsset(info.downloadUrl);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.maxDownloadBytes) {
      throw new Error('the update download is larger than the size limit');
    }
    if (!response.body) throw new Error('the update download returned no content');
    const total = info.assetSize ?? (Number.isFinite(declared) && declared > 0 ? declared : 0);
    this.progress = { downloaded: 0, total };
    const hash = createHash('sha256');
    const sink = createWriteStream(filePath);
    let downloaded = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        downloaded += value.length;
        if (downloaded > this.maxDownloadBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error('the update download is larger than the size limit');
        }
        hash.update(value);
        this.progress = { downloaded, total };
        await new Promise<void>((resolve, reject) => {
          sink.write(value, (error) => (error ? reject(error) : resolve()));
        });
      }
    } finally {
      await new Promise<void>((resolve) => { sink.end(() => resolve()); });
    }
    if (info.assetSize !== null && downloaded !== info.assetSize) {
      throw new Error('the downloaded installer has an unexpected size');
    }
    return hash.digest('hex');
  }

  /** The published digest for the installer, or null when the file omits it. */
  private async expectedDigest(info: UpdateInfo): Promise<string | null> {
    const response = await this.fetchReleaseAsset(info.checksumsUrl ?? '');
    const text = await response.text();
    if (text.length > MAX_CHECKSUM_BYTES) {
      throw new Error('SHA256SUMS.txt is implausibly large');
    }
    const wanted = comparableAssetName(info.assetName ?? '');
    for (const line of text.split(/\r?\n/)) {
      const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
      if (!match) continue;
      const name = (match[2] ?? '').trim().replace(/^\.\//, '');
      // GitHub serves `Looma.Desk-…` while the sums list `Looma Desk-…`; the
      // comparable form treats spaces, dots and underscores as one separator.
      if (comparableAssetName(name) === wanted) return (match[1] ?? '').toLowerCase();
    }
    return null;
  }
}
