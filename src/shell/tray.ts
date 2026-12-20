// Desktop tray icon, opt-in via LOOMA_TRAY=1.
//
// Kept apart from `main.ts` so the native tray construction (the part that cannot be
// caught by a JS try/catch when it fails) is isolated from startup wiring.
import { Menu, Tray, nativeImage } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Resolves the tray icon: beside the resources when packaged, else from build/. */
export function trayIconPath(options: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
}): string | null {
  const candidates = options.isPackaged
    ? [join(options.resourcesPath, 'icon.png')]
    : [join(options.appPath, 'build', 'icon.png')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Builds the tray; throws when no usable icon exists so the caller can skip it. */
export function trayFor(options: {
  iconPath: string | null;
  onOpen: () => void;
  onQuit: () => void;
}): Tray {
  // An invisible tray is worse than no tray: it hides the app with no way back. Use
  // the real icon, and if it is missing let the caller skip the tray entirely.
  const iconPath = options.iconPath;
  if (!iconPath) throw new Error('no tray icon available');
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) throw new Error(`tray icon could not be read: ${iconPath}`);
  // 16px renders crisply in the Windows notification area.
  const tray = new Tray(image.resize({ width: 16, height: 16 }));
  tray.setToolTip('Looma Desk');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Looma Desk', click: () => { options.onOpen(); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { options.onQuit(); } },
  ]));
  tray.on('click', () => { options.onOpen(); });
  return tray;
}
