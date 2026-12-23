// Opt-in OS sandbox for external child processes (plugins and MCP servers).
//
// The default remains unsandboxed and the interface says so. When the person
// turns the sandbox on for one server or plugin, the spawn is wrapped so the
// process cannot read the person's home directory (where the app data, the
// database and the sealed credential file live) and cannot write outside its
// working directory and the temp area. Network is not restricted: most tool
// servers exist to call an API, and pretending otherwise would make the toggle
// useless for exactly the servers people install.
//
// Platform reality, stated plainly:
//   - Linux uses bubblewrap (bwrap) namespaces when it is installed.
//   - macOS uses sandbox-exec with a generated Seatbelt profile.
//   - Windows uses the bundled AppContainer helper (packaging/sandbox-helper),
//     located via LOOMA_SANDBOX_HELPER or beside the packaged resources. When
//     the helper is missing the spawn is refused rather than silently run
//     unsandboxed. Fail closed: the toggle must never lie.
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export class SandboxUnavailableError extends Error {
  readonly safeToDisplay = true;
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

export interface SandboxSpec {
  command: string;
  args: string[];
  /** the directory the child runs in; the one place it may write */
  workdir: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** injectable for tests */
  exists?: (path: string) => boolean;
  /** Windows helper location; defaults to the packaged resources path */
  helperPath?: string;
}

/**
 * Whether a working directory would defeat the sandbox: the home directory
 * itself, an ancestor of it, or a filesystem root. Binding any of those back
 * read-write re-exposes exactly what the sandbox exists to hide, so manifests
 * refuse them and the spawn path refuses them again.
 */
export function isUnsafeWorkdir(workdir: string, homeDir: string = homedir()): boolean {
  const work = resolve(workdir);
  const home = resolve(homeDir);
  if (work === sep || /^[A-Za-z]:\\?$/.test(work)) return true;
  return home === work || home.startsWith(work + sep);
}

export interface SandboxedInvocation {
  command: string;
  args: string[];
}

const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

function seatbeltString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function macProfile(workdir: string, home: string, readable: string[]): string {
  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow signal (target self))',
    // System files stay readable so interpreters and libraries load; the home
    // directory does not, except the working directory inside it.
    '(allow file-read*)',
    `(deny file-read* (subpath ${seatbeltString(home)}))`,
    `(allow file-read* file-write* (subpath ${seatbeltString(workdir)}))`,
    // The approved executable and script files it was declared with stay
    // readable; everything else under home does not.
    ...readable.map((path) => `(allow file-read* (literal ${seatbeltString(path)}))`),
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/private/var/folders"))',
    '(allow network*)',
  ].join('\n');
}

/**
 * Wraps a spawn in the platform sandbox, or throws SandboxUnavailableError.
 * Callers must not fall back to an unsandboxed spawn on that error.
 */
export function resolveSandboxedSpawn(spec: SandboxSpec): SandboxedInvocation {
  const platform = spec.platform ?? process.platform;
  const home = spec.homeDir ?? homedir();
  if (isUnsafeWorkdir(spec.workdir, home)) {
    throw new SandboxUnavailableError(
      'Sandbox is on but the working directory is the home directory or above it, '
      + 'which would re-expose everything the sandbox hides; choose a narrower workdir',
    );
  }
  const exists = spec.exists ?? existsSync;
  // Absolute file arguments (the server script, a config) are part of what the
  // person approved; without binding them back, a script under home could not
  // even load inside its own sandbox.
  const readable = [spec.command, ...spec.args].filter((part) => {
    if (!isAbsolute(part)) return false;
    try { return statSync(part).isFile(); } catch { return false; }
  });

  if (platform === 'linux') {
    const bwrap = BWRAP_CANDIDATES.find((candidate) => exists(candidate));
    if (!bwrap) {
      throw new SandboxUnavailableError(
        'Sandbox is on for this process but bubblewrap (bwrap) is not installed; '
        + 'install it or turn the sandbox off for this server',
      );
    }
    return {
      command: bwrap,
      args: [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
        // Hide the home directory, then bind back only the working directory.
        '--tmpfs', home,
        '--bind', spec.workdir, spec.workdir,
        ...readable.flatMap((path) => ['--ro-bind', path, path]),
        '--chdir', spec.workdir,
        '--die-with-parent',
        '--unshare-pid',
        '--',
        spec.command,
        ...spec.args,
      ],
    };
  }

  if (platform === 'darwin') {
    if (!exists(SANDBOX_EXEC)) {
      throw new SandboxUnavailableError(
        'Sandbox is on for this process but sandbox-exec is not available on this Mac',
      );
    }
    return {
      command: SANDBOX_EXEC,
      args: ['-p', macProfile(spec.workdir, home, readable), spec.command, ...spec.args],
    };
  }

  if (platform === 'win32') {
    const helper = spec.helperPath
      ?? process.env['LOOMA_SANDBOX_HELPER']
      ?? join(dirname(process.execPath), 'resources', 'sandbox-helper.exe');
    if (!exists(helper)) {
      throw new SandboxUnavailableError(
        'Sandbox is on for this process but the Windows sandbox helper was not found; '
        + 'reinstall the app or turn the sandbox off for this server',
      );
    }
    return {
      command: helper,
      args: [
        '--workdir', spec.workdir,
        ...readable.flatMap((path) => ['--read', path]),
        '--',
        spec.command,
        ...spec.args,
      ],
    };
  }

  throw new SandboxUnavailableError(
    `Sandbox is on for this process but no OS sandbox is available on ${platform} yet; `
    + 'turn the sandbox off for this server to run it unsandboxed',
  );
}
