// Locating an installed command.
//
// This exists because of a specific, common failure: after a global install the
// binary is on disk but not on the *current process's* PATH. The application then
// reports "not installed", the person re-installs, and nothing changes. Resolving the
// binary from the filesystem — not only from PATH — is what makes "installed" mean
// what the person expects.
//
// Every function takes the target platform explicitly and joins paths with that
// platform's rules. Using the host's rules would give wrong answers whenever the two
// differ, which is exactly the case these functions exist to reason about.
import { existsSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export interface LocateOptions {
  platform: string;
  /** PATHEXT-style suffixes, most specific first. Empty on POSIX. */
  extensions: string[];
  /** directories to search, in order */
  directories: string[];
  /** injected for tests */
  fileExists?: (path: string) => boolean;
  isFile?: (path: string) => boolean;
}

function isWindows(platform: string): boolean {
  return platform === 'win32' || platform === 'windows';
}

/** Joins using the target platform's rules, never the host's. */
export function joinFor(platform: string, ...parts: string[]): string {
  return isWindows(platform) ? win32.join(...parts) : posix.join(...parts);
}

/** The PATH list separator for the target platform. */
export function pathSeparatorFor(platform: string): string {
  return isWindows(platform) ? ';' : ':';
}

/** Splits a PATH value into directories, dropping empty entries. */
export function splitPath(pathValue: string, separator = pathSeparatorFor('linux')): string[] {
  return pathValue
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Directories a global npm install writes to, most likely first.
 *
 * These are derived from npm's own layout, not from a specific tool, so they stay
 * correct for any package installed with `npm install --global`.
 */
export function npmGlobalCandidates(
  platform: string,
  env: Record<string, string | undefined>,
): string[] {
  if (isWindows(platform)) {
    const appData = env['APPDATA'];
    return appData ? [win32.join(appData, 'npm')] : [];
  }
  const dirs: string[] = [];
  const prefix = env['npm_config_prefix'] ?? env['NPM_CONFIG_PREFIX'];
  if (prefix) dirs.push(posix.join(prefix, 'bin'));
  const home = env['HOME'];
  if (home) dirs.push(posix.join(home, '.local', 'bin'), posix.join(home, 'bin'));
  dirs.push('/usr/local/bin', '/usr/bin');
  return dirs;
}

function defaultIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function looksAbsolute(name: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(name) || name.startsWith('/') || name.startsWith('\\');
}

/**
 * Finds a command on disk.
 *
 * Tries the name as given (an absolute path wins immediately), then every
 * combination of directory and extension. Returns null when nothing matches.
 */
export function locateCommand(name: string, options: LocateOptions): string | null {
  if (!name) return null;
  const isFile = options.isFile ?? defaultIsFile;
  const exists = options.fileExists ?? existsSync;

  // An absolute path is used as-is: the caller already knows where it lives.
  if (looksAbsolute(name)) {
    return isFile(name) ? name : null;
  }

  const extensions = options.extensions.length > 0 ? options.extensions : [''];
  for (const dir of options.directories) {
    for (const ext of extensions) {
      const candidate = joinFor(options.platform, dir, `${name}${ext}`);
      if (exists(candidate) && isFile(candidate)) return candidate;
    }
  }
  return null;
}

export interface ResolveReport {
  path: string | null;
  /** directories that were searched, for an error message that names them */
  searched: string[];
  /**
   * Where the command was found: the person's own directories, the process PATH,
   * the derived npm-global candidates, or null when nothing matched.
   *
   * A directory the person pointed at is not "outside PATH" in the sense that
   * matters — they chose it on purpose. Reporting that separately keeps the
   * "installed but not on PATH" signal from misfiring on their own input.
   */
  foundIn: 'own' | 'path' | 'extra' | null;
  /** true when the command was found only outside the process PATH */
  outsidePath: boolean;
}

/**
 * Directories that commonly hold a Node install, most likely first.
 *
 * Auto-detection exists for the portable case: an MSI or a zip extracted straight
 * onto a drive root leaves Node nowhere near PATH, and the person should not have
 * to tell us where it is before the app can install anything.
 */
export function nodeInstallCandidates(
  platform: string,
  env: Record<string, string | undefined>,
): string[] {
  if (!isWindows(platform)) {
    return ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin'];
  }
  const out: string[] = [];
  const push = (value?: string) => {
    const trimmed = value?.trim();
    if (trimmed) out.push(trimmed);
  };
  push(env['ProgramFiles'] ? win32.join(env['ProgramFiles'], 'nodejs') : undefined);
  push(env['ProgramFiles(x86)'] ? win32.join(env['ProgramFiles(x86)'], 'nodejs') : undefined);
  push(env['LOCALAPPDATA'] ? win32.join(env['LOCALAPPDATA'], 'Programs', 'nodejs') : undefined);
  // A portable install often lands straight on a drive root (for example D:\).
  for (const letter of 'CDEFGH') {
    const root = `${letter}:\\`;
    try {
      if (existsSync(win32.join(root, 'node.exe'))) push(root);
    } catch {
      // an unreadable drive is simply not a candidate
    }
  }
  return out;
}

/** Injecting the filesystem keeps resolution tests off the machine they run on. */
export interface LocateFs {
  fileExists?: (path: string) => boolean;
  isFile?: (path: string) => boolean;
}

/** Resolves a command, reporting where it was looked for. */
export function resolveCommand(
  name: string,
  pathValue: string,
  platform: string,
  env: Record<string, string | undefined>,
  /** directories to try before PATH, e.g. a Node install the person pointed at */
  extraDirectories: string[] = [],
  /** injected for tests; the real filesystem is used when omitted */
  fs: LocateFs = {},
): ResolveReport {
  const pathDirs = splitPath(pathValue, pathSeparatorFor(platform));
  const extensions = isWindows(platform)
    ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  // The person's own directories come first: they are the most specific signal
  // that the toolchain lives somewhere PATH does not reach.
  const own = extraDirectories.filter((dir) => dir.trim().length > 0);
  const onOwn = locateCommand(name, { platform, extensions, directories: own, ...fs });
  if (onOwn) return { path: onOwn, searched: own, foundIn: 'own', outsidePath: false };

  const onPath = locateCommand(name, { platform, extensions, directories: pathDirs, ...fs });
  if (onPath) return { path: onPath, searched: [...own, ...pathDirs], foundIn: 'path', outsidePath: false };

  const extra = npmGlobalCandidates(platform, env).filter((dir) => !pathDirs.includes(dir));
  const elsewhere = locateCommand(name, { platform, extensions, directories: extra, ...fs });
  return {
    path: elsewhere,
    searched: [...own, ...pathDirs, ...extra],
    foundIn: elsewhere !== null ? 'extra' : null,
    outsidePath: elsewhere !== null,
  };
}
