// Opt-in OS sandbox for external child processes (plugins and MCP servers).
//
// The default remains unsandboxed and the interface says so. When the person
// turns the sandbox on for one server or plugin, the spawn is wrapped so the
// process cannot read the person's home directory (where the app data, the
// database and the sealed credential file live) and cannot write outside its
// working directory. A child with no declared workdir gets a private
// per-instance directory under the temp area (see createSandboxWorkdir) —
// never the temp root itself, which on Windows would hand the AppContainer
// FullControl over every other program's temporary files. Network is not
// restricted: most tool servers exist to call an API, and pretending
// otherwise would make the toggle useless for exactly the servers people
// install.
//
// Platform reality, stated plainly:
//   - Linux uses bubblewrap (bwrap) namespaces when it is installed.
//   - macOS uses sandbox-exec with a generated Seatbelt profile.
//   - Windows uses the bundled AppContainer helper (packaging/sandbox-helper),
//     located via LOOMA_SANDBOX_HELPER or beside the packaged resources. When
//     the helper is missing the spawn is refused rather than silently run
//     unsandboxed. Fail closed: the toggle must never lie.
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';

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
  /**
   * Which server or plugin this child is. On Windows it selects a per-owner
   * AppContainer profile, so the ACL granted on one owner's workdir does not
   * silently grant every other sandboxed child (they would otherwise share
   * one profile SID and every grant ever made to it).
   */
  ownerId?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** injectable for tests */
  exists?: (path: string) => boolean;
  /** Windows helper location; defaults to the packaged resources path */
  helperPath?: string;
}

/**
 * Whether a working directory would defeat the sandbox: the home directory,
 * the temp directory, an ancestor of either, or a filesystem root. Binding
 * any of those back read-write re-exposes exactly what the sandbox exists to
 * hide, so manifests refuse them and the spawn path refuses them again.
 */
function canonical(path: string): string {
  // A workdir that is a symlink (or junction) to the home or temp directory
  // is that directory, whatever its name says. Paths that do not exist yet
  // (unit tests, a since-removed workdir) fall back to lexical resolution.
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function isUnsafeWorkdir(
  workdir: string,
  homeDir: string = homedir(),
  tempDir: string = tmpdir(),
): boolean {
  const work = canonical(workdir);
  const home = canonical(homeDir);
  const temp = canonical(tempDir);
  if (work === sep || /^[A-Za-z]:\\?$/.test(work)) return true;
  if (home === work || home.startsWith(work + sep)) return true;
  // The temp root (or an ancestor of it) is shared by every program on the
  // machine. Granting it to a sandboxed child — FullControl on Windows, a
  // read-write bind on Linux, a Seatbelt subpath on macOS — lets that child
  // read and replace other programs' temporary files, which is exactly the
  // escape the sandbox exists to prevent. A private subdirectory of temp
  // (createSandboxWorkdir) stays allowed.
  return temp === work || temp.startsWith(work + sep);
}

/** Name of the shared parent that holds every private sandbox workdir. */
export const SANDBOX_WORKDIR_PARENT = 'looma-sandbox';

/**
 * The directory-name fragment for one server or plugin id.
 *
 * Manifest ids are already pattern-checked, but a stored record is data, not
 * proof: anything outside a conservative alphabet becomes `-`, leading and
 * trailing dots are dropped, and a short hash of the original id keeps two
 * ids that sanitise to the same text (`a/b` and `a-b`) in different
 * directories. The result can never contain a path separator or be `.`/`..`,
 * so joining it under the sandbox parent cannot traverse out of it.
 */
export function sandboxWorkdirName(ownerId: string): string {
  const cleaned = ownerId
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 48)
    .replace(/\.+$/, '');
  const digest = createHash('sha256').update(ownerId, 'utf8').digest('hex').slice(0, 8);
  return `${cleaned || 'child'}-${digest}`;
}

/**
 * The Windows AppContainer profile name for one owner.
 *
 * Hashed, so it is stable per owner, distinct between owners, within the
 * 64-character profile-name limit, and carries no raw id text. Without an
 * owner the historical shared profile is used.
 */
