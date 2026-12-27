// Window actions for the app menu: one channel, answered by the desktop shell.
import type { AppStore } from '../app-store.ts';
import type { DesktopWindowAction, DesktopWindowReply } from '../../../contracts/ipc.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';

export interface DesktopActions {
  /**
   * Asks the desktop shell to act on its own window (reload, zoom, full screen,
   * DevTools, minimize, close, quit).
   *
   * The reply says whether it happened; outside the desktop shell (a browser tab,
   * the headless server) the answer is `ok: false` rather than a rejection, so a
   * caller has one message to show. `confirm` is read for `quit` only.
   */
  desktopWindow(action: DesktopWindowAction, options?: { confirm?: boolean }): Promise<DesktopWindowReply>;
}

export const desktopActions: DesktopActions = {
  async desktopWindow(this: AppStore, action, options = {}) {
    const payload = { action, ...(options?.confirm ? { confirm: true } : {}) };
    return await this.invoke(IPC_CHANNELS.desktopWindow, payload) as DesktopWindowReply;
  },
};
