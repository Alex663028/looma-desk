// Downloads and manages the private runtime.
//
// Network, filesystem and process execution live here; the rules they enforce live
// in runtime.ts. Every dependency is injectable so the download, verification and
// extraction paths can be tested without touching nodejs.org or a 30 MB archive.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  archiveName, digestMatches, distUrl, extractedDirName, normalizeRelease, parseIndex,
  parseShasums, pickLatestLts, platformFor, runtimePaths, shasumsUrl,
  type PlatformSpec, type RuntimePaths, type RuntimeStatus,
} from './runtime.ts';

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

  private async fetch(url: string): Promise<FetchResult> {
    if (!this.deps.fetchBytes) throw new Error('no fetch implementation');
    return this.deps.fetchBytes(url);
  }

  /** A version already extracted under the runtime root, if any. */
  installed(): { version: string; paths: RuntimePaths } | null {
    if (!this.spec || !existsSync(this.deps.root)) return null;
    let entries: string[] = [];
    try {
      entries = require('node:fs').readdirSync(this.deps.root) as string[];
    } catch {
      return null;
    }
    const prefix = `node-v`;
    for (const entry of entries) {
      const match = /^node-(v\d+\.\d+\.\d+)-/.exec(entry);
      if (!match) continue;
      if (!entry.endsWith(`-${this.spec.platform}-${this.spec.arch}`)) continue;
      void prefix;
      const version = match[1]!;
      const paths = runtimePaths(this.deps.root, version, this.spec, join);
      if (existsSync(paths.node)) return { version, paths };
    }
    return null;
  }

  async status(): Promise<RuntimeStatus> {
    const installed = this.installed();
    if (installed) {
      return {
        kind: 'downloaded',
        version: installed.version,
        path: installed.paths.node,
        detail: '使用应用自己下载的运行时。',
      };
    }
    return { kind: 'none', version: null, path: null, detail: '还没有下载运行时。' };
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
      return { ok: false, detail: `不支持的平台：${this.deps.platform}/${this.deps.arch}`, version: null, path: null };
    }
    const resolved = version ?? (await this.latestLts());
    const release = resolved ? normalizeRelease(resolved) : null;
    if (!release) {
      return { ok: false, detail: '无法确定要下载的 Node.js 版本（网络不可达？）', version: null, path: null };
    }

    const file = archiveName(release, this.spec);
    this.log('runtime download', `${release} ${file}`);

    // 1. Checksums first: if the list cannot be fetched, stop before downloading a binary.
    let expected: string | null;
    try {
      const sums = await this.fetch(shasumsUrl(release));
      if (!sums.ok) {
        return { ok: false, detail: `下载校验文件失败（HTTP ${sums.status}）`, version: release, path: null };
      }
      const text = sums.text ?? new TextDecoder().decode(sums.body);
      expected = parseShasums(text, file);
    } catch (e) {
      return {
        ok: false,
        detail: `无法获取校验文件：${e instanceof Error ? e.message : String(e)}`,
        version: release,
        path: null,
      };
    }
    if (!expected) {
      return { ok: false, detail: `校验文件里没有 ${file} 的记录，已中止`, version: release, path: null };
    }

    // 2. The archive.
    let archive: FetchResult;
    try {
      archive = await this.fetch(distUrl(release, file));
    } catch (e) {
      return { ok: false, detail: `下载失败：${e instanceof Error ? e.message : String(e)}`, version: release, path: null };
    }
    if (!archive.ok) {
      return { ok: false, detail: `下载失败（HTTP ${archive.status}）`, version: release, path: null };
    }

    // 3. Verify before anything is written or executed.
    const actual = sha256(archive.body);
    if (!digestMatches(expected, actual)) {
      this.log('runtime checksum mismatch', `${expected} != ${actual}`);
      return {
        ok: false,
        detail: `校验和不匹配，已中止安装。期望 ${expected.slice(0, 16)}…，实际 ${actual.slice(0, 16)}…`,
        version: release,
        path: null,
      };
    }
    this.log('runtime checksum ok', actual.slice(0, 16));

    // 4. Extract.
    try {
      mkdirSync(this.deps.root, { recursive: true });
      const archivePath = join(this.deps.root, file);
      writeFileSync(archivePath, archive.body);
      if (!this.deps.extract) throw new Error('no extract implementation');
      await this.deps.extract(archivePath, this.deps.root);
      rmSync(archivePath, { force: true });
    } catch (e) {
      return { ok: false, detail: `解压失败：${e instanceof Error ? e.message : String(e)}`, version: release, path: null };
    }

    // 5. Prove it runs.
    const paths = runtimePaths(this.deps.root, release, this.spec, join);
    if (!existsSync(paths.node)) {
      return { ok: false, detail: '解压后没有找到 node 可执行文件', version: release, path: null };
    }
    if (this.deps.run) {
      try {
        const probe = await this.deps.run(paths.node, ['--version']);
        if (probe.code !== 0) {
          return { ok: false, detail: `运行时无法启动（退出码 ${probe.code}）`, version: release, path: paths.node };
        }
        this.log('runtime verified', probe.stdout.trim());
      } catch (e) {
        return { ok: false, detail: `运行时无法启动：${e instanceof Error ? e.message : String(e)}`, version: release, path: paths.node };
      }
    }

    return { ok: true, detail: `已安装 Node.js ${release}`, version: release, path: paths.node };
  }

  /** Deletes the downloaded runtime. */
  remove(version: string): { ok: boolean; detail: string } {
    if (!this.spec) return { ok: false, detail: '不支持的平台' };
    const release = normalizeRelease(version);
    if (!release) return { ok: false, detail: `版本号无效：${version}` };
    const dir = join(this.deps.root, extractedDirName(release, this.spec));
    if (!existsSync(dir)) return { ok: false, detail: '没有这个版本的运行时' };
    try {
      // Only remove a directory we created and recognise.
      if (!/node-v\d+\.\d+\.\d+-/.test(dir)) return { ok: false, detail: '拒绝删除非运行时目录' };
      rmSync(dir, { recursive: true, force: true });
      return { ok: true, detail: '已删除运行时' };
    } catch (e) {
      return { ok: false, detail: `删除失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** Reads a downloaded runtime's version file, for display. */
  versionFromDisk(): string | null {
    const installed = this.installed();
    if (!installed) return null;
    try {
      const text = readFileSync(join(this.deps.root, `${extractedDirName(installed.version, this.spec!)}`, 'README.md'), 'utf8');
      void text;
    } catch {
      // A README is not guaranteed; the directory name is the source of truth.
    }
    return installed.version;
  }
}
