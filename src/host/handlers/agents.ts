// The agent catalog, the private runtime and the toolchain location.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import {
  packageWarning, planVersionCheck, requiresConfirmation,
} from '../../core/agents/catalog.ts';
import { canProceed as preflightCanProceed, summarize as summarizePreflight } from '../../core/agents/preflight.ts';
import { t } from '../../core/i18n.ts';
import { HostError } from '../app-host.ts';
import { ensureCatalogAgent, forgetCatalogAgent } from '../host-bootstrap.ts';
import { fieldsOf, optionalBoolean, optionalString, requireText, stringArray } from './fields.ts';
import type { HandlerTable } from './registry.ts';

type Host = Parameters<NonNullable<HandlerTable[typeof IPC_CHANNELS.agentCatalogList]>>[0];

/** Deps for giving an installed catalog package its roster agent; see host-bootstrap. */
function catalogAgentDeps(h: Host) {
  const first = h.registry.listModels()[0];
  return {
    db: h.db,
    roster: h.roster,
    bindings: h.bindings,
    firstModel: first ? { providerId: first.providerId, model: first.model } : null,
    clock: h.clock,
  };
}

export const agentsHandlers: HandlerTable = {
  // --- agent status ----------------------------------------------------------
  [IPC_CHANNELS.agentStatus]: (host) => host.agentStatuses(),

  // --- catalog ---------------------------------------------------------------
  [IPC_CHANNELS.agentCatalogList]: async (host) => {
    const h = host;
    const statuses = await h.agentInstaller.status();
    // Packages installed before the store created roster agents (or installed
    // outside looma) get their agent here, once: the marker inside
    // ensureCatalogAgent keeps a later deletion deleted.
    for (const entry of statuses) {
      if (entry.state === 'installed' || entry.state === 'outdated' || entry.state === 'unreadable') {
        const created = ensureCatalogAgent(catalogAgentDeps(h), entry.pkg);
        if (created) h.log('catalog agent created', created);
      }
    }
    return {
      entries: statuses.map((entry) => ({
        id: entry.pkg.id,
        name: entry.pkg.name,
        publisher: entry.pkg.publisher,
        description: entry.pkg.description,
        kind: entry.pkg.kind,
        binary: entry.pkg.binary,
        license: entry.pkg.license,
        homepage: entry.pkg.homepage,
        minimumNodeVersion: entry.pkg.minimumNodeVersion ?? null,
        verified: entry.pkg.verified,
        state: entry.state,
        installedVersion: entry.installedVersion,
        latestVersion: entry.latestVersion,
        detail: entry.detail,
        warning: packageWarning(entry.pkg),
      })),
    };
  },

  [IPC_CHANNELS.agentCatalogPlan]: async (host, payload) => {
    const h = host;
    const id = requireText(fieldsOf(payload), 'id');
    const pkg = h.agentInstaller.catalog.find((p) => p.id === id);
    if (!pkg) throw new HostError(`Unknown package: ${id}`);
    // The displayed line must be the one the installer will run, so it comes from
    // the manager that will actually execute it — not from the npm-only recipe. On a
    // pnpm-only machine showing `npm install …` would put a command in the consent
    // dialog that never runs.
    return {
      install: (await h.agentInstaller.previewCommand(pkg, 'install')) ?? '',
      uninstall: (await h.agentInstaller.previewCommand(pkg, 'uninstall')) ?? '',
      check: planVersionCheck(pkg).display,
      needsConfirmation: requiresConfirmation(pkg),
    };
  },

  [IPC_CHANNELS.agentCatalogPreflight]: async (host) => {
    const h = host;
    const checks = await h.agentInstaller.checkEnvironment();
    return {
      checks: checks.map((c) => ({ ...c })),
      canProceed: preflightCanProceed(checks),
      summary: summarizePreflight(checks),
    };
  },

  [IPC_CHANNELS.agentCatalogInstall]: async (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const id = requireText(p, 'id');
    const confirm = optionalBoolean(p, 'confirm');
    const pkg = h.agentInstaller.catalog.find((pkgEntry) => pkgEntry.id === id);
    if (!pkg) throw new HostError(`Unknown package: ${id}`);
    // The dialog lived only in the renderer, so any local API client that held the
    // token could install an unverified package (and run its postinstall) without
    // ever seeing it. The gate belongs where the action happens.
    if (requiresConfirmation(pkg) && confirm !== true) {
      throw new HostError(`Confirmation is required before installing ${pkg.name}`);
    }
    const outcome = await h.agentInstaller.install(id);
    // The startup log is the only trail a packaged app has; record the outcome.
    h.log(`catalog install ${id}`, outcome.ok ? 'ok' : outcome.detail.slice(0, 200));
    if (outcome.ok) {
      // Installing an agent in the store must put it in the agents list, not
      // just on disk. An explicit install re-creates it even after a deletion.
      const created = ensureCatalogAgent(catalogAgentDeps(h), pkg, true);
      if (created) h.log('catalog agent created', created);
    }
    return outcome;
  },

  [IPC_CHANNELS.agentCatalogUpdate]: async (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const id = requireText(p, 'id');
    const confirm = optionalBoolean(p, 'confirm');
    const pkg = h.agentInstaller.catalog.find((pkgEntry) => pkgEntry.id === id);
    if (!pkg) throw new HostError(`Unknown package: ${id}`);
    if (requiresConfirmation(pkg) && confirm !== true) {
      throw new HostError(`Confirmation is required before updating ${pkg.name}`);
    }
    return h.agentInstaller.update(id);
  },

  [IPC_CHANNELS.agentCatalogRemove]: async (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const id = requireText(p, 'id');
    const confirm = optionalBoolean(p, 'confirm');
    if (confirm !== true) {
      throw new HostError('Confirmation is required before removing a package');
    }
    const outcome = await h.agentInstaller.remove(id);
    h.log(`catalog remove ${id}`, outcome.ok ? 'ok' : outcome.detail.slice(0, 200));
    // The roster agent stays (it may own conversations); only the marker goes,
    // so reinstalling later creates the agent again if it was deleted since.
    if (outcome.ok) forgetCatalogAgent(h.db, id);
    return outcome;
  },

  // --- private runtime -------------------------------------------------------
  [IPC_CHANNELS.runtimeStatus]: async (host) => {
    const h = host;
    if (!h.runtimeManager) {
      return {
        kind: 'none',
        version: null,
        path: null,
        detail: t('runtime.unsupportedPlatform'),
        latestLts: null,
      };
    }
    const status = await h.runtimeManager.status();
    const latestLts = status.kind === 'none' ? await h.runtimeManager.latestLts() : null;
    return { ...status, latestLts };
  },

  [IPC_CHANNELS.runtimeInstall]: async (host, payload) => {
    const h = host;
    if (!h.runtimeManager) {
      return { ok: false, detail: t('runtime.unsupportedPlatform'), version: null, path: null };
    }
    const version = optionalString(fieldsOf(payload), 'version');
    h.log('runtime install start', version ?? 'latest-lts');
    const result = await h.runtimeManager.install(version);
    h.log('runtime install', result.ok ? `ok ${result.version}` : result.detail.slice(0, 200));
    // The runtime directory is new or changed: re-point the search path so the
    // next probe and every later install resolve `node`/`npm` inside it, and drop
    // the cached manager that was detected without it.
    h.agentInstaller.refreshRuntime();
    return result;
  },

  [IPC_CHANNELS.runtimeRemove]: (host, payload) => {
    const h = host;
    if (!h.runtimeManager) return { ok: false, detail: t('runtime.unsupportedPlatform') };
    const version = requireText(fieldsOf(payload), 'version');
    const result = h.runtimeManager.remove(version);
    // The removed runtime may have been the only toolchain; its directory must
    // stop being searched and the cached detection must be dropped.
    h.agentInstaller.refreshRuntime();
    return result;
  },

  // --- toolchain location ----------------------------------------------------
  [IPC_CHANNELS.toolchainStatus]: (host) => host.toolchainReport(),

  [IPC_CHANNELS.toolchainSetDirs]: async (host, payload) => {
    const h = host;
    const dirs = stringArray(fieldsOf(payload), 'dirs');
    const next = [...new Set(dirs.map((dir) => dir.trim()).filter((dir) => dir.length > 0))];
    h.toolchainDirs = next;
    h.persistToolchainDirs(next);
    // Re-point the existing installer rather than rebuilding it: a rebuild would
    // silently drop the injected env, platform, catalog and log.
    h.agentInstaller.setExtraDirs(next);
    h.log('toolchain dirs set', next.join(t('list.separator')) || t('toolchain.dirsClearedLog'));
    // Report the state now, so the person sees the effect without a refresh.
    return { ok: true, ...(await h.toolchainReport()) };
  },

  // --- backup / export -------------------------------------------------------
  [IPC_CHANNELS.backupExport]: (host) => host.exportBackup(),
};
