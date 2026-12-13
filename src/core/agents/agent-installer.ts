// Executes catalog plans. Every process spawn goes through here, so there is one
// place that decides whether a command is allowed to run.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { resolveCommand } from './binary-locator.ts';
import { preflight, probeFrom, canProceed, type Check } from './preflight.ts';
import { PackageLock } from './package-lock.ts';
import {
  detectManager, planFor, findManager,
  type DetectionResult, type ManagerPlan, type ManagerSpec,
} from './package-manager.ts';
import { RuntimeManager } from './runtime-manager.ts';
import {
  CATALOG, findPackage, deriveState, parseVersion, mergeCatalog,
  planInstall, planLatestVersion, planUninstall, planVersionCheck, isSafeArgument,
  type AgentPackage, type CatalogEntryStatus,
} from './catalog.ts';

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
  run(command: string, args: string[], timeoutMs?: number, env?: Record<string, string>): Promise<CommandResult>;
}

/** Keeps captured output under the ceiling execFile's maxBuffer was given. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Windows environment keys are case-insensitive to the OS but not to a plain
 * object. process.env may enumerate "Path" while a test or an override supplies
 * "PATH"; reading only the exact spelling would then lose the value after a
 * spread. Lookups here are case-insensitive for that reason.
 */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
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
    env?: Record<string, string>,
  ): Promise<CommandResult> {
    // Per-plan variables (PNPM_HOME, YARN_GLOBAL_FOLDER) must not mutate the
    // runner: the next command may belong to a different manager.
    const childEnv = normalizePathKey(
      env ? { ...this.env, ...env } : { ...this.env },
      env ? envValue(env, 'PATH') : undefined,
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
        stderr: `拒绝执行：参数含有 shell 特殊字符：${shown}。`
          + 'cmd.exe 会在引号内重新解析这些字符，无法安全转义。',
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

  private result(error: { code?: string | number | null } | null, stdout: string | Buffer | null, stderr: string | Buffer | null): CommandResult {
    const notFound = Boolean(error && error.code === 'ENOENT');
    return {
      code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
      stdout: String(stdout ?? ''),
      stderr: String(stderr ?? ''),
      notFound,
    };
  }
}

export interface InstallOutcome {
  ok: boolean;
  /** what ran, so the interface can show it after the fact */
  command: string;
  detail: string;
  version: string | null;
}

/**
 * Installs, updates and removes agent CLIs.
 *
 * The runner is injected so tests never touch the machine, and so the caller (which
 * has a UI) can decide how much output to show. Nothing here decides *whether* to
 * run a command — that is the caller's job, after showing the person the exact
 * command line.
 */
export class AgentInstaller {
  runner: CommandRunner;
  catalog: AgentPackage[];
  /** one install/update/remove per package at a time */
  lock: PackageLock;
  /** environment used for PATH resolution; injected in tests */
  env: Record<string, string | undefined>;
  platform: string;
  /** cached manager detection; probing three managers per row is wasteful */
  private managerCache: DetectionResult | null = null;
  /**
   * Cached answer to `npm prefix --global`, keyed by the manager epoch so a
   * toolchain re-point invalidates it with the detection it belongs to.
   */
  private prefixCache: { epoch: number; promise: Promise<string | null> } | null = null;
  /**
   * The detection currently probing, shared by every caller that asks while it runs.
   *
   * Reading the catalog asks for the latest version of every npm entry at once, so
   * without this each row would launch its own npm/pnpm/yarn probes.
   */
  private managerPending: { epoch: number; promise: Promise<DetectionResult> } | null = null;
  /**
   * Bumped whenever a cached detection stops describing the machine, so a detection
   * whose probes were in flight across that change cannot write itself into the
   * cache afterwards.
   */
  private managerEpoch = 0;
  /** the private Node.js runtime, when one has been downloaded */
  runtime: RuntimeManager | null;
  /** directories searched before PATH, e.g. a Node install the person pointed at */
  extraDirs: string[];
  /** true when the runner was created here rather than injected; only then is it rebuilt */
  private runnerAuto: boolean;

  constructor(options: {
    runner?: CommandRunner;
    catalog?: AgentPackage[];
    lock?: PackageLock;
    env?: Record<string, string | undefined>;
    platform?: string;
    runtime?: RuntimeManager | null;
    extraDirs?: string[];
  } = {}) {
    // A downloaded runtime is the most reliable source, so it is stored before
    // anything else can shadow it.
    this.runtime = options.runtime ?? null;
    this.extraDirs = options.extraDirs ?? [];
    this.catalog = options.catalog ?? CATALOG;
    this.lock = options.lock ?? new PackageLock();
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    // The runner is built from searchDirs() so the two can never drift apart.
    this.runnerAuto = options.runner === undefined;
    this.runner = options.runner ?? new ProcessRunner({
      platform: this.platform,
      env: this.env,
      extraDirs: this.searchDirs(),
    });
  }

  /** Forgets the detected manager, e.g. after a runtime is installed or removed. */
  resetManagerCache(): void {
    this.managerCache = null;
    this.managerPending = null;
    this.prefixCache = null;
    this.managerEpoch += 1;
  }

  /**
   * Directories a bare `node`/`npm` is resolved through, in order.
   *
   * The private runtime comes first: its bin directory holds the exact Node.js and
   * npm the app downloaded, and a machine with no system Node has nothing else to
   * find. The person's own directories follow, then PATH (inside ProcessRunner).
   * This is what makes the runtime's `binDir` real rather than decorative — before
   * it existed here, `manager()` could detect the runtime's npm by absolute path
   * while the install itself spawned a bare `npm` that resolved to nothing.
   */
  searchDirs(): string[] {
    const runtime = this.runtime?.installed()?.paths.binDir ?? null;
    // pnpm's PNPM_HOME/bin and yarn's prefix/bin both live under the runtime
    // root; the global homes themselves are not executable directories.
    const root = this.runtimeRoot();
    const pinnedBins = root ? [join(root, 'bin'), join(root, 'pnpm', 'bin')] : [];
    const ordered: string[] = [];
    for (const dir of [runtime, ...pinnedBins, ...this.extraDirs]) {
      if (!dir || dir.trim().length === 0 || ordered.includes(dir)) continue;
      ordered.push(dir);
    }
    return ordered;
  }

  /** The app-owned runtime root, or null when the host did not supply one. */
  private runtimeRoot(): string | null {
    return this.runtime?.rootPath ?? null;
  }

  /**
   * Builds the one-command environment a plan needs.
   *
   * The runner merges this over its inherited environment; PATH is rebuilt from
   * the installer's own copy so the pinned bin directory is visible to both the
   * manager and anything it spawns. pnpm 10+ refuses an install or removal when
   * its global bin directory is absent from PATH.
   */
  private planEnvironment(plan: ManagerPlan): Record<string, string> | undefined {
    if (!plan.env && !plan.pathPrepend?.length) return undefined;
    const env: Record<string, string> = { ...(plan.env ?? {}) };
    if (plan.pathPrepend?.length) {
      const separator = this.platform === 'win32' ? ';' : ':';
      const current = envValue(this.env, 'PATH') ?? '';
      env['PATH'] = [...plan.pathPrepend, ...(current ? [current] : [])].join(separator);
    }
    return env;
  }

  /**
   * True when a pinned home still contains an installed CLI.
   *
   * Hidden manager metadata (.yarn-integrity, .modules.yaml) is not a package.
   * pnpm 11 leaves an empty `global/v11` directory after the last removal; that is
   * not a package either. A non-empty layout we do not recognise returns true so
   * cleanup never deletes files it does not understand.
   */
  private homeHasPackages(manager: 'pnpm' | 'yarn', home: string): boolean {
    const hasVisibleEntry = (dir: string): boolean => {
      try {
        return readdirSync(dir, { withFileTypes: true }).some((entry) => !entry.name.startsWith('.'));
      } catch {
        return true;
      }
    };
    if (manager === 'yarn') {
      const modules = join(home, 'node_modules');
      return existsSync(modules) ? hasVisibleEntry(modules) : false;
    }
    const global = join(home, 'global');
    if (!existsSync(global)) return false;
    let unknown = false;
    try {
      for (const major of readdirSync(global, { withFileTypes: true })) {
        if (!major.isDirectory()) { unknown = true; continue; }
        const majorPath = join(global, major.name);
        const direct = join(majorPath, 'node_modules');
        if (existsSync(direct)) {
          if (hasVisibleEntry(direct)) return true;
          continue;
        }
        for (const slot of readdirSync(majorPath, { withFileTypes: true })) {
          if (!slot.isDirectory()) { unknown = true; continue; }
          const modules = join(majorPath, slot.name, 'node_modules');
          if (!existsSync(modules)) { unknown = true; continue; }
          if (hasVisibleEntry(modules)) return true;
        }
      }
    } catch {
      return true;
    }
    // Empty version directories are what pnpm 11 leaves behind. Keep anything
    // non-empty whose shape we do not recognise.
    return unknown;
  }

  /** Removes an app-owned directory, but never the runtime root itself. */
  private removeOwnedTree(dir: string): void {
    const root = this.runtimeRoot();
    if (!root) return;
    const rootPath = resolve(root);
    const target = resolve(dir);
    const boundary = rootPath.endsWith(sep) ? rootPath : rootPath + sep;
    if (target === rootPath || !target.startsWith(boundary)) return;
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // Best effort: a locked file leaves the directory for the next cleanup.
    }
  }

  /** Removes an empty managed directory; a shared bin dir may still hold shims. */
  private removeIfEmpty(dir: string): void {
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // Best effort: a leftover empty directory is harmless and never fails an
      // uninstall that already succeeded.
    }
  }

  /**
   * Cleans a manager's pinned global home after an uninstall.
   *
   * The home is removed recursively only when it no longer contains a package.
   * Otherwise the uninstall may have removed one of several CLIs; deleting the
   * whole home would silently remove the others. Shared entries such as bin are
   * removed only when empty.
   */
  private cleanupManagedDirs(plan: ManagerPlan): void {
    const dirs = plan.cleanup ?? [];
    const home = dirs[0];
    if (home && (plan.manager.id === 'pnpm' || plan.manager.id === 'yarn')) {
      if (!this.homeHasPackages(plan.manager.id, home)) this.removeOwnedTree(home);
    }
    for (const dir of dirs) this.removeIfEmpty(dir);
  }

  /**
   * Rebuilds the search path after the private runtime changed on disk.
   *
   * The runner's directories are a snapshot taken at construction; a runtime
   * downloaded after startup would otherwise only be visible to `manager()`, whose
   * probe uses an absolute path, while every actual command still spawned the
   * system npm or nothing at all.
   */
  refreshRuntime(): void {
    if (this.runnerAuto) {
      this.runner = new ProcessRunner({
        platform: this.platform,
        env: this.env,
        extraDirs: this.searchDirs(),
      });
    }
    this.resetManagerCache();
  }

  /** Points the installer at a runtime manager and refreshes the search path. */
  setRuntime(runtime: RuntimeManager | null): void {
    this.runtime = runtime;
    this.refreshRuntime();
  }

  /**
   * Re-points the directories searched before PATH, rebuilding the runner.
   *
   * The runner is built from extraDirs so the two can never drift apart; this is
   * the only way to change them after construction. Used when the person points
   * the app at a Node install that PATH does not reach — rebuilding the whole
   * installer would silently drop the injected env, platform, catalog and log.
   */
  setExtraDirs(dirs: string[]): void {
    this.extraDirs = dirs;
    // Only an auto-built runner can be re-pointed; an injected one belongs to
    // its owner (usually a test), and swapping it away would break that contract.
    if (this.runnerAuto) {
      // The rebuilt runner inherits this instance's env and platform, so a
      // re-pointed runner still resolves through the same environment the
      // installer records — otherwise the new dirs would be searched with a
      // fresh process.env and silently diverge from this.env. searchDirs() also
      // keeps the private runtime's bin directory first.
      this.runner = new ProcessRunner({
        platform: this.platform,
        env: this.env,
        extraDirs: this.searchDirs(),
      });
    }
    // The manager was detected against the old directories; keeping it would
    // report a stale version and could run installs with a manager that no
    // longer resolves.
    this.resetManagerCache();
  }

  /**
   * Picks the package manager, preferring the private runtime.
   *
   * The private runtime is checked first because it is the one source guaranteed to
   * exist, be on a path the app controls, and match the version the installers expect.
   *
   * The probes are awaited, so a detection can finish after the directories have
   * been re-pointed underneath it. `epoch` is read before probing and re-checked
   * before storing: a result gathered against old directories is returned to its
   * own caller but never cached, or the next caller would be handed a manager that
   * the current directories do not resolve to.
   */
  async manager(): Promise<DetectionResult> {
    if (this.managerCache) return this.managerCache;
    const epoch = this.managerEpoch;
    // Concurrent callers share one probe run instead of each starting their own.
    if (this.managerPending && this.managerPending.epoch === epoch) {
      return this.managerPending.promise;
    }
    const probe = (async (): Promise<DetectionResult> => {
      const cacheable = () => epoch === this.managerEpoch;

      // A downloaded runtime ships its own npm; use it directly.
      const private_ = this.runtime?.installed();
      if (private_) {
        const spec = findManager('npm');
        if (spec) {
          const result = await this.runner.run(private_.paths.npm ?? 'npm', ['--version'], 10_000);
          if (!result.notFound && result.code === 0) {
            this.log?.('package manager: private runtime', private_.version);
            const detected: DetectionResult = {
              manager: spec,
              found: [{ id: 'npm', version: parseVersion(`${result.stdout}${result.stderr}`) }],
              source: 'runtime',
              suggestion: '',
            };
            if (cacheable()) this.managerCache = detected;
            return detected;
          }
        }
      }

      const detected = await detectManager(
        (command, args) => this.runner.run(command, args, 10_000),
        parseVersion,
      );
      if (cacheable()) this.managerCache = detected;
      if (detected.manager) {
        this.log?.(`package manager: ${detected.manager.id}`);
      } else {
        this.log?.('package manager: none found');
      }
      return detected;
    })();
    this.managerPending = { epoch, promise: probe };
    try {
      return await probe;
    } finally {
      if (this.managerPending?.promise === probe) this.managerPending = null;
    }
  }

  /**
   * The prefix a global npm install must target, or null when it cannot be known.
   *
   * The private runtime's own tree is known without asking anyone: its npm belongs
   * to the app, and the binaries it installs must stay there for `locate()` to find
   * them. For the system npm the value is asked from npm itself (`npm prefix
   * --global`), because guessing from the executable path breaks the moment Node
   * was installed by nvm, Homebrew, a portable zip, or with a `npm_config_prefix`
   * override. An explicit `--prefix` is what makes that destination true rather
   * than an inference npm is free to change.
   *
   * Returns null for pnpm/yarn (they reject npm-only flags) and when no answer can
   * be obtained; callers then fall back to npm's own default.
   */
  async npmPrefix(detection: DetectionResult): Promise<string | null> {
    if (detection.manager?.id !== 'npm') return null;
    if (detection.source === 'runtime') {
      return this.runtime?.installed()?.paths.prefix ?? null;
    }
    // An inherited override is authoritative: npm itself would read this value, so
    // asking `npm prefix` would only echo it back after a subprocess.
    const envPrefix = (this.env['npm_config_prefix'] ?? this.env['NPM_CONFIG_PREFIX'] ?? '').trim();
    if (envPrefix) return envPrefix;
    if (!this.prefixCache || this.prefixCache.epoch !== this.managerEpoch) {
      const epoch = this.managerEpoch;
      const promise = (async (): Promise<string | null> => {
        const result = await this.runner.run('npm', ['prefix', '--global'], 10_000);
        if (result.notFound || result.code !== 0) return null;
        // npm may emit warnings before the answer; the last non-empty line is the path.
        const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const prefix = lines.length > 0 ? lines[lines.length - 1]! : '';
        // A prefix is a directory. Anything else (a version banner from a misbehaving
        // shim, empty output) would become a nonsense destination for npm, so accept
        // the answer only when it is an absolute path.
        return /^([A-Za-z]:[\\/]|\\\\|\/)/.test(prefix) ? prefix : null;
      })();
      this.prefixCache = { epoch, promise };
      // A failed lookup must not pin the null forever: the next caller may run after
      // the toolchain has been repaired. (A successful answer stays cached with the
      // detection it belongs to; resetManagerCache clears both.) The rejection side
      // is handled here as well so this bookkeeping callback never becomes an
      // unhandled rejection; the awaiting caller still observes the error.
      promise.then(
        (prefix) => {
          if (prefix === null && this.prefixCache?.promise === promise) this.prefixCache = null;
        },
        () => {},
      );
    }
    return this.prefixCache.promise;
  }

  /** Optional diagnostic sink, injected by the host. */
  log?: (step: string, detail?: string) => void;

  /**
   * Environment checks to run before an install.
   *
   * Probing Node and npm here means the person is told "npm is missing" in plain
   * words instead of watching a 300-second command fail. When a package is given,
   * its declared Node floor is checked too: a package can need a newer Node than
   * the generic minimum, and installing it on an older one would succeed and then
   * fail at run time.
   */
  async checkEnvironment(pkg?: AgentPackage): Promise<Check[]> {
    const node = await this.runner.run('node', ['--version'], 10_000);
    const detection = await this.manager();
    const managerProbe = detection.found[0]
      ? { found: true, version: detection.found[0].version, output: detection.found[0].version ?? '' }
      : { found: false, version: null, output: '' };
    const checks = preflight({
      platform: this.platform,
      node: probeFrom(node.code, node.stdout, node.stderr),
      npm: managerProbe,
      minimumNodeVersion: pkg?.minimumNodeVersion ?? null,
    });
    // Name the manager that was chosen, so the message is actionable on a machine
    // that has pnpm but no npm.
    return checks.map((check) =>
      check.id === 'npm' && detection.manager
        ? { ...check, title: `${detection.manager.label} ${detection.found[0]?.version ?? ''}`.trim() }
        : check,
    );
  }

  /**
   * Where the binary actually is, including directories outside PATH.
   *
   * A global install puts the binary somewhere the current process may not search,
   * which used to look like "installed but not detected".
   */
  locate(pkg: AgentPackage): { path: string | null; outsidePath: boolean; foundIn: string | null; searched: string[] } {
    // searchDirs(), not extraDirs: a global install run by the private runtime's
    // npm lands in that runtime's own bin directory, which PATH does not contain.
    return resolveCommand(pkg.binary, this.env['PATH'] ?? '', this.platform, this.env, this.searchDirs());
  }

  /**
   * Merges entries from a user-supplied document into the catalog.
   * Returns the problems it found; a bad entry is skipped, never guessed at.
   */
  mergeUserCatalog(document: unknown): string[] {
    const { entries, errors } = mergeCatalog(this.catalog, document);
    this.catalog = entries;
    return errors;
  }

  /** Reads the installed version, or null when the binary is missing. */
  async installedVersion(pkg: AgentPackage): Promise<string | null> {
    const plan = planVersionCheck(pkg);
    let result = await this.runner.run(plan.command, plan.args, 10_000);

    // The binary can exist outside PATH — for example right after a global install.
    // Trying the resolved path turns "not detected" into a real answer.
    if (result.notFound) {
      const located = this.locate(pkg);
      if (!located.path) return null;
      result = await this.runner.run(located.path, plan.args, 10_000);
      if (result.notFound) return null;
    }
    const version = parseVersion(`${result.stdout}\n${result.stderr}`);
    // Any completed process proves the binary exists; '' means "installed, version
    // unreadable". A non-zero exit is not proof of absence — and treating it as such
    // would offer to install a package that is already on disk.
    return version ?? '';
  }

  /** Asks the registry for the newest version. Null when the tool has no registry. */
  async latestVersion(pkg: AgentPackage): Promise<string | null> {
    if (pkg.kind !== 'npm' || !pkg.packageName) return null;
    const detection = await this.manager();
    if (!detection.manager) return null;
    const plan = planFor(detection.manager, 'latest', pkg.packageName);
    const result = await this.runner.run(plan.command, plan.args, 30_000);
    if (result.code !== 0) return null;
    return parseVersion(result.stdout);
  }

  /** The whole catalog with the state of each entry on this machine. */
  async status(): Promise<CatalogEntryStatus[]> {
    return Promise.all(
      this.catalog.map(async (pkg) => {
        const installed = await this.installedVersion(pkg);
        const latest = pkg.kind === 'npm' ? await this.latestVersion(pkg) : null;
        // '' is kept for the state decision: a binary that answered but printed no
        // version is installed, not absent. Only the displayed version is nulled.
        const state = deriveState(pkg, installed, latest);
        return {
          pkg,
          state,
          installedVersion: installed === '' ? null : installed,
          latestVersion: latest,
          detail: state === 'unreadable' ? '已安装，但版本号不可读' : '',
        };
      }),
    );
  }

  /** Installs one package. Returns what ran and whether it worked. */
  async install(id: string): Promise<InstallOutcome> {
    const pkg = findPackage(id) ?? this.catalog.find((p) => p.id === id) ?? null;
    if (!pkg) return { ok: false, command: '', detail: `目录中没有 ${id}`, version: null };

    // A package with no automatic installer is refused before anything is probed:
    // there is no point asking the toolchain about work it cannot do.
    if (pkg.kind !== 'npm' || !pkg.packageName) {
      return {
        ok: false,
        command: '',
        detail: `「${pkg.name}」没有自动安装方式，请按官方文档手动安装。`,
        version: null,
      };
    }

    const detection = await this.manager();
    if (!detection.manager) {
      return { ok: false, command: '', detail: detection.suggestion, version: null };
    }
    const plan = planFor(detection.manager, 'install', pkg.packageName, {
      prefix: await this.npmPrefix(detection),
      runtimeRoot: this.runtimeRoot(),
    });

    // Fail before touching the filesystem if the toolchain is missing or too old
    // for this particular package.
    const checks = await this.checkEnvironment(pkg);
    if (!canProceed(checks)) {
      const blocking = checks.filter((check) => check.outcome === 'fail');
      return {
        ok: false,
        command: '',
        detail: blocking.map((c) => `${c.title} — ${c.detail}`).join('\n'),
        version: null,
      };
    }

    // Global installs share one directory tree. Serialise them all, not just the
    // same package: staging in one prefix can otherwise collide.
    const result = await this.lock.run('global-package-tree', `install ${pkg.id}`, () =>
      this.runner.run(plan.command, plan.args, 300_000, this.planEnvironment(plan)),
    );
    if (result.code !== 0) {
      return {
        ok: false,
        command: plan.display,
        detail: (result.stderr || result.stdout || '安装失败').trim().slice(0, 500),
        version: null,
      };
    }
    const version = await this.installedVersion(pkg);
    return {
      ok: true,
      command: plan.display,
      detail: version ? `已安装 ${version}` : '安装完成',
      version,
    };
  }

  /** Updates one package by running the same global install again. */
  async update(id: string): Promise<InstallOutcome> {
    return this.install(id);
  }

  /** Removes one package. */
  async remove(id: string): Promise<InstallOutcome> {
    const pkg = findPackage(id) ?? this.catalog.find((p) => p.id === id) ?? null;
    if (!pkg) return { ok: false, command: '', detail: `目录中没有 ${id}`, version: null };

    if (pkg.kind !== 'npm' || !pkg.packageName) {
      return {
        ok: false,
        command: '',
        detail: `「${pkg.name}」没有自动卸载方式，请按官方文档手动卸载。`,
        version: null,
      };
    }

    const detection = await this.manager();
    if (!detection.manager) {
      return { ok: false, command: '', detail: detection.suggestion, version: null };
    }
    const plan = planFor(detection.manager, 'uninstall', pkg.packageName, {
      prefix: await this.npmPrefix(detection),
      runtimeRoot: this.runtimeRoot(),
    });

    const result = await this.lock.run('global-package-tree', `remove ${pkg.id}`, () =>
      this.runner.run(plan.command, plan.args, 120_000, this.planEnvironment(plan)),
    );
    if (result.code !== 0) {
      return {
        ok: false,
        command: plan.display,
        detail: (result.stderr || result.stdout || '卸载失败').trim().slice(0, 500),
        version: null,
      };
    }
    this.cleanupManagedDirs(plan);
    return { ok: true, command: plan.display, detail: '已卸载', version: null };
  }

  /**
   * The command install or uninstall would run right now, for the confirmation box.
   *
   * It is built from the manager that will actually execute it: a pnpm-only machine
   * must not be shown an npm line it never runs. Falls back to the npm recipe when no
   * manager answers, because that is the canonical recipe the catalog describes; the
   * install itself refuses before spawning anything and explains the missing toolchain.
   */
  async previewCommand(pkg: AgentPackage, action: 'install' | 'uninstall'): Promise<string | null> {
    if (pkg.kind !== 'npm' || !pkg.packageName) return null;
    const detection = await this.manager();
    const plan = detection.manager
      ? planFor(detection.manager, action, pkg.packageName, {
        prefix: await this.npmPrefix(detection),
        runtimeRoot: this.runtimeRoot(),
      })
      : action === 'install' ? planInstall(pkg) : planUninstall(pkg);
    return plan ? plan.display : null;
  }
}
