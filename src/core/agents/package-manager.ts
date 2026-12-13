// Which package manager to use.
//
// Assuming npm is wrong often enough to matter: many machines have pnpm or yarn and
// no npm, and some have npm installed but not on the PATH the app inherits. Probing
// for each in turn and using the one that answers turns "no npm" into "here is the
// command for the manager you actually have".
import { join } from 'node:path';
import { formatCommand } from './catalog.ts';

export type ManagerId = 'npm' | 'pnpm' | 'yarn';

export interface ManagerSpec {
  id: ManagerId;
  /** the command that proves it is present */
  probe: string[];
  /** global install arguments, with `{pkg}` replaced by the package name */
  install: string[];
  uninstall: string[];
  /** asks the registry for the newest version */
  latest: string[];
  /** what the person installs to get this manager */
  homepage: string;
  label: string;
}

export const MANAGERS: ManagerSpec[] = [
  {
    id: 'npm',
    label: 'npm',
    probe: ['--version'],
    install: ['install', '--global', '{pkg}'],
    uninstall: ['uninstall', '--global', '{pkg}'],
    latest: ['view', '{pkg}', 'version'],
    homepage: 'https://nodejs.org',
  },
  {
    id: 'pnpm',
    label: 'pnpm',
    probe: ['--version'],
    install: ['add', '--global', '{pkg}'],
    uninstall: ['remove', '--global', '{pkg}'],
    latest: ['view', '{pkg}', 'version'],
    homepage: 'https://pnpm.io/installation',
  },
  {
    id: 'yarn',
    label: 'yarn',
    probe: ['--version'],
    install: ['global', 'add', '{pkg}'],
    uninstall: ['global', 'remove', '{pkg}'],
    latest: ['info', '{pkg}', 'version'],
    homepage: 'https://yarnpkg.com/getting-started/install',
  },
];

export function findManager(id: string): ManagerSpec | null {
  return MANAGERS.find((m) => m.id === id) ?? null;
}

/** Fills `{pkg}` in an argument list. */
export function fillPackage(args: string[], packageName: string): string[] {
  return args.map((arg) => arg.replace('{pkg}', packageName));
}

export interface ManagerPlan {
  manager: ManagerSpec;
  command: string;
  args: string[];
  display: string;
  /**
   * Environment variables this plan needs.
   *
   * pnpm and yarn have no npm-style `--prefix`; their global homes are chosen
   * through environment variables instead. The runner merges these over the
   * inherited environment for this one command.
   */
  env?: Record<string, string>;
  /**
   * Directories that must precede the inherited PATH for this command.
   *
   * pnpm 10+ refuses an install or removal when its global bin directory is not
   * on PATH. The installer merges this ahead of its own PATH for this one command.
   */
  pathPrepend?: string[];
  /**
   * App-owned directories the command may create. After a successful uninstall,
   * the manager's home is removed when it no longer holds another package; other
   * entries are removed only when empty. pnpm's bin lives inside its home; yarn's
   * bin is shared, so it is never removed while a shim remains.
   */
  cleanup?: string[];
}

function plan(spec: ManagerSpec, template: string[], packageName: string): ManagerPlan {
  const args = fillPackage(template, packageName);
  return {
    manager: spec,
    command: spec.id,
    args,
    display: formatCommand(spec.id, args),
  };
}

export interface PlanOptions {
  /**
   * npm's global prefix, passed as `--prefix=<dir>`.
   *
   * npm otherwise derives the prefix from where its own executable sits, which is
   * not a contract: a portable Node tree, a shim on PATH, or a `npm_config_prefix`
   * inherited from the parent can each point somewhere else. An explicit prefix is
   * the only way preview and execution can promise the same destination.
   *
   * Only npm understands this flag; pnpm and yarn are pinned through
   * `runtimeRoot` instead.
   */
  prefix?: string | null;
  /**
   * The app-owned directory that holds the private Node.js runtime.
   *
   * pnpm and yarn cannot take npm's `--prefix`. Left alone they install into the
   * manager's own per-user global store, which contradicts the store's "private
   * Node runtime" promise and leaves files behind that the app does not track.
   * They are therefore pointed at directories under this root:
   *
   * - pnpm: `PNPM_HOME=<root>/pnpm`, `--global-bin-dir=<root>/pnpm/bin`
   * - yarn: `YARN_GLOBAL_FOLDER=<root>/yarn-global`, `YARN_PREFIX=<root>`
   *
   * pnpm's shim directory must equal PNPM_HOME's own `bin`: `pnpm remove` has no
   * `--global-bin-dir` flag and checks/cleans that default. Pointing install at a
   * different directory made removal fail its PATH check and left stale shims.
   * Yarn places its shims in `<root>/bin` (`prefix/bin`). The installer searches
   * both directories and prepends the executing manager's one to PATH; pnpm 10+
   * requires it. Null when no private runtime is configured.
   */
  runtimeRoot?: string | null;
}

