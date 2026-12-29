// In-client update actions: status, check, download, install, auto-check.
//
// Downloading is a long host call, so progress comes from polling the status
// channel while it runs; the same poller resumes after a reload that lands
// mid-download. The launch check is silent: a failure there leaves no error
// anywhere, exactly as the host reports it.
import type { AppStore } from '../app-store.ts';
import type { UpdateStatusView } from '../../../contracts/ipc.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';

export interface UpdateActions {
  /** Reads the host's update state without starting anything. */
  loadUpdateStatus(): Promise<void>;
  /**
   * Once after launch: read the state, then check quietly when auto-check is on.
   * Safe to call again; the host refuses to overlap checks.
   */
  autoCheckUpdate(): Promise<void>;
  checkUpdate(): Promise<void>;
  downloadUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  setAutoCheck(enabled: boolean): Promise<void>;
}

const POLL_MS = 500;
const pollers = new WeakMap<AppStore, ReturnType<typeof setInterval>>();

function isActive(status: UpdateStatusView | null): boolean {
  return status !== null
    && (status.phase === 'downloading' || status.phase === 'verifying' || status.phase === 'checking');
}

/** Polls progress while the host is busy; stops itself when it settles. */
function ensurePolling(store: AppStore): void {
  if (pollers.has(store)) return;
  const timer = setInterval(() => {
    void store.loadUpdateStatus().then(() => {
      if (!isActive(store.state.update)) {
        clearInterval(timer);
        pollers.delete(store);
      }
    });
  }, POLL_MS);
  pollers.set(store, timer);
}

async function apply(
  store: AppStore,
  pending: Promise<unknown>,
  silent = false,
): Promise<void> {
  try {
    const status = await pending as UpdateStatusView;
    if (status && typeof status === 'object' && 'phase' in status) {
      store.set({ update: status });
      if (isActive(status)) ensurePolling(store);
    }
  } catch (e) {
    // The host reports update failures inside the status itself, so this is a
    // transport failure. The silent launch path swallows it; a button press
    // surfaces it instead of appearing to do nothing.
    if (!silent) store.set({ error: e instanceof Error ? e.message : String(e) });
  }
}

export const updateActions = {
  async loadUpdateStatus(this: AppStore): Promise<void> {
    await apply(this, this.invoke(IPC_CHANNELS.updateStatus, undefined), true);
  },

  async autoCheckUpdate(this: AppStore): Promise<void> {
    await this.loadUpdateStatus();
    if (!this.state.update?.autoCheck) return;
    if (this.state.update.phase !== 'idle') return;
    await apply(this, this.invoke(IPC_CHANNELS.updateCheck, { manual: false }), true);
  },

  async checkUpdate(this: AppStore): Promise<void> {
    // Optimistic feedback: the click must visibly do something at once, even
    // when the host answers in milliseconds with the same phase as before
    // (already up-to-date / same error), which otherwise reads as "the
    // button does nothing". Polling then mirrors the host's real state.
    if (this.state.update) {
      this.set({ update: { ...this.state.update, phase: 'checking', error: null, errorKind: null } });
    }
    ensurePolling(this);
    try {
      await apply(this, this.invoke(IPC_CHANNELS.updateCheck, { manual: true }));
    } finally {
      // Transport failure left us in the optimistic phase; surface it in
      // the card itself, not only as a toast that may already have shown.
      if (this.state.update?.phase === 'checking' && this.state.error) {
        this.set({
          update: { ...this.state.update, phase: 'error', error: this.state.error, errorKind: 'other' },
        });
      }
    }
  },

  async downloadUpdate(this: AppStore): Promise<void> {
    // The click is the confirmation; polling shows progress while the host
    // downloads and verifies, and the final status replaces the polled one.
    ensurePolling(this);
    await apply(this, this.invoke(IPC_CHANNELS.updateDownload, { confirm: true }));
  },

  async installUpdate(this: AppStore): Promise<void> {
    await apply(this, this.invoke(IPC_CHANNELS.updateInstall, { confirm: true }));
  },

  async setAutoCheck(this: AppStore, enabled: boolean): Promise<void> {
    await apply(this, this.invoke(IPC_CHANNELS.updateSetAutoCheck, { enabled }));
  },
} satisfies UpdateActions;
