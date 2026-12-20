// Downloads and manages the private runtime.
//
// Network, filesystem and process execution live here; the rules they enforce live
// in runtime.ts. Every dependency is injectable so the download, verification and
// extraction paths can be tested without touching nodejs.org or a 30 MB archive.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  archiveName, compareRelease, digestMatches, distUrl, extractedDirName, normalizeRelease,
  parseIndex, parseShasums, pickLatestLts, platformFor, runtimePaths, shasumsUrl,
  type PlatformSpec, type RuntimePaths, type RuntimeStatus,
} from './runtime.ts';
import {
  extractRuntimeArchive, listRuntimeArchiveEntries, validateRuntimeEntries,
} from './runtime-extract.ts';
import { t } from '../i18n.ts';

export interface FetchResult {
  ok: boolean;
  status: number;
  /** raw bytes */
  body: Uint8Array;
  text?: string;
}

export interface RuntimeDeps {
  /** HTTP GET returning bytes; throws on network failure */
  fetchBytes?: (url: string) => Promise<FetchResult>;
  /** extracts an archive into `dest`; throws on failure */
  extract?: (archivePath: string, dest: string) => Promise<void>;
  /** lists archive entry names; injectable for tests, defaults to the real readers */
  listEntries?: (archivePath: string) => Promise<string[]> | string[];
  /** runs a command, for verifying the extracted runtime */
  run?: (command: string, args: string[]) => Promise<{ code: number; stdout: string }>;
  log?: (step: string, detail?: string) => void;
  platform?: string;
  arch?: string;
  /** directory that owns downloaded runtimes */
  root?: string;
}

export interface InstallResult {
  ok: boolean;
  detail: string;
  version: string | null;
  path: string | null;
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Owns the private Node.js runtime.
 *
 * The flow is deliberately strict: resolve a version, fetch the checksum list, fetch
 * the archive, verify the digest, then extract. Nothing is executed before its
 * checksum matches — an unverified binary is the exact attack this defends against.
 */
export class RuntimeManager {
  deps: Required<Pick<RuntimeDeps, 'platform' | 'arch' | 'root'>> & RuntimeDeps;
  spec: PlatformSpec | null;

  constructor(deps: RuntimeDeps & { root: string }) {
    this.deps = {
      ...deps,
      platform: deps.platform ?? process.platform,
      arch: deps.arch ?? process.arch,
      root: deps.root,
    };
    this.spec = platformFor(this.deps.platform, this.deps.arch);
  }

  private log(step: string, detail = ''): void {
    this.deps.log?.(step, detail);
  }

  /**
   * The app-owned directory that holds downloaded runtimes.
   *
   * Also the anchor for the global homes of pnpm and yarn, which have no npm-style
   * prefix flag: pinning them here keeps the "private Node runtime" promise true
   * on machines where the store falls back to one of those managers.
   */
  get rootPath(): string {
    return this.deps.root;
  }

  /**
   * HTTP GET returning bytes.
   *
   * A headless host constructs the manager without a network client; the global
   * fetch is the fallback so a runtime download works without every caller having
   * to remember to pass one. Tests always inject, so they never touch the network.
   */
  private async fetch(url: string): Promise<FetchResult> {
    if (!this.deps.fetchBytes) {
      const response = await globalThis.fetch(url);
      return {
        ok: response.ok,
        status: response.status,
        body: new Uint8Array(await response.arrayBuffer()),
      };
    }
    return this.deps.fetchBytes(url);
  }

  /**
   * A version already extracted under the runtime root, if any.
   *
   * When several were downloaded over time (an upgrade leaves the old tree unless
   * it was removed), the newest one wins: `readdir` order is filesystem order, not
   * version order, and returning the first match could silently keep running the
   * old runtime after an upgrade.
   */
  installed(): { version: string; paths: RuntimePaths } | null {
    if (!this.spec || !existsSync(this.deps.root)) return null;
    let entries: string[] = [];
    try {
      entries = readdirSync(this.deps.root) as string[];
    } catch {
      return null;
    }
    const candidates: { version: string; paths: RuntimePaths }[] = [];
    for (const entry of entries) {
      const match = /^node-(v\d+\.\d+\.\d+)-/.exec(entry);
      if (!match) continue;
      if (!entry.endsWith(`-${this.spec.platform}-${this.spec.arch}`)) continue;
      const version = match[1]!;
      const paths = runtimePaths(this.deps.root, version, this.spec, join);
      if (existsSync(paths.node)) candidates.push({ version, paths });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => compareRelease(a.version, b.version));
    return candidates[candidates.length - 1]!;
  }

  async status(): Promise<RuntimeStatus> {
    const installed = this.installed();
    if (installed) {
      return {
        kind: 'downloaded',
        version: installed.version,
        path: installed.paths.node,
        detail: t('runtimeMgr.detail.downloaded'),
      };
    }
    return { kind: 'none', version: null, path: null, detail: t('runtimeMgr.detail.none') };
  }

