// Startup hardening for the Electron main process.
//
// The failure this exists to prevent: Chromium cannot create its singleton lock in
// the user-data directory ("Lock file can not be created: Access denied"), so the
// process exits before any window appears and the user sees nothing at all. Every
// step below is either a guard against that class of failure or a way to make the
// failure visible.
import {
  StartupLog, chooseLogLocation, chooseUserDataDir, describeLog,
  type LogLocation, type UserDataDecision,
} from './startup-log.ts';

export interface StartupHost {
  /** `app.getPath('userData')` before any window exists */
  userDataPath: string;
  /** directory containing the executable, or the project root in development */
  exeDir: string;
  /** `app.getPath('temp')`, used as the last writable resort */
  tempDir: string;
  /** per-user application data root, e.g. %LOCALAPPDATA% on Windows */
  localAppDataDir: string;
  isPackaged: boolean;
  setUserDataPath(path: string): void;
  showError(title: string, message: string): void;
}

export interface StartupResult {
  log: StartupLog;
  userData: UserDataDecision;
  /**
   * A message worth showing once the window exists. A modal dialog here would block
   * startup behind an error box the person has to dismiss, so the notice travels to
   * the UI instead.
   */
  notice: string | null;
}

/** Candidate log directories, most useful first. */
export function logCandidates(host: StartupHost): { dir: string; reason: string }[] {
  return [
    { dir: host.userDataPath, reason: 'app user-data directory' },
    { dir: host.exeDir, reason: 'directory containing the executable' },
    { dir: host.tempDir, reason: 'OS temp directory' },
  ];
}

/**
 * Prepares logging and makes sure the state directory is writable.
 *
 * Order matters: the log must exist before anything that can fail, and the user-data
 * override must be applied before Chromium creates its lock.
 */
export function prepareStartup(host: StartupHost): StartupResult {
  const location: LogLocation = chooseLogLocation(logCandidates(host));
  const log = new StartupLog(location);
  log.note('startup', `packaged=${host.isPackaged} exeDir=${host.exeDir}`);
  log.note('log-location', `${location.path} (${location.reason})`);

  // An unwritable user-data directory is fatal for Chromium. Substitute a writable
  // one and say so, rather than dying silently.
  // A proper per-user directory comes first: next to the executable is only usable
  // for a portable copy, and is read-only under Program Files.
  const decision = chooseUserDataDir(host.userDataPath, [
    host.localAppDataDir ? `${host.localAppDataDir}\\Looma Desk` : '',
    host.exeDir ? `${host.exeDir}\\data` : '',
    `${host.tempDir}\\looma-desk-user-data`,
  ]);
  log.note('user-data', `${decision.dir} (${decision.reason})`);

  let notice: string | null = null;
  if (decision.fallbackUsed) {
    try {
      host.setUserDataPath(decision.dir);
      log.note('user-data', 'applied override');
      // A substitution means the person's state is somewhere unexpected. Say so, but
      // never block startup to say it.
      notice = `The normal data folder was not writable, so Looma Desk is using ${decision.dir}`;
    } catch (e) {
      log.note('user-data', `override failed: ${e instanceof Error ? e.message : String(e)}`);
      notice = `Could not switch data folders; some features may fail. ${describeLog(location)}`;
    }
  } else if (decision.reason.includes('no writable')) {
    log.note('user-data', 'no writable location; continuing anyway');
    notice = `No writable data folder was found; saving may fail. ${describeLog(location)}`;
  }

  return { log, userData: decision, notice };
}

/**
 * Reports fatal problems in a way a person can act on: a dialog naming the log,
 * plus the last lines inline. Never throws.
 */
export function reportFatal(
  host: StartupHost,
  log: StartupLog,
  error: unknown,
): void {
  const message = error instanceof Error ? `${error.message}\n\n${error.stack ?? ''}` : String(error);
  log.note('FATAL', message.split('\n')[0] ?? message);
  try {
    host.showError(
      'Looma Desk could not start',
      `${message}\n\n${describeLog(log.location)}\n\nLast steps:\n${log.tail()}`,
    );
  } catch {
    // A dialog failure must not mask the original error.
  }
}

/** Message for the case where another instance already owns the app. */
export function alreadyRunningMessage(): string {
  return (
    'Looma Desk is already running.\n\n'
    + 'Look for it in the system tray, or close the other window first. '
    + 'If no window is visible, end any leftover "Looma Desk" process in Task Manager and try again.'
  );
}
