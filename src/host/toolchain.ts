// Toolchain discovery: where node and npm live when PATH does not reach them.
//
// Split out of AppHost so the lookup rules, the remembered-directories file and the
// status-card payload can be read and tested without constructing a host.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveCommand } from '../core/agents/binary-locator.ts';
import type { AgentInstaller } from '../core/agents/agent-installer.ts';
import type { ToolchainStatus } from '../contracts/ipc.ts';
import { t } from '../core/i18n.ts';

/** File beside the database that remembers the directories the person configured. */
export function toolchainDirsFile(dataDir: string): string {
  return join(dataDir, 'toolchain-dirs.json');
}

/** Reads the remembered directories; a broken file is treated as empty. */
export function readRememberedToolchainDirs(dataDir: string): string[] {
  try {
    const file = toolchainDirsFile(dataDir);
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map((dir) => String(dir).trim()).filter((dir) => dir.length > 0))];
  } catch {
    // A broken settings file must not stop the app; PATH still works.
    return [];
  }
}

/** True when a node executable is reachable from this directory. */
export function hasNodeInDir(dir: string): boolean {
  try {
    return existsSync(join(dir, process.platform === 'win32' ? 'node.exe' : 'node'));
  } catch {
    return false;
  }
}

/** Writes the toolchain directories so the next launch remembers them. */
export function persistToolchainDirsFile(
  dataDir: string,
  dirs: string[],
  log: (step: string, detail?: string) => void,
): void {
  try {
    const file = toolchainDirsFile(dataDir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(dirs, null, 2), 'utf8');
  } catch (e) {
    log('toolchain persist failed', e instanceof Error ? e.message : String(e));
  }
}

/** Resolves a package manager command to its absolute path, for the status card. */
function managerPath(agentInstaller: AgentInstaller, managerId: string): string | null {
  // searchDirs(), not toolchainDirs: a manager that lives inside the private
  // runtime is found through its bin directory, and the card must name the path
  // the installer will actually execute.
  const report = resolveCommand(
    managerId, agentInstaller.env['PATH'] ?? '', agentInstaller.platform,
    agentInstaller.env, agentInstaller.searchDirs(),
  );
  return report.path;
}

/**
 * Builds the toolchain card's payload: where the executables are, and which
 * versions answer.
 *
 * Both toolchain channels return this, so the shape lives in one place. When the
 * two cases each listed their own fields, the renderer could read a field one of
 * them no longer produced.
 */
export async function buildToolchainReport(
  agentInstaller: AgentInstaller,
  dirs: string[],
): Promise<ToolchainStatus> {
  // `node` is resolved for its path and probed for its version, so the card can
  // show both where it lives and whether it answers.
  const nodeProbe = await agentInstaller.runner.run('node', ['--version'], 10_000);
  const nodeReport = resolveCommand(
    'node', agentInstaller.env['PATH'] ?? '', agentInstaller.platform,
    agentInstaller.env, agentInstaller.searchDirs(),
  );
  const detection = await agentInstaller.manager();
  const found = detection.found[0];
  // The message names everything searched, including the private runtime's bin
  // directory; otherwise "not found" would be shown beside a path it missed.
  const searched = agentInstaller.searchDirs();
  const reason = nodeProbe.notFound && !found
    ? t('toolchain.notFound', {
      searched: searched.join(t('toolchain.dirSeparator')) || t('toolchain.noneSearched'),
    })
    : null;
  return {
    dirs,
    node: nodeReport.path,
    nodeVersion: nodeProbe.notFound ? null : (nodeProbe.stdout.trim() || nodeProbe.stderr.trim() || null),
    // The manager that answered, named as itself: a machine with pnpm but no
    // npm must not have its pnpm labelled as npm in the card.
    managerId: detection.manager?.id ?? null,
    managerLabel: detection.manager?.label ?? null,
    npm: found ? managerPath(agentInstaller, found.id) : null,
    npmVersion: found ? (found.version ?? null) : null,
    reason,
  };
}
