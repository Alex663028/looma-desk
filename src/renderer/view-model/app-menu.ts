// The app menu behind the rail's menu button.
//
// It replaces Electron's default File/Edit/View/Window bar, so the list starts from
// what that bar did on Windows: File → Exit; View → Reload, Force Reload, Toggle
// Developer Tools, Actual Size, Zoom In, Zoom Out, Toggle Full Screen; Window →
// Minimize, Zoom, Close.
//
// The Edit items (Undo, Redo, Cut, Copy, Paste, Delete, Select All) are left out on
// purpose. They act on whatever has focus, and a menu inside the page takes that
// focus away, so they could only ever be no-ops here. Nothing is lost: their keys
// still work, because Chromium handles Ctrl+C/V/X/A/Z/Y and Delete itself.
//
// Around the old bar's actions the menu holds the in-app commands a File menu is
// expected to carry (new conversation, new agent, settings, about), the same ones
// the command palette runs. The model is pure so the list can be tested without a
// browser; the component only renders it.

import type { DesktopWindowAction } from '../../contracts/ipc.ts';
import { t } from './i18n.ts';
import { shortcutLabel, type KeyChord } from './command-palette.ts';

export type LocalMenuAction = 'new-conversation' | 'new-agent' | 'settings' | 'refresh' | 'about';

export interface AppMenuItem {
  id: string;
  /** already translated */
  label: string;
  /** right-aligned hint, e.g. `Ctrl+Shift+R` */
  shortcut?: string;
  /** the window action sent through `looma:desktop.window` */
  window?: DesktopWindowAction;
  /** what the renderer does itself */
  local?: LocalMenuAction;
  /** drawn in the danger colour: it ends the session */
  danger?: boolean;
}

export interface AppMenuSection {
  id: string;
  /** group heading; the last section has none */
  title: string;
  items: AppMenuItem[];
}

export interface AppMenuOptions {
  /** inside the desktop shell, where a window exists to zoom, reload or close */
  desktop: boolean;
  platform: 'mac' | 'other';
}

/** Whether the page is running as the desktop app rather than in a browser tab. */
export function detectDesktopShell(userAgent: string): boolean {
  return /\bElectron\//i.test(userAgent);
}

/** Every action the menu lists as a window action, in menu order. */
export function windowActionsOf(sections: AppMenuSection[]): DesktopWindowAction[] {
  return sections.flatMap((section) => section.items.flatMap((item) => (item.window ? [item.window] : [])));
}

export function buildAppMenu(options: AppMenuOptions): AppMenuSection[] {
  const { desktop, platform } = options;
  const keys = (chord: KeyChord): string => shortcutLabel(chord, platform);
  const view: AppMenuItem[] = [
    { id: 'refresh', label: t('app.refresh'), shortcut: keys({ key: 'r', ctrl: true }), local: 'refresh' },
  ];
  if (desktop) {
    view.push(
      // Ctrl+R is the data refresh above, as it always was; the page itself reloads from here.
      { id: 'reload', label: t('menu.reload'), window: 'reload' },
      { id: 'force-reload', label: t('menu.forceReload'), shortcut: keys({ key: 'r', ctrl: true, shift: true }), window: 'force-reload' },
      { id: 'zoom-in', label: t('menu.zoomIn'), shortcut: keys({ key: '=', ctrl: true }), window: 'zoom-in' },
      { id: 'zoom-out', label: t('menu.zoomOut'), shortcut: keys({ key: '-', ctrl: true }), window: 'zoom-out' },
      { id: 'zoom-reset', label: t('menu.zoomReset'), shortcut: keys({ key: '0', ctrl: true }), window: 'zoom-reset' },
      { id: 'toggle-fullscreen', label: t('menu.fullscreen'), shortcut: keys({ key: 'F11' }), window: 'toggle-fullscreen' },
      { id: 'toggle-devtools', label: t('menu.devtools'), shortcut: keys({ key: 'F12' }), window: 'toggle-devtools' },
    );
  }
  const sections: AppMenuSection[] = [
    {
      id: 'app',
      title: t('menu.section.app'),
      items: [
        { id: 'new-conversation', label: t('palette.newConversation'), local: 'new-conversation' },
        { id: 'new-agent', label: t('palette.newAgent'), local: 'new-agent' },
        { id: 'settings', label: t('app.pane.settings'), shortcut: keys({ key: ',', ctrl: true }), local: 'settings' },
      ],
    },
    { id: 'view', title: t('menu.section.view'), items: view },
  ];
  if (desktop) {
    sections.push({
      id: 'window',
      title: t('menu.section.window'),
      items: [
        { id: 'minimize', label: t('menu.minimize'), shortcut: keys({ key: 'm', ctrl: true }), window: 'minimize' },
        { id: 'toggle-maximize', label: t('menu.maximize'), window: 'toggle-maximize' },
        { id: 'close', label: t('menu.closeWindow'), shortcut: keys({ key: 'w', ctrl: true }), window: 'close' },
      ],
    });
  }
  sections.push({
    id: 'footer',
    title: '',
    items: [
      { id: 'about', label: t('menu.about'), local: 'about' },
      // Only the desktop shell can quit, so the item only exists there.
      ...(desktop
        ? [{ id: 'quit' as const, label: t('menu.quit'), window: 'quit' as const, danger: true }]
        : []),
    ],
  });
  return sections;
}
