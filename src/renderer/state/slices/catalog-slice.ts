// Store pane actions: agent catalog, private Node.js runtime and toolchain discovery.
import type { AppStore } from '../app-store.ts';
import type { AppState } from '../app-state.ts';
import type { ToolchainStatus } from '../../../contracts/ipc.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage } from '../../view-model/action-feedback.ts';

export interface CatalogActions {
  /** Reads the catalog. Never runs an installer. */
  loadCatalog(): Promise<void>;
  /** The exact command an install/uninstall would run, for showing first. */
  catalogPlan(id: string): Promise<{ install: string; uninstall: string; check: string; needsConfirmation: boolean }>;
  catalogInstall(id: string): Promise<void>;
  catalogUpdate(id: string): Promise<void>;
  catalogRemove(id: string): Promise<void>;
  /** Reloads every independent data source shown by the Store pane. */
  loadStore(): Promise<void>;
  /** Reads the private runtime's state. */
  loadRuntime(): Promise<void>;
  /** Downloads the private runtime and refreshes everything that depends on it. */
  installRuntime(): Promise<void>;
  /** Writes the toolchain card's directory input. */
  setDirsInput(value: string): void;
  /** Reads where node/npm were found, so a "missing npm" message is actionable. */
  loadToolchain(): Promise<void>;
  /**
   * Remembers directories to search for node/npm, then re-reads the state.
   * An empty list clears them, so the app goes back to searching PATH only.
   */
  setToolchainDirs(dirs: string[]): Promise<void>;
}

/**
 * Re-reads the roster after catalog work: installing (or listing, which
 * backfills agents installed by older versions) can create a roster agent,
 * and without this the agents page kept showing only the seeded Hermes until
 * a full refresh. Best-effort — the catalog result is the primary outcome.
 */
async function reloadAgents(store: AppStore): Promise<void> {
  try {
    const [agents, bindings] = await Promise.all([
      store.invoke(IPC_CHANNELS.agentList, undefined),
      store.invoke(IPC_CHANNELS.agentBindings, undefined),
    ]);
    const patch: Partial<AppState> = {};
    if (Array.isArray(agents)) patch.agents = agents as AppState['agents'];
    const map = (bindings as { bindings?: AppState['bindings'] } | undefined)?.bindings;
    if (map && typeof map === 'object') patch.bindings = map;
    if (Object.keys(patch).length > 0) store.set(patch);
  } catch {
    // A stale roster until the next refresh beats masking the catalog outcome.
  }
}

type CatalogActionChannel =
  | typeof IPC_CHANNELS.agentCatalogInstall
  | typeof IPC_CHANNELS.agentCatalogUpdate
  | typeof IPC_CHANNELS.agentCatalogRemove;

