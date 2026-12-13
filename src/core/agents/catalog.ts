// The agent catalog: what can be installed, and the rules for installing it.
//
// Installing another tool means running someone else's installer, so this module
// keeps the *decision* separate from the *execution*: everything here is a pure
// function of the catalog entry, and the caller shows the resulting command before
// anything runs. That makes the dangerous part auditable and the interesting part
// testable.

export type PackageKind = 'npm' | 'manual';

export interface AgentPackage {
  id: string;
  name: string;
  publisher: string;
  description: string;
  kind: PackageKind;
  /** npm package name; null for a kind that cannot be installed automatically */
  packageName: string | null;
  /** the command that proves it is present */
  binary: string;
  /** arguments that make the binary print its version */
  versionArgs: string[];
  license: string;
  homepage: string | null;
  /**
   * The lowest Node.js this CLI runs on, when its package manifest declares one.
   * Global installs do not check `engines`, so without this an install would
   * succeed and the binary would fail only when the person first runs it.
   */
  minimumNodeVersion?: string | null;
  /**
   * False when the recipe has not been confirmed against the publisher's own
   * documentation. An unverified recipe is shown with a warning and is never
   * installed without an explicit confirmation, because a wrong package name is
   * how a supply-chain mistake happens.
   */
  verified: boolean;
  notes: string | null;
}

export type AgentState =
  | 'not-installed'
  | 'installed'
  | 'outdated'
  /** the binary exists and answered, but printed no version we could read */
  | 'unreadable'
  /** the catalog has no automatic installer for it */
  | 'manual';

export interface InstalledAgent {
  id: string;
  version: string | null;
  /** resolved path, when the platform reports one */
  path: string | null;
}

export interface CatalogEntryStatus {
  pkg: AgentPackage;
  state: AgentState;
  installedVersion: string | null;
  latestVersion: string | null;
  detail: string;
}

// --- the catalog -------------------------------------------------------------
//
// Only recipes confirmed against the publisher's documentation are `verified`.
// The rest stay `false` on purpose: a wrong package name installs the wrong code,
// and it is better to be visibly unsure than confidently wrong.

