// Retired: the startup update dialog.
//
// Updates now live inside the client interface — the status bar flags a newer
// release and Settings → About/Update downloads, verifies and installs it with
// the person's explicit confirmation (see `src/host/update-service.ts`). A
// second, modal prompt at launch would only double-notify, so this entry point
// is kept for its call site in `main.ts` and deliberately does nothing beyond
// noting why. `LOOMA_DISABLE_UPDATE_CHECK=1` keeps its meaning at the new
// location: the host's update service reads it and reports auto-check off, so
// the renderer's launch check is skipped exactly as the dialog was.
import type { BrowserWindow } from 'electron';

export interface UpdatePromptOptions {
  hiddenWindow: boolean;
  note: (step: string, detail?: string) => void;
}

/**
 * Formerly offered a newer release in a dialog shortly after launch.
 *
 * The signature is retained so `main.ts` wiring is unchanged; the check itself
 * moved into the client (status bar + Settings), so there is no dialog here.
 */
export function scheduleUpdateCheck(_window: BrowserWindow, options: UpdatePromptOptions): void {
  if (options.hiddenWindow) return;
  options.note('update check', 'in-client (Settings → About/Update); no startup dialog');
}