  /** Resolves the newest LTS version from the official index. */
  async latestLts(): Promise<string | null> {
    try {
      const response = await this.fetch('https://nodejs.org/dist/index.json');
      if (!response.ok) return null;
      const text = response.text ?? new TextDecoder().decode(response.body);
      return pickLatestLts(parseIndex(JSON.parse(text)));
    } catch (e) {
      this.log('runtime index failed', e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  /**
   * Downloads and installs a runtime.
   *
   * `version` defaults to the newest LTS. Returns a result rather than throwing, so
   * the caller can show the reason in the interface.
   */
  async install(version?: string): Promise<InstallResult> {
    if (!this.spec) {
      return {
        ok: false,
        detail: t('runtimeMgr.err.unsupportedPlatform', { platform: this.deps.platform, arch: this.deps.arch }),
        version: null,
        path: null,
      };
    }
    const resolved = version ?? (await this.latestLts());
    const release = resolved ? normalizeRelease(resolved) : null;
    if (!release) {
      return { ok: false, detail: t('runtimeMgr.err.releaseUnknown'), version: null, path: null };
    }

    const file = archiveName(release, this.spec);
    this.log('runtime download', `${release} ${file}`);

    // 1. Checksums first: if the list cannot be fetched, stop before downloading a binary.
    let expected: string | null;
    try {
      const sums = await this.fetch(shasumsUrl(release));
      if (!sums.ok) {
        return {
          ok: false,
          detail: t('runtimeMgr.err.sumsHttp', { status: sums.status }),
          version: release,
          path: null,
        };
      }
      const text = sums.text ?? new TextDecoder().decode(sums.body);
      expected = parseShasums(text, file);
    } catch (e) {
      return {
        ok: false,
        detail: t('runtimeMgr.err.sumsFetch', { message: e instanceof Error ? e.message : String(e) }),
        version: release,
        path: null,
      };
    }
    if (!expected) {
      return {
        ok: false,
        detail: t('runtimeMgr.err.sumsNoEntry', { file }),
        version: release,
        path: null,
      };
    }

    // 2. The archive.
    let archive: FetchResult;
    try {
      archive = await this.fetch(distUrl(release, file));
    } catch (e) {
      return {
        ok: false,
        detail: t('runtimeMgr.err.download', { message: e instanceof Error ? e.message : String(e) }),
        version: release,
        path: null,
      };
    }
    if (!archive.ok) {
      return {
        ok: false,
        detail: t('runtimeMgr.err.downloadHttp', { status: archive.status }),
        version: release,
        path: null,
      };
    }

    // 3. Verify before anything is written or executed.
    const actual = sha256(archive.body);
    if (!digestMatches(expected, actual)) {
      this.log('runtime checksum mismatch', `${expected} != ${actual}`);
      return {
        ok: false,
        detail: t('runtimeMgr.err.checksum', { expected: expected.slice(0, 16), actual: actual.slice(0, 16) }),
        version: release,
        path: null,
      };
    }
    this.log('runtime checksum ok', actual.slice(0, 16));

    // 4. Extract. Every entry name is validated against the release's own directory
    // before an extractor runs; a substituted archive that still matched a checksum
    // (or a future, weaker digest) cannot write outside it.
    const archivePath = join(this.deps.root, file);
    try {
      mkdirSync(this.deps.root, { recursive: true });
      writeFileSync(archivePath, archive.body);
      const expectedRoot = extractedDirName(release, this.spec);
      // The entry list is read from the archive itself; a test injects this only
      // because its archive is a stub, exactly as it injects the extractor.
      const entries = this.deps.listEntries
        ? await this.deps.listEntries(archivePath)
        : await listRuntimeArchiveEntries(archivePath);
      const problem = validateRuntimeEntries(entries, expectedRoot);
      if (problem) throw new Error(problem);
      if (this.deps.extract) {
        await this.deps.extract(archivePath, this.deps.root);
      } else {
        await extractRuntimeArchive(archivePath, this.deps.root, expectedRoot, { entries });
      }
    } catch (e) {
      return {
        ok: false,
        detail: t('runtimeMgr.err.extract', { message: e instanceof Error ? e.message : String(e) }),
        version: release,
        path: null,
      };
    } finally {
      // The downloaded bytes were already verified and written; a failed attempt
      // must not leave a 30 MB archive behind for every retry to accumulate.
      rmSync(archivePath, { force: true });
    }

    // 5. Prove it runs.
    const paths = runtimePaths(this.deps.root, release, this.spec, join);
    if (!existsSync(paths.node)) {
      return { ok: false, detail: t('runtimeMgr.err.noNode'), version: release, path: null };
    }
    if (this.deps.run) {
      try {
        const probe = await this.deps.run(paths.node, ['--version']);
        if (probe.code !== 0) {
          return {
            ok: false,
            detail: t('runtimeMgr.err.probeCode', { code: probe.code }),
            version: release,
            path: paths.node,
          };
        }
        this.log('runtime verified', probe.stdout.trim());
      } catch (e) {
        return {
          ok: false,
          detail: t('runtimeMgr.err.probe', { message: e instanceof Error ? e.message : String(e) }),
          version: release,
          path: paths.node,
        };
      }
    }

    return { ok: true, detail: t('runtimeMgr.ok.installed', { release }), version: release, path: paths.node };
  }

  /** Deletes the downloaded runtime. */
  remove(version: string): { ok: boolean; detail: string } {
    if (!this.spec) return { ok: false, detail: t('runtimeMgr.err.unsupported') };
    const release = normalizeRelease(version);
    if (!release) return { ok: false, detail: t('runtimeMgr.err.badVersion', { version }) };
    const dir = join(this.deps.root, extractedDirName(release, this.spec));
    if (!existsSync(dir)) return { ok: false, detail: t('runtimeMgr.err.noSuchVersion') };
    try {
      // Only remove a directory we created and recognise.
      if (!/node-v\d+\.\d+\.\d+-/.test(dir)) return { ok: false, detail: t('runtimeMgr.err.refuseDelete') };
      rmSync(dir, { recursive: true, force: true });
      return { ok: true, detail: t('runtimeMgr.ok.removed') };
    } catch (e) {
      return { ok: false, detail: t('runtimeMgr.err.removeFailed', { message: e instanceof Error ? e.message : String(e) }) };
    }
  }

  /** The version of the runtime that would run, for display. */
  versionFromDisk(): string | null {
    return this.installed()?.version ?? null;
  }
}