export const CATALOG: AgentPackage[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    publisher: 'Anthropic',
    description: 'Anthropic 的终端编码智能体。',
    kind: 'npm',
    packageName: '@anthropic-ai/claude-code',
    binary: 'claude',
    versionArgs: ['--version'],
    license: 'Proprietary (see publisher)',
    homepage: 'https://www.anthropic.com/claude-code',
    minimumNodeVersion: '18.0.0',
    verified: true,
    notes: null,
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    publisher: 'OpenAI',
    description: 'OpenAI 的终端编码智能体。',
    kind: 'npm',
    packageName: '@openai/codex',
    binary: 'codex',
    versionArgs: ['--version'],
    license: 'Apache-2.0',
    homepage: 'https://github.com/openai/codex',
    minimumNodeVersion: '16.0.0',
    verified: true,
    notes: null,
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    publisher: 'Google',
    description: 'Google 的终端 AI 助手。',
    kind: 'npm',
    packageName: '@google/gemini-cli',
    binary: 'gemini',
    versionArgs: ['--version'],
    license: 'Apache-2.0',
    homepage: 'https://github.com/google-gemini/gemini-cli',
    minimumNodeVersion: '20.0.0',
    verified: true,
    notes: null,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    publisher: 'OpenCode',
    description: '开源的终端智能体，可接多种模型服务商。',
    kind: 'npm',
    packageName: 'opencode-ai',
    binary: 'opencode',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: 'https://opencode.ai',
    verified: true,
    notes: null,
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    publisher: 'Qwen Team (Alibaba)',
    description: 'Qwen 团队的终端编码智能体。',
    kind: 'npm',
    packageName: '@qwen-code/qwen-code',
    binary: 'qwen',
    versionArgs: ['--version'],
    license: 'Apache-2.0',
    homepage: 'https://github.com/QwenLM/qwen-code',
    minimumNodeVersion: '22.0.0',
    verified: true,
    notes: null,
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    publisher: 'Moonshot AI',
    description: '月之暗面的终端智能体。',
    kind: 'npm',
    packageName: '@moonshot-ai/kimi-code',
    binary: 'kimi',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: 'https://github.com/MoonshotAI/kimi-code',
    // Its manifest declares node >=24.15.0, newer than the LTS most machines run.
    minimumNodeVersion: '24.15.0',
    verified: true,
    notes: null,
  },
  {
    id: 'pi',
    name: 'Pi',
    publisher: 'Mario Zechner (badlogic)',
    description: '开源的终端编码智能体（pi-mono 项目）。',
    kind: 'npm',
    packageName: '@mariozechner/pi-coding-agent',
    binary: 'pi',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: 'https://github.com/badlogic/pi-mono',
    minimumNodeVersion: '20.6.0',
    verified: true,
    notes: null,
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    publisher: 'Tencent',
    description: '腾讯的终端 AI 助手。',
    kind: 'npm',
    packageName: '@tencent-ai/codebuddy-code',
    binary: 'codebuddy',
    versionArgs: ['--version'],
    license: 'SEE LICENSE IN README.md',
    homepage: 'https://cnb.cool/codebuddy/codebuddy-code',
    verified: true,
    notes: null,
  },
  {
    id: 'grok',
    name: 'Grok CLI',
    publisher: 'xAI',
    description: 'xAI 的 Grok 命令行客户端。',
    kind: 'manual',
    packageName: null,
    binary: 'grok',
    versionArgs: ['--version'],
    license: '未知',
    homepage: null,
    verified: false,
    notes: '未找到 xAI 官方发布的 npm 包。请先核对官方文档，确认安装方式后再手动安装。',
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    publisher: 'DeepSeek',
    description: '本机正在使用的智能体运行时。',
    kind: 'manual',
    packageName: null,
    binary: 'dsh',
    versionArgs: ['--version'],
    license: '见发行说明',
    homepage: null,
    verified: false,
    notes: '通常随桌面版一起安装，不需要单独装。这里只做检测与版本显示。',
  },
];

export function findPackage(id: string): AgentPackage | null {
  return CATALOG.find((p) => p.id === id) ?? null;
}

/**
 * Validates one catalog entry supplied by the person.
 *
 * A user catalog exists because no shipped list can cover every agent, and because
 * guessing a package name is how the wrong code gets installed. Entries from a file
 * are therefore always unverified unless the file says otherwise, and every field is
 * checked before it can reach an installer.
 */
export function validateEntry(raw: unknown): { entry: AgentPackage | null; error: string | null } {
  if (typeof raw !== 'object' || raw === null) {
    return { entry: null, error: '目录项必须是一个对象' };
  }
  const value = raw as Record<string, unknown>;
  const text = (key: string): string | null => {
    const v = value[key];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
  };

  const id = text('id');
  if (!id) return { entry: null, error: '缺少 id' };
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    return { entry: null, error: `id「${id}」只能用小写字母、数字和连字符` };
  }

  const name = text('name');
  if (!name) return { entry: null, error: `「${id}」缺少 name` };

  const binary = text('binary');
  if (!binary) return { entry: null, error: `「${id}」缺少 binary（用于检测是否已安装的，不能为空）` };
  // A binary is a command name, never a path with shell metacharacters.
  if (/[\\/\s]/.test(binary)) {
    return { entry: null, error: `「${id}」的 binary 只能是命令名，不能是路径` };
  }
  if (!isSafeArgument(binary)) {
    return { entry: null, error: `「${id}」的 binary 含 shell 特殊字符，不能作为命令名` };
  }

  const kindRaw = text('kind') ?? 'manual';
  const kind: PackageKind = kindRaw === 'npm' ? 'npm' : 'manual';
  const packageName = kind === 'npm' ? text('packageName') : null;
  if (kind === 'npm' && !packageName) {
    return { entry: null, error: `「${id}」是 npm 类型，必须提供 packageName` };
  }
  if (packageName && !/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(packageName)) {
    return { entry: null, error: `「${id}」的 packageName「${packageName}」看起来不是合法的包名` };
  }

  // versionArgs reach an installer and end up on a command line, so they get the
  // same care as the binary name: an argument that cmd.exe would reinterpret is
  // refused at validation, before any installer can run it.
  const rawArgs = Array.isArray(value['versionArgs'])
    ? value['versionArgs'].filter((a): a is string => typeof a === 'string')
    : ['--version'];
  if (rawArgs.some((arg) => !isSafeArgument(arg))) {
    return {
      entry: null,
      error: `「${id}」的 versionArgs 含命令行特殊字符（" & | < > ^ % 或换行），这些字符无法安全转义，请改为普通参数如 ["--version"]`,
    };
  }

  return {
    entry: {
      id,
      name,
      publisher: text('publisher') ?? '未注明',
      description: text('description') ?? '',
      kind,
      packageName,
      binary,
      versionArgs: rawArgs.length > 0 ? rawArgs : ['--version'],
      license: text('license') ?? '未注明',
      homepage: text('homepage'),
      // A file cannot vouch for itself.
      verified: false,
      notes: text('notes') ?? '来自你的自定义目录，未经验证。确认命令来自官方文档再执行。',
    },
    error: null,
  };
}

