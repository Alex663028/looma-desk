// Startup diagnostics.
//
// The worst failure mode for a desktop app is exiting with no window and no message:
// the user concludes "nothing happened". Every startup step is therefore recorded to
// a log in a location that does not depend on the app's own user-data directory,
// because an unwritable user-data directory is one of the ways startup fails.
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { redactUrlToken } from '../host/local-auth.ts';

export const STARTUP_LOG_NAME = 'startup.log';

/** Can we create files in `dir`? Checked by actually writing. */
export function isWritable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.write-probe-${process.pid}`);
    writeFileSync(probe, 'x', { encoding: 'utf8' });
    // Remove it again; a leftover probe file would be litter.
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

export interface LogLocation {
  dir: string;
  path: string;
  /** why this location was chosen, shown in the log header and in error dialogs */
  reason: string;
}

/**
 * Picks a log directory. Preference order:
 *   1. the directory the caller suggests (usually the app's userData)
 *   2. the directory holding the executable
 *   3. the OS temp directory
 * The first writable one wins; the reason is recorded so a support message can say
 * where the log is.
 */
export function chooseLogLocation(candidates: { dir: string; reason: string }[]): LogLocation {
  for (const candidate of candidates) {
    if (!candidate.dir) continue;
    if (isWritable(candidate.dir)) {
      return {
        dir: candidate.dir,
        path: join(candidate.dir, STARTUP_LOG_NAME),
        reason: candidate.reason,
      };
    }
  }
  // The temp directory is the last resort and virtually always writable.
  const fallback = join(tmpdir(), 'looma-desk');
  mkdirSync(fallback, { recursive: true });
  return { dir: fallback, path: join(fallback, STARTUP_LOG_NAME), reason: 'fallback: OS temp directory' };
}

export class StartupLog {
  location: LogLocation;
  lines: string[] = [];

  constructor(location: LogLocation) {
    this.location = location;
    try {
      writeFileSync(
        this.location.path,
        `Looma Desk startup log\nlocation: ${this.location.path}\nreason: ${this.location.reason}\nstarted: ${new Date().toISOString()}\n\n`,
        'utf8',
      );
    } catch {
      // If even the log cannot be written, keep it in memory for the error dialog.
    }
  }

  /**
   * Records one line, mirrored to the file when possible.
   *
   * The token is stripped here rather than only at the call sites that are known to
   * log a URL. `startup.log` is a file on disk in the user-data folder, and the app
   * logs URLs from at least three places (`did-finish-load`, `did-fail-load` and the
   * `loadURL` rejection message); redacting at each one meant the newest call site
   * was one forgotten `redactUrlToken()` away from writing the credential out. Doing
   * it at the only place that touches the file makes the guarantee structural.
   */
  note(step: string, detail = ''): void {
    const line = `${new Date().toISOString()}  ${step}${detail ? `  ${redactUrlToken(detail)}` : ''}`;
    this.lines.push(line);
    try {
      appendFileSync(this.location.path, `${line}\n`, 'utf8');
    } catch {
      // Keep going; the in-memory copy still reaches the dialog.
    }
  }

  /** The last few lines, for showing a person what happened. */
  tail(count = 12): string {
    return this.lines.slice(-count).join('\n');
  }
}

export interface UserDataDecision {
  dir: string;
  fallbackUsed: boolean;
  reason: string;
}

/**
 * Decides which directory the app may use for its state.
 *
 * Chromium refuses to start when it cannot create its singleton lock in the user-data
 * directory, which yields a silent exit. Rather than let that happen, an unwritable
 * primary location is replaced by a writable alternative, and the substitution is
 * reported to the user so their data location is never a mystery.
 */
export function chooseUserDataDir(
  primary: string,
  alternatives: string[],
): UserDataDecision {
  if (isWritable(primary)) {
    return { dir: primary, fallbackUsed: false, reason: 'primary location is writable' };
  }
  for (const alt of alternatives) {
    if (alt && isWritable(alt)) {
      return {
        dir: alt,
        fallbackUsed: true,
        reason: `primary location not writable, using ${alt}`,
      };
    }
  }
  return {
    dir: primary,
    fallbackUsed: false,
    reason: 'no writable location found; startup will likely fail',
  };
}

/** Where the log lives, for the about/settings screen and error dialogs. */
export function describeLog(location: LogLocation): string {
  return existsSync(location.path)
    ? `Startup log: ${location.path}`
    : `Startup log could not be written (${location.reason})`;
}

export { dirname };
