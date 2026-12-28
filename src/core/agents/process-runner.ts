// Real process runner for catalog plans and worktree git commands.
//
// Every spawn of an external tool goes through here, so there is one place that
// decides whether a command is allowed to run, how Windows `.cmd` shims are
// invoked, and how much output is kept.
import { execFile, spawn } from 'node:child_process';
import { resolveCommand } from './binary-locator.ts';
import { isSafeArgument } from './catalog.ts';
import { stripCoverageEnv } from '../child-env.ts';
import { t } from '../i18n.ts';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /** true when the executable could not be started at all */
  notFound: boolean;
}

export interface CommandRunner {
  /**
   * Runs one command. `env` is merged over the runner's inherited environment for
   * this call only, so a pnpm/yarn plan can pin its global home without leaking
   * that setting into the next command.
   */
  run(
    command: string,
    args: string[],
    timeoutMs?: number,
    env?: Record<string, string | undefined>,
  ): Promise<CommandResult>;
}

/** Keeps captured output under the ceiling execFile's maxBuffer was given. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Windows environment keys are case-insensitive to the OS but not to a plain
 * object. process.env may enumerate "Path" while a test or an override supplies
 * "PATH"; reading only the exact spelling would then lose the value after a
 * spread. Lookups here are case-insensitive for that reason.
 */
export function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === wanted);
  return key === undefined ? undefined : env[key];
}

/**
 * Collapses duplicate PATH spellings after an environment merge.
 *
 * A child environment cannot usefully carry both Path and PATH: which one wins is
 * not something to depend on. The plan's value wins, then the inherited value.
 */
function normalizePathKey(
  env: Record<string, string | undefined>,
  preferred: string | undefined,
): Record<string, string | undefined> {
  const keys = Object.keys(env).filter((key) => key.toLowerCase() === 'path');
  if (keys.length <= 1) return env;
  const value = preferred ?? envValue(env, 'PATH');
  for (const key of keys) delete env[key];
  if (value !== undefined) env['PATH'] = value;
  return env;
}

function capped(current: string, chunk: string | Buffer): string {
  const next = current + String(chunk);
  return next.length > MAX_OUTPUT ? next.slice(0, MAX_OUTPUT) : next;
}

/**
 * Runs a real process. Output is captured, never inherited.
 *
 * On Windows `npm`, `pnpm` and `yarn` are `.cmd` files, and `execFile` does *not*
 * apply PATHEXT — spawning `npm` there fails with ENOENT even though `npm.cmd` is
 * on the PATH. A bare name is therefore resolved to an absolute path first and the
 * absolute path is what gets executed. A `.cmd`/`.bat` cannot be spawned at all
 * (EINVAL), so those go through cmd.exe in shell mode; see run().
 */
export class ProcessRunner implements CommandRunner {
  platform: string;
  env: Record<string, string | undefined>;
  /** directories searched before PATH, e.g. a Node install the person pointed at */
  extraDirs: string[];

  constructor(options: {
    platform?: string;
    env?: Record<string, string | undefined>;
    extraDirs?: string[];
  } = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.extraDirs = options.extraDirs ?? [];
  }

  /** Absolute path for a bare command name, or the name itself when already absolute. */
  private resolve(command: string, env: Record<string, string | undefined>): string {
    if (!command || command.includes('/') || command.includes('\\')) return command;
    const report = resolveCommand(command, envValue(env, 'PATH') ?? '', this.platform, env, this.extraDirs);
    return report.path ?? command;
  }

  run(
    command: string,
    args: string[],
    timeoutMs = 30_000,
    env?: Record<string, string | undefined>,
  ): Promise<CommandResult> {
    // Per-plan variables (PNPM_HOME, YARN_GLOBAL_FOLDER) must not mutate the
    // runner: the next command may belong to a different manager. An explicit
    // `undefined` removes an inherited variable; this is how the installer strips
    // secret-shaped names before running third-party package lifecycle scripts.
    const merged: Record<string, string | undefined> = { ...this.env };
    for (const [name, value] of Object.entries(env ?? {})) {
      const matches = Object.keys(merged).filter((key) => key.toLowerCase() === name.toLowerCase());
      for (const key of matches) delete merged[key];
      if (value !== undefined) merged[name] = value;
    }
    const childEnv = stripCoverageEnv(
      normalizePathKey(merged, env ? envValue(env, 'PATH') : undefined),
    );
    const executable = this.resolve(command, childEnv);
    // Windows cannot spawn a .cmd/.bat shim directly: execFile of one fails with
    // EINVAL. It goes through cmd.exe instead, which is what typing the name in a
    // terminal does anyway. A raw join would let a path or argument containing a
    // space be split by cmd's own quote rules (for example
    // --prefix=C:\Users\Me\AppData\Roaming\npm).
    const isShim = this.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);
    if (!isShim) {
      return new Promise((resolve) => {
        execFile(
          executable,
          args,
          {
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
            // The child must inherit this runner's environment, or a re-pointed
            // runner would resolve through a fresh process.env and diverge from
            // the env the installer records for locating commands.
            env: childEnv,
          },
          (error, stdout, stderr) => resolve(this.result(error, stdout, stderr)),
        );
      });
    }
    // A shim is the dangerous case: cmd.exe parses the finished line *after* the
    // quoting, so & | < > ^ " % and a newline can start or redirect a second
    // command however each part is escaped (verified against npm-style `%*`
    // shims and `%~1` shims on this machine). There is no escaping scheme that
    // holds for both, so such an argument is refused here, before a process is
    // created. Real arguments are unaffected: flags, package names, and paths
    // containing spaces or backslashes all pass, which is what
    // --prefix=C:\Users\Me\AppData\Roaming\npm needs.
    const unsafe = [executable, ...args].filter((part) => !isSafeArgument(part));
    if (unsafe.length > 0) {
      const shown = unsafe.map((part) => JSON.stringify(part)).join(' ');
      return Promise.resolve({
        code: 1,
        stdout: '',
        stderr: t('runner.unsafeArg', { shown }),
        notFound: false,
      });
    }
    // Nothing left can mean anything to cmd: quotes, carets, ampersands, pipes,
    // redirects, percent signs and newlines were refused above. Each part still
    // gets its own pair of quotes, which is all a path containing a space needs,
    // and the whole line gets the one outer pair that /s is documented to strip.
    const line = [executable, ...args].map((part) => `"${part}"`).join(' ');
    return new Promise((resolve) => {
      // spawn with verbatim arguments, rather than exec: exec would run this
      // through a second cmd.exe, and cmd parses twice. windowsVerbatimArguments
      // stops Node re-quoting a line that is already quoted the way cmd wants.
      const child = spawn(childEnv['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
        env: childEnv as NodeJS.ProcessEnv,
        timeout: timeoutMs,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d) => { stdout = capped(stdout, d); });
      child.stderr?.on('data', (d) => { stderr = capped(stderr, d); });
      child.on('error', (error) => {
        resolve({
          code: 1,
          stdout,
          stderr: stderr || String((error as Error)?.message ?? error),
          notFound: (error as NodeJS.ErrnoException).code === 'ENOENT',
        });
      });
      child.on('close', (code) => {
        resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr, notFound: false });
      });
    });
  }

  private result(
    error: { code?: string | number | null } | null,
    stdout: string | Buffer | null,
    stderr: string | Buffer | null,
  ): CommandResult {
    const notFound = Boolean(error && error.code === 'ENOENT');
    return {
      code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
      stdout: String(stdout ?? ''),
      stderr: String(stderr ?? ''),
      notFound,
    };
  }
}