async function runCatalogAction(
  store: AppStore,
  channel: CatalogActionChannel,
  id: string,
  successKey: string,
): Promise<void> {
  // The previous result is cleared first so a stale message cannot be mistaken for
  // the outcome of this attempt.
  store.set({ busy: true, catalogBusyId: id, catalogError: null, catalogResult: null, notice: null });
  try {
    // The interface already asked the person to confirm, and shows the exact
    // command; the host cannot see that dialog. Sending the confirmation token is
    // what makes the gate real for a caller that skipped the dialog.
    const result = await store.invoke(channel, { id, confirm: true }) as {
      ok: boolean; detail: string; command: string;
    };
    const outcome = {
      id,
      ok: result.ok,
      detail: result.detail,
      command: result.command,
    };
    // Re-read first: loadCatalog() clears catalogError on success, so setting the
    // failure message before it would erase the very thing being reported.
    await store.loadCatalog();
    await reloadAgents(store);
    store.set({
      busy: false,
      catalogBusyId: null,
      catalogResult: outcome,
      // A false host result is still a failure. Never let it produce a success
      // toast merely because the command returned normally.
      notice: result.ok ? `${t(successKey)}：${result.detail}` : null,
      catalogError: result.ok ? store.state.catalogError : result.detail,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    store.set({
      busy: false,
      catalogBusyId: null,
      catalogError: message,
      catalogResult: { id, ok: false, detail: message, command: '' },
    });
  }
}

export const catalogActions = {
  async loadCatalog(this: AppStore): Promise<void> {
    try {
      this.set({ busy: true, catalogError: null });
      const result = await this.invoke(IPC_CHANNELS.agentCatalogList, undefined) as { entries: AppState['catalog'] };
      this.set({ catalog: result.entries, busy: false });
      // Listing backfills roster agents for already-installed packages.
      await reloadAgents(this);
    } catch (e) {
      this.set({ catalogError: e instanceof Error ? e.message : String(e), busy: false });
    }
  },

  async catalogPlan(this: AppStore, id: string): Promise<{ install: string; uninstall: string; check: string; needsConfirmation: boolean }> {
    return this.invoke(IPC_CHANNELS.agentCatalogPlan, { id }) as Promise<{
      install: string; uninstall: string; check: string; needsConfirmation: boolean;
    }>;
  },

  async catalogInstall(this: AppStore, id: string): Promise<void> {
    await runCatalogAction(this, IPC_CHANNELS.agentCatalogInstall, id, 'store.notice.installed');
  },

  async catalogUpdate(this: AppStore, id: string): Promise<void> {
    await runCatalogAction(this, IPC_CHANNELS.agentCatalogUpdate, id, 'store.notice.updated');
  },

  async catalogRemove(this: AppStore, id: string): Promise<void> {
    await runCatalogAction(this, IPC_CHANNELS.agentCatalogRemove, id, 'store.notice.removed');
  },

  async loadStore(this: AppStore): Promise<void> {
    await Promise.all([this.loadRuntime(), this.loadCatalog(), this.loadToolchain()]);
  },

  async loadRuntime(this: AppStore): Promise<void> {
    try {
      const runtime = await this.invoke(IPC_CHANNELS.runtimeStatus, undefined) as AppState['runtime'];
      this.set({ runtime, runtimeError: null });
    } catch (e) {
      this.set({ runtimeError: e instanceof Error ? e.message : String(e) });
    }
  },

  async installRuntime(this: AppStore): Promise<void> {
    this.set({ runtimeBusy: true, catalogResult: null, runtimeError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.runtimeInstall, { confirm: true }) as {
        ok: boolean; detail: string; version: string | null;
      };
      this.set({
        runtimeBusy: false,
        catalogResult: { id: 'runtime', ok: result.ok, detail: result.detail, command: 'nodejs.org' },
      });
      await this.loadRuntime();
      await this.loadCatalog();
      // A successful status read must not erase the install failure the person just
      // needs to see. Reapply it only after the follow-up reads have settled.
      if (!result.ok) this.set({ runtimeError: result.detail });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.set({
        runtimeBusy: false,
        runtimeError: message,
        catalogResult: { id: 'runtime', ok: false, detail: message, command: '' },
      });
    }
  },

  setDirsInput(this: AppStore, value: string): void {
    this.set({ dirsInput: value });
  },

  async loadToolchain(this: AppStore): Promise<void> {
    try {
      const toolchain = (await this.invoke(IPC_CHANNELS.toolchainStatus, undefined)) as AppState['toolchain'] | null;
      this.set({ toolchain, toolchainError: null, dirsInput: toolchain ? toolchain.dirs.join(';') : '' });
    } catch (e) {
      this.set({ toolchainError: errorMessage(e) });
    }
  },

  async setToolchainDirs(this: AppStore, dirs: string[]): Promise<void> {
    this.set({ toolchainBusy: true, toolchainError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.toolchainSetDirs, { dirs, confirm: true }) as ToolchainStatus & { ok: boolean };
      // Report the state the host answered with, so the person sees the effect
      // without waiting for the follow-up reads. A failed read must not erase it.
      const { ok: writeOk, ...toolchain } = result;
      this.set({ toolchainBusy: false, toolchain, dirsInput: toolchain.dirs.join(';') });
      await this.loadToolchain();
      await this.loadCatalog();
      this.set({
        catalogResult: {
          id: 'toolchain',
          ok: writeOk,
          detail: writeOk
            ? (result.node && result.npm ? t('store.toolchainFound') : t('store.toolchainMissing'))
            : t('store.toolchainNotSaved'),
          command: '',
        },
        // Host refusals are failures too, even if a later read succeeds.
        toolchainError: writeOk ? this.state.toolchainError : t('store.toolchainNotSaved'),
      });
    } catch (e) {
      const message = errorMessage(e);
      this.set({
        toolchainBusy: false,
        toolchainError: message,
        catalogResult: { id: 'toolchain', ok: false, detail: t('store.toolchainNotSaved'), command: '' },
      });
    }
  },
} satisfies CatalogActions;
