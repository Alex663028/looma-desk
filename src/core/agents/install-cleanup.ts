// Cleanup of package-manager-owned directories after an uninstall.
//
// Separate from AgentInstaller because none of it needs the runner, the catalog
// or manager detection: it is filesystem hygiene over the plan's cleanup list,
// bounded to the app-owned runtime root so it can never delete outside it.
import { existsSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ManagerPlan } from './package-manager.ts';

/**
 * True when a pinned home still contains an installed CLI.
 *
 * Hidden manager metadata (.yarn-integrity, .modules.yaml) is not a package.
 * pnpm 11 leaves an empty `global/v11` directory after the last removal; that is
 * not a package either. A non-empty layout we do not recognise returns true so
 * cleanup never deletes files it does not understand.
 */
export function homeHasPackages(manager: 'pnpm' | 'yarn', home: string): boolean {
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
export function removeOwnedTree(root: string | null, dir: string): void {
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
export function removeIfEmpty(dir: string): void {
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
export function cleanupManagedDirs(plan: ManagerPlan, runtimeRoot: string | null): void {
  const dirs = plan.cleanup ?? [];
  const home = dirs[0];
  if (home && (plan.manager.id === 'pnpm' || plan.manager.id === 'yarn')) {
    if (!homeHasPackages(plan.manager.id, home)) removeOwnedTree(runtimeRoot, home);
  }
  for (const dir of dirs) removeIfEmpty(dir);
}