export function planFor(
  spec: ManagerSpec,
  action: 'install' | 'uninstall' | 'latest',
  packageName: string,
  options: PlanOptions = {},
): ManagerPlan {
  const template = action === 'install' ? spec.install : action === 'uninstall' ? spec.uninstall : spec.latest;
  const args = fillPackage(template, packageName);
  const plan: ManagerPlan = {
    manager: spec,
    command: spec.id,
    args,
    display: '',
  };
  if (action !== 'latest') {
    if (spec.id === 'npm' && options.prefix) {
      // Keep `--prefix` in one argument so a path containing spaces survives the
      // Windows cmd.exe hop as a single token; the runner quotes each argument.
      const globalAt = args.indexOf('--global');
      args.splice(globalAt >= 0 ? globalAt + 1 : args.length, 0, `--prefix=${options.prefix}`);
    } else if (spec.id === 'pnpm' && options.runtimeRoot) {
      // pnpm installs package contents under PNPM_HOME and links command shims
      // into global-bin-dir. Only `add` accepts the bin-dir flag; `remove` rejects
      // it and falls back to PNPM_HOME/bin — which also must be on PATH — so the
      // shim directory is PNPM_HOME/bin for both operations. Using a different
      // directory failed removal and left stale shims after a successful install.
      const home = join(options.runtimeRoot, 'pnpm');
      const binDir = join(home, 'bin');
      if (action === 'install') {
        const globalAt = args.indexOf('--global');
        args.splice(globalAt >= 0 ? globalAt + 1 : args.length, 0, `--global-bin-dir=${binDir}`);
      }
      plan.env = { PNPM_HOME: home };
      plan.pathPrepend = [binDir];
      plan.cleanup = [home];
    } else if (spec.id === 'yarn' && options.runtimeRoot) {
      // Yarn 1 keeps package contents under its global folder and shims under
      // <prefix>/bin. Both variables are needed: pinning only the global folder
      // would still leave the executables in the user's Yarn prefix. PATH is
      // prepended for symmetry with pnpm and so child tools see the new shims.
      const binDir = join(options.runtimeRoot, 'bin');
      plan.env = {
        YARN_GLOBAL_FOLDER: join(options.runtimeRoot, 'yarn-global'),
        YARN_PREFIX: options.runtimeRoot,
      };
      plan.pathPrepend = [binDir];
      plan.cleanup = [join(options.runtimeRoot, 'yarn-global'), binDir];
    }
  }
  plan.display = formatCommand(spec.id, args);
  return plan;
}

export interface DetectionResult {
  manager: ManagerSpec | null;
  /** every manager that answered, with its version */
  found: { id: ManagerId; version: string | null }[];
  /**
   * Where the winning manager came from: the app's private runtime, the machine's
   * own toolchain, or nowhere. The prefix an npm install must target depends on
   * this — the private runtime's tree, not the system npm's.
   */
  source: 'runtime' | 'system' | null;
  /**
   * What a person should install when nothing answers.
   *
   * Empty when a manager *was* found. It used to be a fixed string that was set
   * unconditionally, so any consumer that rendered it without first checking
   * `manager` told the person "npm was not found" on a machine where npm had just
   * answered its version probe.
   */
  suggestion: string;
}

/**
 * Picks the first manager that answers its version probe.
 *
 * Order matters: npm first because it is what most recipes assume, then pnpm, then
 * yarn. A manager that exists but fails its probe is treated as absent — a broken
 * install is not better than a missing one.
 */
export async function detectManager(
  run: (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string; notFound: boolean }>,
  parseVersion: (text: string) => string | null,
): Promise<DetectionResult> {
  const found: { id: ManagerId; version: string | null }[] = [];
  for (const spec of MANAGERS) {
    const result = await run(spec.id, spec.probe);
    if (result.notFound || result.code !== 0) continue;
    found.push({ id: spec.id, version: parseVersion(`${result.stdout}\n${result.stderr}`) });
  }
  return {
    manager: found.length > 0 ? (findManager(found[0]!.id) ?? null) : null,
    found,
    source: found.length > 0 ? 'system' : null,
    suggestion: found.length > 0
      ? ''
      : '没有找到 npm、pnpm 或 yarn。安装 Node.js 会一起装好 npm：https://nodejs.org',
  };
}
