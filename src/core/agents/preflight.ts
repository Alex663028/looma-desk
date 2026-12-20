// Pre-flight checks.
//
// Every one of these turns a failure the person would otherwise see as an
// inscrutable message from npm into a sentence that says what to do. They run
// *before* anything is installed, because discovering "npm is missing" after a
// 300-second timeout is a bad experience.
import { parseVersion, compareVersions } from './catalog.ts';
import { t } from '../i18n.ts';

export type CheckOutcome = 'ok' | 'warn' | 'fail';

export interface Check {
  id: string;
  outcome: CheckOutcome;
  title: string;
  detail: string;
}

export interface ToolProbe {
  /** the tool printed something usable */
  found: boolean;
  version: string | null;
  /** raw output, for a detail line that helps support */
  output: string;
}

export interface PreflightInput {
  platform: string;
  /** result of running `node --version` */
  node: ToolProbe;
  /** result of running `npm --version` */
  npm: ToolProbe;
  /** minimum Node major version the installers need */
  minimumNodeMajor?: number;
  /**
   * Exact minimum Node version declared by the package being installed.
   *
   * The major alone is not enough: some CLIs declare floors like 24.15.0, where
   * 24.14.0 would pass a major-only check and then fail at run time. When both are
   * given, both are enforced, each at its own precision: the package floor can only
   * raise the bar above the generic one.
   */
  minimumNodeVersion?: string | null;
}

const DEFAULT_MINIMUM_NODE_MAJOR = 18;

/** Turns a probe result into a comparable major version, or null. */
export function majorOf(version: string | null): number | null {
  if (!version) return null;
  const major = Number.parseInt(version.split('.')[0] ?? '', 10);
  return Number.isFinite(major) ? major : null;
}

/**
 * Decides whether an install can proceed.
 *
 * Only a `fail` blocks. A warning is something the person should know but that does
 * not stop them — being too strict here would block a working setup.
 */
export function preflight(input: PreflightInput): Check[] {
  const minimum = input.minimumNodeMajor ?? DEFAULT_MINIMUM_NODE_MAJOR;
  const exactMinimum = input.minimumNodeVersion ?? null;
  // The effective floor is the higher of the two: a package can demand more than
  // the installers' generic minimum, but declaring an older floor must not lower it.
  // compareVersions never throws — unparseable text sorts as zero — so a malformed
  // floor from a user catalog simply falls back to the generic check.
  const packageFloor = exactMinimum && compareVersions(exactMinimum, `${minimum}.0.0`) > 0 ? exactMinimum : null;
  const checks: Check[] = [];

  // Node
  if (!input.node.found) {
    checks.push({
      id: 'node',
      outcome: 'fail',
      title: t('preflight.nodeMissing.title'),
      detail: t('preflight.nodeMissing.detail'),
    });
  } else {
    const major = majorOf(input.node.version);
    if (major === null) {
      checks.push({
        id: 'node',
        outcome: 'warn',
        title: t('preflight.nodeUnreadable.title'),
        detail: t('preflight.nodeUnreadable.detail', { output: input.node.output.slice(0, 120) }),
      });
    } else if (packageFloor && compareVersions(input.node.version!, packageFloor) < 0) {
      // The package itself declares this floor; failing here is better than
      // installing a CLI that refuses to start on this machine.
      checks.push({
        id: 'node',
        outcome: 'fail',
        title: t('preflight.nodeTooLow.title', { version: input.node.version ?? '' }),
        detail: t('preflight.nodeTooLow.packageDetail', { floor: packageFloor }),
      });
    } else if (major < minimum) {
      // The generic floor still applies when the package declares an older one:
      // the package's own manifest says nothing about what the installers need.
      checks.push({
        id: 'node',
        outcome: 'fail',
        title: t('preflight.nodeTooLow.title', { version: input.node.version ?? '' }),
        detail: t('preflight.nodeTooLow.installerDetail', { minimum }),
      });
    } else {
      checks.push({
        id: 'node',
        outcome: 'ok',
        title: `Node.js ${input.node.version}`,
        detail: t('preflight.nodeOk.detail'),
      });
    }
  }

  // npm
  if (!input.npm.found) {
    checks.push({
      id: 'npm',
      outcome: 'fail',
      title: t('preflight.npmMissing.title'),
      detail: t('preflight.npmMissing.detail'),
    });
  } else {
    checks.push({
      id: 'npm',
      outcome: 'ok',
      title: t('preflight.npmOk.title', { version: input.npm.version ?? t('preflight.npmVersionUnknown') }),
      detail: t('preflight.npmOk.detail'),
    });
  }

  // Platform note: global installs behave differently enough to be worth saying.
  if (input.platform === 'win32') {
    checks.push({
      id: 'platform',
      outcome: 'warn',
      title: t('preflight.windowsDir.title'),
      detail: t('preflight.windowsDir.detail'),
    });
  }

  return checks;
}

/** True when nothing is blocking. */
export function canProceed(checks: Check[]): boolean {
  return !checks.some((check) => check.outcome === 'fail');
}

/** The blocking checks, for a short message. */
export function blockers(checks: Check[]): Check[] {
  return checks.filter((check) => check.outcome === 'fail');
}

/** A one-line summary suitable for a toast. */
export function summarize(checks: Check[]): string {
  const failed = blockers(checks);
  if (failed.length > 0) return failed.map((c) => c.title).join(t('list.separator'));
  const warned = checks.filter((check) => check.outcome === 'warn');
  if (warned.length > 0) return t('preflight.summary.warned', { count: warned.length });
  return t('preflight.summary.ok');
}

/** Parses `node --version` / `npm --version` output into a probe. */
export function probeFrom(code: number, stdout: string, stderr: string): ToolProbe {
  const output = `${stdout}\n${stderr}`.trim();
  const version = parseVersion(output);
  return { found: code === 0 || version !== null, version, output };
}

/** Compares two versions for display, tolerating unparseable input. */
export function isNewer(candidate: string | null, current: string | null): boolean {
  if (!candidate || !current) return false;
  try {
    return compareVersions(candidate, current) > 0;
  } catch {
    return false;
  }
}
