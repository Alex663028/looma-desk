// What the app menu and the restored keyboard shortcuts can do to the desktop
// window, and which key chords trigger them.
//
// Electron installs a default File/Edit/View/Window menu bar that nobody asked for,
// and that bar owned several accelerators. Removing it (Menu.setApplicationMenu(null))
// removes them with it. Measured on Electron 45.4.1 / Windows 11 with real key
// events injected through the OS:
//
//   Ctrl+C/V/X/A, Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z, Delete   still work — Chromium
//                                                        handles these itself
//   zoom (Ctrl+-, Ctrl+Shift+=, Ctrl+0), F11, Ctrl+Shift+I, Ctrl+R, Ctrl+Shift+R,
//   Ctrl+M, Ctrl+W                                        become no-ops
//
// The second group is restored here through `before-input-event`, which fires in
// the browser process before the page sees the key. Two chords are deliberately
// left to the page, because the renderer already owns them: Ctrl+R is its data
// refresh, and Ctrl+0 is "go to MCP tools" outside a text field (the renderer asks
// for `zoom-reset` itself while a field has focus, which is the same split the old
// View menu produced by accident).
//
// No Electron import: the window is an interface, so the mapping and the actions are
// plain functions a test can run.

import type { DesktopWindowAction } from '../contracts/ipc.ts';

/** The slice of a BrowserWindow the actions need. */
export interface WindowTarget {
  reload(): void;
  reloadIgnoringCache(): void;
  getZoomLevel(): number;
  setZoomLevel(level: number): void;
  isFullScreen(): boolean;
  setFullScreen(on: boolean): void;
  toggleDevTools(): void;
  minimize(): void;
  isMaximized(): boolean;
  maximize(): void;
  unmaximize(): void;
  close(): void;
}

/** Every action except `quit`, which ends the app rather than touching the window. */
export type WindowOnlyAction = Exclude<DesktopWindowAction, 'quit'>;

/** One zoom step, the distance the former View → Zoom In / Zoom Out items used. */
export const ZOOM_STEP = 0.5;

/** Performs one window action. Throws only what the window itself throws. */
export function performWindowAction(target: WindowTarget, action: WindowOnlyAction): void {
  switch (action) {
    case 'reload':
      target.reload();
      break;
    case 'force-reload':
      target.reloadIgnoringCache();
      break;
    case 'zoom-in':
      target.setZoomLevel(target.getZoomLevel() + ZOOM_STEP);
      break;
    case 'zoom-out':
      target.setZoomLevel(target.getZoomLevel() - ZOOM_STEP);
      break;
    case 'zoom-reset':
      target.setZoomLevel(0);
      break;
    case 'toggle-fullscreen':
      target.setFullScreen(!target.isFullScreen());
      break;
    case 'toggle-devtools':
      target.toggleDevTools();
      break;
    case 'minimize':
      target.minimize();
      break;
    case 'toggle-maximize':
      if (target.isMaximized()) target.unmaximize();
      else target.maximize();
      break;
    case 'close':
      target.close();
      break;
  }
}

/** A key as `before-input-event` reports it; only these fields are read. */
export interface KeyInput {
  type: string;
  key: string;
  code: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  isAutoRepeat?: boolean;
}

/**
 * `process.platform`. Only `darwin` is singled out; Electron ships for Windows,
 * Linux and macOS, and the Windows and Linux behaviour is the same one.
 */
export type ShortcutPlatform = NodeJS.Platform;

/**
 * The action a key press triggers, or null when the chord belongs to the page.
 *
 * Matching reads the physical `code` first and falls back to `key` for a layout
 * that reports neither, so a non-US keyboard still zooms with the key next to
 * Backspace. Shift is free for the zoom chords: the old menu only zoomed in on
 * Ctrl+Shift+=, the "+" character, and Ctrl+= is the one people actually press.
 */
export function shortcutForInput(input: KeyInput, platform: ShortcutPlatform): DesktopWindowAction | null {
  // macOS keeps its system menu bar, which still owns every one of these.
  if (platform === 'darwin') return null;
  if (input.type !== 'keyDown' && input.type !== 'rawKeyDown') return null;
  if (input.alt || input.meta) return null;
  // A held key repeats; a repeating toggle would flicker on every repeat.
  const oneShot = (action: DesktopWindowAction): DesktopWindowAction | null =>
    (input.isAutoRepeat ? null : action);
  const key = input.key;
  const code = input.code;

  if (!input.control) {
    if (key === 'F11') return oneShot('toggle-fullscreen');
    if (key === 'F12') return oneShot('toggle-devtools');
    return null;
  }

  // Ctrl held. Shift is part of the chord from here on.
  if (code === 'Equal' || code === 'NumpadAdd' || key === '=' || key === '+') return 'zoom-in';
  if (code === 'Minus' || code === 'NumpadSubtract' || key === '-' || key === '_') return 'zoom-out';
  if (!input.shift) {
    if (code === 'KeyM' || key === 'm' || key === 'M') return oneShot('minimize');
    if (code === 'KeyW' || key === 'w' || key === 'W') return oneShot('close');
    return null;
  }
  if (code === 'KeyI' || key === 'I') return oneShot('toggle-devtools');
  if (code === 'KeyR' || key === 'R') return oneShot('force-reload');
  return null;
}

/** What the installer of the shortcuts needs from a web contents. */
export interface BeforeInputSource {
  on(event: 'before-input-event', listener: (event: { preventDefault(): void }, input: KeyInput) => void): unknown;
}

/**
 * Restores the accelerators for one web contents.
 *
 * A claimed key is consumed (`preventDefault`): the page must not also react to
 * Ctrl+W or F11. Returns the listener so the caller can remove it with `off`.
 */
export function attachWindowShortcuts(
  source: BeforeInputSource,
  perform: (action: DesktopWindowAction) => void,
  platform: ShortcutPlatform,
): (event: { preventDefault(): void }, input: KeyInput) => void {
  const listener = (event: { preventDefault(): void }, input: KeyInput): void => {
    const action = shortcutForInput(input, platform);
    if (action === null) return;
    event.preventDefault();
    perform(action);
  };
  source.on('before-input-event', listener);
  return listener;
}
