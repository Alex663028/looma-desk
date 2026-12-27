// Binds the pure window actions to the real BrowserWindow, and gives the host the
// controller the app menu's channel (`looma:desktop.window`) ends in.
//
// The controller is the shell's answer to the host's `DesktopController`, the same
// arrangement `remote-controller.ts` uses for the gateway: the host stays free of
// Electron, and the app menu has one dispatch path like every other action.
import type { BrowserWindow } from 'electron';
import type { DesktopController } from '../host/app-host.ts';
import type { DesktopWindowAction } from '../contracts/ipc.ts';
import {
  attachWindowShortcuts, performWindowAction, type ShortcutPlatform, type WindowTarget,
} from './window-actions.ts';

export interface DesktopControllerOptions {
  /**
   * The live window, read on each use rather than captured: it is created after the
   * services start and can be recreated by "activate".
   */
  getWindow: () => BrowserWindow | null;
  /** Ends the app; the shell passes `app.quit`. */
  quit: () => void;
}

/** The BrowserWindow as the pure actions see it. */
export function windowTarget(win: BrowserWindow): WindowTarget {
  const contents = win.webContents;
  return {
    reload: () => { contents.reload(); },
    reloadIgnoringCache: () => { contents.reloadIgnoringCache(); },
    getZoomLevel: () => contents.getZoomLevel(),
    setZoomLevel: (level) => { contents.setZoomLevel(level); },
    isFullScreen: () => win.isFullScreen(),
    setFullScreen: (on) => { win.setFullScreen(on); },
    toggleDevTools: () => { contents.toggleDevTools(); },
    minimize: () => { win.minimize(); },
    isMaximized: () => win.isMaximized(),
    maximize: () => { win.maximize(); },
    unmaximize: () => { win.unmaximize(); },
    close: () => { win.close(); },
  };
}

export function createDesktopController(options: DesktopControllerOptions): DesktopController {
  return {
    perform(action) {
      if (action === 'quit') {
        options.quit();
        return;
      }
      const win = options.getWindow();
      if (!win || win.isDestroyed()) throw new Error('no desktop window to act on');
      performWindowAction(windowTarget(win), action);
    },
  };
}

/**
 * Restores the menu bar's accelerators for one window.
 *
 * The page's own contents come first. DevTools is a second web contents whose keys
 * never reach the page's listener, and the old menu bar answered there too (F11,
 * zoom, close), so it gets the same listener when it opens.
 */
export function attachWindowShortcutsTo(
  win: BrowserWindow,
  perform: (action: DesktopWindowAction) => void,
  platform: ShortcutPlatform,
): void {
  attachWindowShortcuts(win.webContents, perform, platform);
  win.webContents.on('devtools-opened', () => {
    const devtools = win.webContents.devToolsWebContents;
    if (devtools && !devtools.isDestroyed()) attachWindowShortcuts(devtools, perform, platform);
  });
}
