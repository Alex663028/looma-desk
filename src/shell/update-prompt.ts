// In-app update notice. Advisory only: the installer is unsigned, so this never
// downloads or runs a replacement; it opens the official release page instead.
import { app, dialog, shell, type BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkForUpdate, shouldOfferUpdate } from './update-check.ts';

const SKIPPED_UPDATE_FILE = 'skipped-update.json';

/** The version the person asked not to hear about again, if any. */
function readSkippedUpdate(): string | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(app.getPath('userData'), SKIPPED_UPDATE_FILE), 'utf8'));
    if (typeof raw !== 'object' || raw === null) return null;
    const version = (raw as { version?: unknown }).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** Best-effort: a failed preference write must never disturb startup or shutdown. */
function rememberSkippedUpdate(version: string): void {
  try {
    const dir = app.getPath('userData');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, SKIPPED_UPDATE_FILE), JSON.stringify({ version }), 'utf8');
  } catch {
    // Update prompts are advisory; forgetting a skip is harmless.
  }
}

export interface UpdatePromptOptions {
  hiddenWindow: boolean;
  note: (step: string, detail?: string) => void;
}

/**
 * Offers a newer release once per launch, shortly after the window is up.
 *
 * Deliberately a notice, not a silent self-updater: the installer is unsigned, so
 * downloading and running a replacement behind the person's back would look the
 * same as tampering. Only the official repository's release page is ever opened.
 * Any failure is logged and ignored; the app works offline and must not depend on
 * GitHub being reachable. Set LOOMA_DISABLE_UPDATE_CHECK=1 to turn it off.
 */
export function scheduleUpdateCheck(window: BrowserWindow, options: UpdatePromptOptions): void {
  const { hiddenWindow, note } = options;
  if (!app.isPackaged || hiddenWindow) return;
  if (process.env['LOOMA_DISABLE_UPDATE_CHECK'] === '1') return;
  let shown = false;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const info = await checkForUpdate({ currentVersion: app.getVersion(), arch: process.arch });
        if (!info || shown || window.isDestroyed() || !shouldOfferUpdate(info.version, readSkippedUpdate())) return;
        shown = true;
        note('update available', `${info.version} asset=${info.assetName ?? 'release-page'}`);
        const zh = app.getLocale().toLowerCase().startsWith('zh');
        const result = await dialog.showMessageBox(window, {
          type: 'info',
          title: zh ? 'Looma Desk 更新' : 'Looma Desk update',
          message: zh ? `发现新版本 ${info.version}` : `Looma Desk ${info.version} is available`,
          detail: zh
            ? `当前版本 ${app.getVersion()}。是否打开官方下载页？`
            : `You are running ${app.getVersion()}. Open the official download page?`,
          buttons: zh ? ['打开下载页', '跳过此版本', '稍后'] : ['Open download page', 'Skip this version', 'Later'],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });
        if (result.response === 0) await shell.openExternal(info.downloadUrl);
        if (result.response === 1) {
          rememberSkippedUpdate(info.version);
          note('update skipped', info.version);
        }
      } catch (e) {
        note('update check failed', e instanceof Error ? e.message : String(e));
      }
    })();
  }, 8_000);
  timer.unref?.();
}
