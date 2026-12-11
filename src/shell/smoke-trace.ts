// The smoke-report sink.
//
// A packaged Windows app has no attached console, so a non-interactive verification
// run reports progress by appending lines to a file named by `LOOMA_SMOKE_REPORT`.
// That file is a second place a URL can be written to disk, next to `startup.log`, and
// it used to receive whatever the caller passed straight through — it was safe only
// because today's call happens to print the tokenless `uiUrl`.
//
// Kept out of the Electron entry point so the guarantee can be tested without launching
// Chromium: a redaction rule enforced only at call sites in an untestable file is a
// convention, not a boundary.
import { appendFileSync } from 'node:fs';
import { redactUrlToken } from '../host/local-auth.ts';

/**
 * Appends one line to the smoke report, with any token stripped and any failure
 * swallowed. Tracing must never be able to affect startup: a missing or read-only
 * report path costs a diagnostic, not the launch.
 */
export function appendSmokeTraceLine(path: string | undefined, line: string): void {
  if (!path) return;
  try {
    appendFileSync(path, `${redactUrlToken(line)}\n`, 'utf8');
  } catch {
    // Tracing is best-effort by design.
  }
}
