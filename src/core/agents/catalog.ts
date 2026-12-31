// The agent catalog: what can be installed, and the rules for installing it.
//
// Installing another tool means running someone else's installer, so this module
// keeps the *decision* separate from the *execution*: everything here is a pure
// function of the catalog entry, and the caller shows the resulting command before
// anything runs. That makes the dangerous part auditable and the interesting part
// testable.
import { t } from '../i18n.ts';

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
    // Getters keep built-in text resolved in the active locale at read time, so a
    // language switch is reflected on the next catalog read without rebuilding.
    get description() { return t('catalog.desc.claudeCode'); },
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
    get description() { return t('catalog.desc.codex'); },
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
    get description() { return t('catalog.desc.gemini'); },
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
    get description() { return t('catalog.desc.opencode'); },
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
    get description() { return t('catalog.desc.qwen'); },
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
    get description() { return t('catalog.desc.kimi'); },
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
    get description() { return t('catalog.desc.pi'); },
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
    get description() { return t('catalog.desc.codebuddy'); },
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
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    publisher: 'GitHub',
    get description() { return t('catalog.desc.copilot'); },
    kind: 'npm',
    packageName: '@github/copilot',
    binary: 'copilot',
    versionArgs: ['--version'],
    license: 'Proprietary (see publisher)',
    homepage: 'https://github.com/github/copilot-cli',
    minimumNodeVersion: '22.0.0',
    verified: true,
    notes: null,
  },
  {
    id: 'cline',
    name: 'Cline',
    publisher: 'Cline',
    get description() { return t('catalog.desc.cline'); },
    kind: 'npm',
    packageName: 'cline',
    binary: 'cline',
    versionArgs: ['--version'],
    license: 'Apache-2.0',
    homepage: 'https://docs.cline.bot/getting-started/installing-cline',
    minimumNodeVersion: '20.0.0',
    verified: true,
    notes: null,
  },
  {
    id: 'kilo-code',
    name: 'Kilo Code',
    publisher: 'Kilo',
    get description() { return t('catalog.desc.kiloCode'); },
    kind: 'npm',
    packageName: '@kilocode/cli',
    binary: 'kilo',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: 'https://kilo.ai/docs/code-with-ai/platforms/cli',
    verified: true,
    notes: null,
  },
  {
    id: 'crush',
    name: 'Crush',
    publisher: 'Charm',
    get description() { return t('catalog.desc.crush'); },
    kind: 'npm',
    packageName: '@charmland/crush',
    binary: 'crush',
    versionArgs: ['--version'],
    license: 'FSL-1.1-MIT',
    homepage: 'https://github.com/charmbracelet/crush',
    verified: true,
    notes: null,
  },
  {
    // The npm package is official but not Amp's recommended route (that is
    // their install script); it exists for managed distribution, which is
    // exactly what a store install is.
    id: 'amp',
    name: 'Amp',
    publisher: 'Amp',
    get description() { return t('catalog.desc.amp'); },
    kind: 'npm',
    packageName: '@ampcode/cli',
    binary: 'amp',
    versionArgs: ['--version'],
    license: 'Proprietary (see publisher)',
    homepage: 'https://ampcode.com/',
    verified: true,
    notes: null,
  },
  {
    id: 'auggie',
    name: 'Auggie',
    publisher: 'Augment Code',
    get description() { return t('catalog.desc.auggie'); },
    kind: 'npm',
    packageName: '@augmentcode/auggie',
    binary: 'auggie',
    versionArgs: ['--version'],
    license: 'SEE LICENSE IN LICENSE.md',
    homepage: 'https://www.augmentcode.com/product/cli',
    minimumNodeVersion: '22.0.0',
    verified: true,
    notes: null,
  },
  {
    // Nous Research's Hermes Agent (MIT) — a different project from the
    // similarly named desktop studio the compliance gate guards against; see
    // docs/COMMERCIAL.md. Manual on purpose: the official installer pulls in
    // its own Python/Node/browser toolchain (hundreds of MB) and the agent
    // still needs `hermes setup` with a model provider key before it can
    // answer, so there is nothing honest for looma to automate or bundle.
    id: 'hermes-agent',
    name: 'Hermes Agent',
    publisher: 'Nous Research',
    get description() { return t('catalog.desc.hermesAgent'); },
    kind: 'manual',
    packageName: null,
    binary: 'hermes',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: 'https://hermes-agent.nousresearch.com',
    verified: true,
    get notes() { return t('catalog.notes.hermesAgent'); },
  },
  {
    // StepFun's Step Code: the official route is their installer script
    // (binary `step` in ~/.stepcode/bin), not an npm package, so this stays
    // manual with the official commands in the notes.
    id: 'step-code',
    name: 'Step Code',
    publisher: 'StepFun',
    get description() { return t('catalog.desc.stepCode'); },
    kind: 'manual',
    packageName: null,
    binary: 'step',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: 'https://platform.stepfun.ai/docs/en/step-code/quickstart',
    verified: true,
    get notes() { return t('catalog.notes.stepCode'); },
  },
  {
    // ZCode is a desktop app with per-platform installers and no official
    // npm package; inventing one would install the wrong code. Detection
    // via `zcode` only works where that command is on PATH.
    id: 'zcode',
    name: 'ZCode',
    publisher: 'Z.ai (Zhipu)',
    get description() { return t('catalog.desc.zcode'); },
    kind: 'manual',
    packageName: null,
    binary: 'zcode',
    versionArgs: ['--version'],
    license: 'Proprietary (see publisher)',
    homepage: 'https://code.z.ai/en/docs/install',
    verified: true,
    get notes() { return t('catalog.notes.zcode'); },
  },
  {
    id: 'aider',
    name: 'Aider',
    publisher: 'Aider-AI',
    get description() { return t('catalog.desc.aider'); },
    kind: 'manual',
    packageName: null,
    binary: 'aider',
    versionArgs: ['--version'],
    license: 'Apache-2.0',
    homepage: 'https://aider.chat/docs/install.html',
    verified: true,
    get notes() { return t('catalog.notes.aider'); },
  },
  {
    id: 'goose',
    name: 'goose',
    publisher: 'Agentic AI Foundation',
    get description() { return t('catalog.desc.goose'); },
    kind: 'manual',
    packageName: null,
    binary: 'goose',
    versionArgs: ['--version'],
    license: 'Apache-2.0',
    homepage: 'https://github.com/aaif-goose/goose',
    verified: true,
    get notes() { return t('catalog.notes.goose'); },
  },
  {
    id: 'antigravity',
    name: 'Antigravity CLI',
    publisher: 'Google',
    get description() { return t('catalog.desc.antigravity'); },
    kind: 'manual',
    packageName: null,
    binary: 'agy',
    versionArgs: ['--version'],
    license: 'Proprietary (see publisher)',
    homepage: 'https://github.com/google-antigravity/antigravity-cli',
    verified: true,
    get notes() { return t('catalog.notes.antigravity'); },
  },
  {
    id: 'grok',
    name: 'Grok CLI',
    publisher: 'xAI',
    get description() { return t('catalog.desc.grok'); },
    kind: 'manual',
    packageName: null,
    binary: 'grok',
    versionArgs: ['--version'],
    get license() { return t('catalog.license.unknown'); },
    homepage: null,
    verified: false,
    get notes() { return t('catalog.notes.grok'); },
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    publisher: 'DeepSeek',
    get description() { return t('catalog.desc.dsh'); },
    kind: 'manual',
    packageName: null,
    binary: 'dsh',
    versionArgs: ['--version'],
    get license() { return t('catalog.license.releaseNotes'); },
    homepage: null,
    verified: false,
    get notes() { return t('catalog.notes.dsh'); },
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
    return { entry: null, error: t('catalog.err.notObject') };
  }
  const value = raw as Record<string, unknown>;
  const text = (key: string): string | null => {
    const v = value[key];
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
  };

  const id = text('id');
  if (!id) return { entry: null, error: t('catalog.err.missingId') };
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    return { entry: null, error: t('catalog.err.badId', { id }) };
  }

  const name = text('name');
  if (!name) return { entry: null, error: t('catalog.err.missingName', { id }) };

  const binary = text('binary');
  if (!binary) return { entry: null, error: t('catalog.err.missingBinary', { id }) };
  // A binary is a command name, never a path with shell metacharacters.
  if (/[\\/\s]/.test(binary)) {
    return { entry: null, error: t('catalog.err.binaryPath', { id }) };
  }
  if (!isSafeArgument(binary)) {
    return { entry: null, error: t('catalog.err.binaryUnsafe', { id }) };
  }

  const kindRaw = text('kind') ?? 'manual';
  const kind: PackageKind = kindRaw === 'npm' ? 'npm' : 'manual';
  const packageName = kind === 'npm' ? text('packageName') : null;
  if (kind === 'npm' && !packageName) {
    return { entry: null, error: t('catalog.err.npmNeedsPackage', { id }) };
  }
  if (packageName && !/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(packageName)) {
    return { entry: null, error: t('catalog.err.badPackageName', { id, packageName }) };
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
      error: t('catalog.err.unsafeVersionArgs', { id }),
    };
  }

  return {
    entry: {
      id,
      name,
      publisher: text('publisher') ?? t('catalog.defaultPublisher'),
      description: text('description') ?? '',
      kind,
      packageName,
      binary,
      versionArgs: rawArgs.length > 0 ? rawArgs : ['--version'],
      license: text('license') ?? t('catalog.defaultLicense'),
      homepage: text('homepage'),
      // A file cannot vouch for itself.
      verified: false,
      notes: text('notes') ?? t('catalog.defaultNotes'),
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
    return { entries, errors: [t('catalog.err.docShape')] };
  }

  for (const [index, item] of raw.entries()) {
    const { entry, error } = validateEntry(item);
    if (!entry) {
      errors.push(t('catalog.err.entryPrefix', { index: index + 1, error: error ?? '' }));
      continue;
    }
    if (entries.some((e) => e.id === entry.id)) {
      errors.push(t('catalog.err.duplicateId', { index: index + 1, id: entry.id }));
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
    return pkg.notes ?? t('catalog.warn.unverified');
  }
  if (pkg.kind === 'manual') {
    // A manual entry's notes carry the actual install route (the official
    // command, the setup step); the generic line is only the fallback.
    return pkg.notes ?? t('catalog.warn.manual');
  }
  return null;
}
