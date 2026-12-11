// Which package manager to use.
//
// Assuming npm is wrong often enough to matter: many machines have pnpm or yarn and
// no npm, and some have npm installed but not on the PATH the app inherits. Probing
// for each in turn and using the one that answers turns "no npm" into "here is the
// command for the manager you actually have".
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

export function planFor(spec: ManagerSpec, action: 'install' | 'uninstall' | 'latest', packageName: string): ManagerPlan {
  const template = action === 'install' ? spec.install : action === 'uninstall' ? spec.uninstall : spec.latest;
  return plan(spec, template, packageName);
}

export interface DetectionResult {
  manager: ManagerSpec | null;
  /** every manager that answered, with its version */
  found: { id: ManagerId; version: string | null }[];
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
    suggestion: found.length > 0
      ? ''
      : '没有找到 npm、pnpm 或 yarn。安装 Node.js 会一起装好 npm：https://nodejs.org',
  };
}