export interface CatalogLoadResult {
  entries: AgentPackage[];
  errors: string[];
}

/**
 * Merges the built-in catalog with entries parsed from a JSON document.
 *
 * Built-in entries win on id collision, so a stray file cannot silently replace a
 * recipe that ships with the application.
 */
export function mergeCatalog(builtIn: AgentPackage[], document: unknown): CatalogLoadResult {
  const entries = [...builtIn];
  const errors: string[] = [];
  const raw = Array.isArray(document)
    ? document
    : (typeof document === 'object' && document !== null && Array.isArray((document as { agents?: unknown }).agents))
      ? (document as { agents: unknown[] }).agents
      : null;

  if (raw === null) {
    return { entries, errors: ['目录文件必须是一个数组，或含 agents 数组的对象'] };
  }

  for (const [index, item] of raw.entries()) {
    const { entry, error } = validateEntry(item);
    if (!entry) {
      errors.push(`第 ${index + 1} 项：${error}`);
      continue;
    }
    if (entries.some((e) => e.id === entry.id)) {
      errors.push(`第 ${index + 1} 项：id「${entry.id}」与内置条目重名，已跳过`);
      continue;
    }
    entries.push(entry);
  }
  return { entries, errors };
}

// --- version handling --------------------------------------------------------

/**
 * Extracts a version from arbitrary CLI output.
 *
 * Tools print wildly different things — `1.2.3`, `claude 1.2.3`,
 * `v1.2.3 (build 99)`, or a sentence — so this looks for the first semver-shaped
 * token rather than assuming a prefix.
 */
export function parseVersion(output: string): string | null {
  if (!output) return null;
  const match = /(?:^|[^\d.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![\d.])/.exec(output);
  return match ? match[1]! : null;
}

/** Compare two semver-ish versions. Returns -1, 0 or 1. Pre-release sorts lower. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string): { nums: number[]; pre: string | null } => {
    const [core, pre] = v.split('-', 2) as [string, string | undefined];
    return {
      nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0),
      pre: pre ?? null,
    };
  };
  const left = split(a);
  const right = split(b);
  const length = Math.max(left.nums.length, right.nums.length);
  for (let i = 0; i < length; i += 1) {
    const x = left.nums[i] ?? 0;
    const y = right.nums[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  // A release sorts above any pre-release of the same number.
  if (left.pre === null && right.pre !== null) return 1;
  if (left.pre !== null && right.pre === null) return -1;
  if (left.pre === right.pre) return 0;
  return left.pre! < right.pre! ? -1 : 1;
}

// --- state -------------------------------------------------------------------

export function deriveState(
  pkg: AgentPackage,
  installedVersion: string | null,
  latestVersion: string | null,
): AgentState {
  if (pkg.kind === 'manual') {
    // A manual package can still be *present*; we just cannot install it.
    // An empty string still means the binary answered — with no readable version.
    return installedVersion === null ? 'manual' : 'installed';
  }
  if (installedVersion === null) return 'not-installed';
  // '' is a binary that exists but printed no version: installed, version unknown.
  // It must not fall through to "not installed", or the store would offer to install
  // a package that is already there.
  if (installedVersion === '') return 'unreadable';
  // A missing latest version means the registry could not be reached. The installed
  // version is still real, so the entry is installed; only the update check failed.
  if (latestVersion === null) return 'installed';
  return compareVersions(installedVersion, latestVersion) < 0 ? 'outdated' : 'installed';
}

// --- install plans -----------------------------------------------------------

export interface CommandPlan {
  /** the executable to run */
  command: string;
  args: string[];
  /** exactly what will run, for showing the person before they agree */
  display: string;
  /** true when this runs an installer and therefore needs confirmation */
  mutating: boolean;
}

