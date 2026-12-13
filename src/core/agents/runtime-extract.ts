// Extracts a downloaded Node.js runtime without trusting the archive.
//
// The checksum proves the bytes are the ones nodejs.org published; it says nothing
// about what those bytes will do when unpacked over an existing tree. Every entry
// name is therefore read from the archive first and checked against the one
// directory this release is allowed to create, before an extractor may run.
//
// The ZIP reader is the same one the release gate uses (`scripts/zip-entries.mjs`):
// one implementation of the central-directory format, not two that can disagree.
import { execFile } from 'node:child_process';
import { readZipEntryNames } from '../../../scripts/zip-entries.mjs';

export interface ArchiveCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ArchiveRunner = (command: string, args: string[]) => Promise<ArchiveCommandResult>;

export interface ExtractDeps {
  /** runs the archive tool; injectable so tests never spawn a process */
  run?: ArchiveRunner;
  /** lists archive entries; injectable for tests that do not build a real archive */
  list?: (archivePath: string) => Promise<string[]> | string[];
  /** an already-read entry list, so a caller that validated it need not read twice */
  entries?: readonly string[];
}

const MAX_TOOL_OUTPUT = 16 * 1024 * 1024;
const EXTRACT_TIMEOUT_MS = 5 * 60_000;

/** Runs a command and captures its output; never inherits stdio. */
function runTool(command: string, args: string[]): Promise<ArchiveCommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: EXTRACT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_TOOL_OUTPUT,
        env: process.env,
      },
      (error, stdout, stderr) => {
        resolve({
          code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

/**
 * Lists the entries of a runtime archive.
 *
 * Windows Node.js archives are zips and go through the central-directory reader;
 * POSIX archives are tar.gz and are listed by tar itself. Both lists go through
 * the same name validation, so the rule does not depend on the archive format.
 */
export async function listRuntimeArchiveEntries(
  archivePath: string,
  run: ArchiveRunner = runTool,
): Promise<string[]> {
  if (/\.zip$/i.test(archivePath)) return readZipEntryNames(archivePath);
  const result = await run('tar', ['-tzf', archivePath]);
  if (result.code !== 0) {
    throw new Error(`读取压缩包目录失败：${result.stderr.trim() || `退出码 ${result.code}`}`);
  }
  return result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
}

/**
 * Checks every entry name against the single directory a runtime release owns.
 *
 * Returns the first problem, or null when the archive is safe. An entry may be the
 * expected directory itself or anything under `expectedRoot/`; anything else —
 * an absolute path, a Windows drive letter, a backslash-separated path, a `.`/`..`
 * segment, or a sibling whose name merely starts with the same text — is refused.
 */
export function validateRuntimeEntries(entries: readonly string[], expectedRoot: string): string | null {
  // The caller derives this from its own release metadata. A malformed value would
  // make every comparison meaningless, so it is refused rather than trusted.
  if (!/^node-v\d+\.\d+\.\d+-(?:win|linux|darwin)-(?:x64|arm64|x86)$/.test(expectedRoot)) {
    return `运行时目录名无效：${expectedRoot}`;
  }
  if (entries.length === 0) return '压缩包是空的';
  const prefix = `${expectedRoot}/`;
  const seen = new Set<string>();
  for (const name of entries) {
    if (typeof name !== 'string' || name.length === 0) return '压缩包里有空文件名';
    if (name.includes('\0')) return `压缩包里的文件名含空字符：${JSON.stringify(name)}`;
    if (name.includes('\\')) return `压缩包里的文件名含反斜杠：${JSON.stringify(name)}`;
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return `压缩包里的文件名是绝对路径：${name}`;
    const body = name.endsWith('/') ? name.slice(0, -1) : name;
    const segments = body.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      return `压缩包里的文件名含不安全的路径段：${JSON.stringify(name)}`;
    }
    if (body !== expectedRoot && !name.startsWith(prefix)) {
      return `压缩包条目不在 ${prefix} 下：${name}`;
    }
    if (seen.has(name)) return `压缩包里有重复条目：${name}`;
    seen.add(name);
  }
  return null;
}

/**
 * Extracts a verified runtime archive into `dest`.
 *
 * The order is the guarantee: read the entry list, validate every name, and only
 * then invoke tar. `expectedRoot` comes from the release metadata rather than from
 * the archive, so an archive cannot nominate its own destination.
 */
export async function extractRuntimeArchive(
  archivePath: string,
  dest: string,
  expectedRoot: string,
  deps: ExtractDeps = {},
): Promise<void> {
  const entries = deps.entries
    ?? (deps.list ? await deps.list(archivePath) : await listRuntimeArchiveEntries(archivePath, deps.run));
  const problem = validateRuntimeEntries(entries, expectedRoot);
  if (problem) throw new Error(problem);

  const flags = /\.zip$/i.test(archivePath) ? '-xf' : '-xzf';
  const result = await (deps.run ?? runTool)('tar', [flags, archivePath, '-C', dest]);
  if (result.code !== 0) {
    throw new Error(`解压失败（退出码 ${result.code}）${result.stderr.trim() ? `：${result.stderr.trim()}` : ''}`);
  }
}