export function sandboxProfileName(ownerId?: string): string {
  if (!ownerId) return 'LoomaDesk.SandboxedChild';
  const digest = createHash('sha256').update(ownerId, 'utf8').digest('hex').slice(0, 32);
  return `LoomaDesk.Sandbox.${digest}`;
}

export interface SandboxWorkdir {
  /** Absolute path of the private directory; the child's cwd and temp dir. */
  path: string;
  /** Removes the directory (best effort, retried while the child exits). */
  dispose(): void;
}

/**
 * Creates the private working directory for one sandboxed child that declared
 * no workdir of its own: `<temp>/looma-sandbox/<sanitised-id>-<random>`.
 *
 * The random suffix is per spawn, so two concurrent instances of the same
 * server or plugin never share (or delete) each other's files, and a leftover
 * directory from a crashed run is never reused. The parent is verified to be
 * a real directory owned by this user before anything is created inside it:
 * on a shared `/tmp` another local user could otherwise pre-plant the parent
 * as a symlink and redirect the child's granted directory. Failing that
 * check throws SandboxUnavailableError — the spawn fails closed rather than
 * running with a directory somebody else controls.
 */
export function createSandboxWorkdir(
  ownerId: string,
  baseDir: string = tmpdir(),
): SandboxWorkdir {
  const parent = join(baseDir, SANDBOX_WORKDIR_PARENT);
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const info = lstatSync(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new SandboxUnavailableError(
        `Sandbox is on but ${parent} is not a real directory; refusing to run the child in it`,
      );
    }
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
      throw new SandboxUnavailableError(
        `Sandbox is on but ${parent} belongs to another user; refusing to run the child in it`,
      );
    }
    // Tighten a parent an earlier version (or umask) left wider than owner-only.
    try { chmodSync(parent, 0o700); } catch { /* Windows ACLs come from the profile temp dir */ }
    const path = mkdtempSync(join(parent, `${sandboxWorkdirName(ownerId)}-`));
    // mkdtemp already creates owner-only on POSIX; say so explicitly anyway.
    try { chmodSync(path, 0o700); } catch { /* as above */ }
    let disposed = false;
    return {
      path,
      dispose(): void {
        if (disposed) return;
        disposed = true;
        // The child was just killed, not necessarily reaped: on Windows its
        // cwd stays locked until the process actually exits, so a failed
        // removal retries briefly instead of leaking the directory. The
        // guard on the basename keeps a future caller from turning dispose
        // into a recursive delete of something else.
        if (dirname(path) !== parent || !basename(path).startsWith(`${sandboxWorkdirName(ownerId)}-`)) return;
        let attempts = 0;
        const attempt = (): void => {
          attempts += 1;
          try { rmSync(path, { recursive: true, force: true }); } catch { /* retried below */ }
          if (existsSync(path) && attempts < 10) {
            const timer = setTimeout(attempt, 200);
            timer.unref?.();
          }
        };
        attempt();
      },
    };
  } catch (e) {
    if (e instanceof SandboxUnavailableError) throw e;
    throw new SandboxUnavailableError(
      `Sandbox is on but its private working directory could not be created under ${baseDir}: `
      + `${e instanceof Error ? e.message : String(e)}`,
    );
  }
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
    // The shared temp areas are other programs' scratch space; reading them
    // is the same escape as writing them. The working directory (often a
    // private subdirectory of temp) is re-allowed below.
    '(deny file-read* (subpath "/tmp"))',
    '(deny file-read* (subpath "/private/tmp"))',
    '(deny file-read* (subpath "/var/folders"))',
    '(deny file-read* (subpath "/private/var/folders"))',
    `(allow file-read* file-write* (subpath ${seatbeltString(workdir)}))`,
    // The approved executable and script files it was declared with stay
    // readable; everything else under home does not.
    ...readable.map((path) => `(allow file-read* (literal ${seatbeltString(path)}))`),
    // No blanket write access to the shared temp areas: the callers point
    // TMPDIR/TEMP/TMP at the working directory, so a child that needs a
    // scratch file lands in the one directory it was granted, not in every
    // other program's temp space.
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
      'Sandbox is on but the working directory is the home directory, the temp directory, '
      + 'or above one of them, which would re-expose everything the sandbox hides; '
      + 'choose a narrower workdir',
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
        '--profile', sandboxProfileName(spec.ownerId),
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