function quote(arg: string): string {
  return /\s/.test(arg) ? `"${arg}"` : arg;
}

export function formatCommand(command: string, args: string[]): string {
  return [command, ...args].map(quote).join(' ');
}

/** The command that proves a package is installed, and its version. */
export function planVersionCheck(pkg: AgentPackage): CommandPlan {
  const command = pkg.binary;
  const args = [...pkg.versionArgs];
  return { command, args, display: formatCommand(command, args), mutating: false };
}

/**
 * The install command, or null when the catalog cannot install it.
 *
 * Global npm installs are used because the resulting binary has to be on `PATH`
 * for the rest of the application to invoke it.
 */
export function planInstall(pkg: AgentPackage): CommandPlan | null {
  if (pkg.kind !== 'npm' || !pkg.packageName) return null;
  const args = ['install', '--global', pkg.packageName];
  return { command: 'npm', args, display: formatCommand('npm', args), mutating: true };
}

export function planUninstall(pkg: AgentPackage): CommandPlan | null {
  if (pkg.kind !== 'npm' || !pkg.packageName) return null;
  const args = ['uninstall', '--global', pkg.packageName];
  return { command: 'npm', args, display: formatCommand('npm', args), mutating: true };
}

/** Asks the registry for the newest published version. */
export function planLatestVersion(pkg: AgentPackage): CommandPlan | null {
  if (pkg.kind !== 'npm' || !pkg.packageName) return null;
  const args = ['view', pkg.packageName, 'version'];
  return { command: 'npm', args, display: formatCommand('npm', args), mutating: false };
}

/**
 * Characters that must never reach a command line.
 *
 * A `.cmd`/`.bat` shim can only run through cmd.exe, and cmd.exe parses the
 * finished line *after* the quoting has been applied: `&`, `|`, `<`, `>`, `^`,
 * `%`, a bare `"` and a newline can each start, redirect or rewrite a second
 * command, and no escaping scheme holds for every shim (npm forwards `%*`, while
 * a shim that reads `%~1` makes cmd parse the argument a second time). Such an
 * argument is refused rather than quoted. Real ones are unaffected: flags,
 * package names, and paths with spaces or backslashes all stay legal. `$`,
 * backtick and `'` are inert in cmd.exe, so they are not rejected here.
 */
const UNSAFE_ARGUMENT = /["&|<>^%\r\n\0]/;

/** True when a string can reach a shim command line without changing its shape. */
export function isSafeArgument(value: string): boolean {
  return !UNSAFE_ARGUMENT.test(value);
}

/**
 * Whether installing this package needs a confirmation the interface must show.
 * Unverified recipes always do, whatever their kind.
 */
export function requiresConfirmation(pkg: AgentPackage): boolean {
  const plan = planInstall(pkg);
  return plan !== null && (plan.mutating || !pkg.verified);
}

/** The warning to show next to a package, or null when there is nothing to say. */
export function packageWarning(pkg: AgentPackage): string | null {
  if (!pkg.verified) {
    return pkg.notes ?? '这个安装方式未经验证，请先核对官方文档。';
  }
  if (pkg.kind === 'manual') {
    return '没有自动安装方式，请按官方文档手动安装。';
  }
  return null;
}
