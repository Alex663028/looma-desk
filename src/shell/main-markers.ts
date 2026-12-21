// Runtime markers and diagnostic files for the Electron main process.
// Kept out of main.ts so startup wiring stays readable; policy decisions
// themselves remain in sandbox-policy.ts and bootstrap-main.ts.
import { app } from 'electron';
import { dirname, join } from 'node:path';
import { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { writeSandboxMarkerFile } from './sandbox-policy.ts';

export type Note = (step: string, detail?: string) => void;

/**
 * Dedicated evidence left only after a sandbox-specific startup failure. Unlike
 * the boot marker, this changes security policy: later launches stay unsandboxed
 * until it is removed or LOOMA_RENDERER_SANDBOX=1 explicitly overrides it.
 */
export const SANDBOX_MARKER = 'renderer-sandbox-unavailable';

/** Diagnostic only: its presence never changes the sandbox policy. */
export const BOOT_MARKER = 'startup-in-progress';

/** Directory that survives a crash: the data folder, or beside the executable. */
export function durableDir(): string {
  try {
    const dir = app.getPath('userData');
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return dirname(process.execPath);
  }
}

export function bootMarkerPath(): string {
  return join(durableDir(), BOOT_MARKER);
}

export function readTextIfPresent(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

export function clearBootMarker(): void {
  try {
    if (existsSync(bootMarkerPath())) unlinkSync(bootMarkerPath());
  } catch { /* a read-only folder only disables diagnostics, not startup */ }
}

export function markBooting(): void {
  try {
    writeFileSync(bootMarkerPath(), new Date().toISOString(), 'utf8');
  } catch { /* a read-only folder only disables the diagnostic marker */ }
}

/** Where the marker lives: beside the executable, or in the data folder. */
export function sandboxMarkerPath(): string {
  try {
    return join(app.getPath('userData'), SANDBOX_MARKER);
  } catch {
    return join(dirname(process.execPath), SANDBOX_MARKER);
  }
}

/** Writes the marker atomically; the policy module owns the file format. */
function writeSandboxMarker(reason: string): void {
  writeSandboxMarkerFile(sandboxMarkerPath(), reason, new Date().toISOString());
}

/**
 * Records a proven sandbox startup failure, and reports whether the evidence is on disk.
 *
 * The return value is the point. A caller that relaunches regardless of it produces a
 * machine that restarts forever without ever learning anything: no marker, so the next
 * launch enables the sandbox, hits the same crash, and relaunches again. Swallowing the
 * failure here would hide that loop; refusing to relaunch turns it into one visible error.
 */
export function recordSandboxUnavailable(reason: string, note: Note): boolean {
  try {
    writeSandboxMarker(reason);
    note('renderer sandbox', `recorded as unavailable: ${reason}`);
    return true;
  } catch (e) {
    note('renderer sandbox', `could not record: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * Dates a marker left by an older build. Returns whether the date is now on disk.
 *
 * The policy honours an undated marker once so an upgrade does not re-break a working
 * machine, but honouring it *without* dating it would be permanent: the relaunch path
 * that writes markers cannot run while the sandbox is already off, so nothing would
 * ever add the `Recorded:` line the TTL reads. Dating it now starts the clock.
 *
 * The return value matters: if the write fails (the data folder became read-only), the
 * marker would stay undated and be trusted again on every launch — the same unbounded
 * downgrade, just reached through a different door. The caller retries the sandbox
 * instead, which is a few seconds of risk against an indefinite one.
 */
export function stampSandboxMarker(reason: string, note: Note): boolean {
  try {
    writeSandboxMarker(reason);
    note('renderer sandbox', 'undated marker dated; the retry window now applies');
    return true;
  } catch (e) {
    note('renderer sandbox', `could not date the marker: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
