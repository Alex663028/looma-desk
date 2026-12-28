// Pure renderer-sandbox policy. Kept separate from Electron so the security
// decisions can be tested without launching Chromium.
//
// The sandbox is on by default except on Windows, where Chromium's sandbox
// fails to initialise on real machines often enough (process exits before any
// window or log, so the crash-signature fallback never fires) that the desktop
// shortcut simply does nothing. Windows therefore defaults to --no-sandbox;
// LOOMA_RENDERER_SANDBOX=1 forces it on there. The application-level opt-out is
// LOOMA_RENDERER_SANDBOX=0; LOOMA_RENDERER_SANDBOX=1 and the legacy
// LOOMA_SANDBOX=1 explicitly force it on. A dedicated marker left by a proven
// startup sandbox failure turns it off on later launches, with a visible notice.
import { chmodSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

export const SANDBOX_STARTUP_WINDOW_MS = 20_000;
/** Windows STATUS_BREAKPOINT, observed when Chromium's sandbox cannot initialise. */
export const WINDOWS_STATUS_BREAKPOINT = -2147483645;

/**
 * How long a recorded sandbox failure is trusted.
 *
 * A marker written once used to disable the sandbox on every later launch, with no
 * expiry — one transient crash (an interrupted driver update, an antivirus scan at
 * exactly the wrong moment) permanently downgraded that machine. After this window
 * the sandbox is tried again; if it still cannot start, the failure is recorded
 * again and the app is back to unsandboxed within one launch. That is the right
 * trade: a retry costs a few seconds, while a permanent downgrade lasts forever.
 */
export const SANDBOX_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MARKER_HEADER = 'Looma Desk renderer sandbox unavailable';
const LEGACY_MARKER_TEXT = 'The renderer sandbox could not start on this machine';

export type SandboxPolicySource =
  | 'default'
  | 'forced-off'
  | 'forced-on'
  | 'legacy-force-on'
  | 'platform-default'
  | 'marker';

export interface SandboxPolicy {
  enabled: boolean;
  source: SandboxPolicySource;
  /** Why the sandbox is off, suitable for logs and the startup notice. */
  reason: string | null;
  /** A non-blocking message injected into the renderer at startup. */
  notice: string | null;
  /**
   * The marker that produced this policy has no readable timestamp and must be
   * rewritten with one before the next launch, so the TTL actually starts counting.
   *
   * Honouring an undated marker without stamping it would be a permanent downgrade
   * behind a TTL that never fires: `recordSandboxUnavailable()` only runs from the
   * relaunch path, which cannot happen once the sandbox is already off.
   */
  stampMarker: boolean;
}

export interface SandboxPolicyInput {
  rendererSandbox?: string;
  /** Legacy alias: only the explicit value 1 has an effect. */
  legacySandbox?: string;
  /** Contents of the dedicated marker file, if one exists. */
  markerText?: string | null;
  /** Injected for tests; defaults to the real clock. */
  clock?: () => number;
  /** Injected for tests; defaults to the host platform. */
  platform?: string;
}

/**
 * Reads the `Recorded:` timestamp out of a marker.
 *
 * Returns null when it is missing or unparseable. An unreadable timestamp is treated
 * as *expired* rather than fresh: the safe direction is to retry the sandbox, and a
 * marker whose date cannot be read is not evidence strong enough to downgrade a
 * machine forever.
 */
export function sandboxMarkerRecordedAt(markerText: string | null | undefined): number | null {
  if (!markerText) return null;
  const match = /^Recorded:\s*(.+)$/m.exec(markerText);
  if (!match?.[1]) return null;
  const parsed = Date.parse(match[1].trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * True when a marker is still recent enough to act on.
 *
 * A marker written by an older build has no recognised timestamp at all; it is
 * allowed to keep the sandbox off exactly once, so an upgrade does not immediately
 * re-break a machine that the marker was protecting. "Exactly once" depends on the
 * caller honouring `SandboxPolicy.stampMarker` and dating the file — trusting an
 * undated marker without rewriting it would be an unbounded downgrade wearing a TTL.
 */
export function sandboxMarkerIsFresh(
  markerText: string | null | undefined,
  now: number,
  ttlMs: number = SANDBOX_MARKER_TTL_MS,
): boolean {
  const recordedAt = sandboxMarkerRecordedAt(markerText);
  if (recordedAt === null) return true;
  const age = now - recordedAt;
  // A timestamp far in the future is not a reason to trust it forever.
  if (age < -ttlMs) return false;
  return age < ttlMs;
}

/**
 * Recognises both the current marker format and the plain-text marker written by
 * older builds. Unrelated or corrupt files do not weaken the default policy.
 */
export function sandboxMarkerReason(markerText: string | null | undefined): string | null {
  if (!markerText) return null;
  if (!markerText.includes(MARKER_HEADER) && !markerText.includes(LEGACY_MARKER_TEXT)) return null;
  const match = /^Reason:\s*(.+)$/m.exec(markerText);
  return match?.[1]?.trim() || 'a previous launch recorded a sandbox startup failure';
}

export function resolveSandboxPolicy(input: SandboxPolicyInput): SandboxPolicy {
  // The current variable wins if both variables are present, so an old exported
  // LOOMA_SANDBOX=1 cannot silently undo an explicit LOOMA_RENDERER_SANDBOX=0.
  if (input.rendererSandbox === '0') {
    return {
      enabled: false,
      source: 'forced-off',
      reason: 'LOOMA_RENDERER_SANDBOX=0',
      notice: 'The renderer sandbox is disabled by LOOMA_RENDERER_SANDBOX=0. '
        + 'Remove that variable and restart to restore the default sandbox.',
      stampMarker: false,
    };
  }
  if (input.rendererSandbox === '1') {
    return { enabled: true, source: 'forced-on', reason: null, notice: null, stampMarker: false };
  }
  if (input.legacySandbox === '1') {
    return { enabled: true, source: 'legacy-force-on', reason: null, notice: null, stampMarker: false };
  }

  if ((input.platform ?? process.platform) === 'win32') {
    return {
      enabled: false,
      source: 'platform-default',
      reason: 'Windows default: Chromium sandbox startup failures leave no window',
      notice: 'The renderer sandbox is off by default on Windows because Chromium '
        + 'sandbox startup failures there exit before any window appears. Set '
        + 'LOOMA_RENDERER_SANDBOX=1 to force it on.',
      stampMarker: false,
    };
  }

  const markerReason = sandboxMarkerReason(input.markerText);
  if (markerReason) {
    const now = (input.clock ?? Date.now)();
    if (!sandboxMarkerIsFresh(input.markerText, now)) {
      // The recorded failure is old. Try the sandbox again rather than inheriting a
      // downgrade forever; if it fails the app records a new marker within seconds.
      return {
        enabled: true,
        source: 'default',
        reason: null,
        // Worth saying, because the person may see the app fail to start once.
        notice: `A previous sandbox startup failure was recorded but has expired, so the `
          + `renderer sandbox is being tried again. If Looma Desk fails to start, it will be `
          + `disabled again automatically.`,
        stampMarker: false,
      };
    }
    return {
      enabled: false,
      source: 'marker',
      reason: markerReason,
      notice: `The renderer sandbox was disabled because it could not start on this machine. `
        + `Reason: ${markerReason}. Delete the renderer-sandbox-unavailable marker or set `
        + `LOOMA_RENDERER_SANDBOX=1 to try it again.`,
      // An undated marker is honoured once and then dated by the caller. Without that
      // write the TTL above would never apply to markers left by an older build.
      stampMarker: sandboxMarkerRecordedAt(input.markerText) === null,
    };
  }

  return { enabled: true, source: 'default', reason: null, notice: null, stampMarker: false };
}

export function formatSandboxMarker(reason: string, recordedAt: string): string {
  return `${MARKER_HEADER}\n`
    + `The renderer sandbox could not start on this machine, so it has been disabled.\n`
    + `Reason: ${reason}\n`
    + `Recorded: ${recordedAt}\n\n`
    + `Delete this file to try the sandbox again (for example after a driver or\n`
    + `security-software update). Set LOOMA_RENDERER_SANDBOX=1 to force it on.\n`;
}

export interface SandboxMarkerWriteHooks {
  /**
   * Runs after the temp file is complete and before it replaces the real one.
   *
   * Exists so a test can stand at the only moment where a non-atomic implementation
   * would have already destroyed the old contents. Without it the atomicity tests
   * could only observe the happy path, which a plain `writeFileSync` also passes.
   */
  beforeRename?: () => void;
}

/**
 * Writes a marker file without ever leaving a half-written one behind.
 *
 * A plain write truncates first and fills second. A crash in between leaves a file
 * with the header but no `Recorded:` line — which the policy then treats as a legacy
 * undated marker and honours, i.e. the TTL silently does not apply. The temp file plus
 * rename is atomic within one directory, so a reader sees either the complete old file
 * or the complete new one.
 *
 * That guarantee is about visibility, not durability: without an `fsync` before the
 * rename, a power loss can still leave the directory entry pointing at contents that
 * did not reach the disk. Losing a marker is the safe direction — the next launch just
 * tries the sandbox again — so the extra sync is not worth the write on every start.
 *
 * Lives here rather than in the Electron main process so the behaviour can be tested:
 * a policy file that only ever gets written correctly by accident is not a policy.
 */
export function writeSandboxMarkerFile(
  path: string,
  reason: string,
  recordedAt: string,
  hooks: SandboxMarkerWriteHooks = {},
): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, formatSandboxMarker(reason, recordedAt), 'utf8');
    hooks.beforeRename?.();
    replaceFile(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing was created, or it is already gone */ }
    throw e;
  }
}

/** Windows error codes for "the target refuses to be replaced". */
const REPLACE_REFUSED: ReadonlySet<string> = new Set(['EPERM', 'EACCES']);

/**
 * Replaces `path` with `tmp`, clearing a read-only target first if that is the obstacle.
 *
 * On Windows `rename` refuses to replace a file with the read-only attribute set
 * (`EPERM`), and a marker copied from read-only media — a USB stick, a restored backup,
 * an image — has exactly that attribute. Measured on Windows 10, Node 26: rename over a
 * `0444` file fails with `EPERM` while the directory itself stays writable, so the
 * startup writability probe (which writes into the directory) passes and the failure
 * only appears at the marker. Clearing the attribute costs one call and turns a
 * permanent write failure into an ordinary write.
 *
 * The retry is deliberately narrow: only a permission error on an existing file is
 * retried. A directory in the target position also answers `EPERM`; `chmod` succeeds
 * there and the second rename fails again, which is the honest outcome rather than a
 * loop, and the caller cleans up the temp file in both cases.
 */
function replaceFile(tmp: string, path: string): void {
  try {
    renameSync(tmp, path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (!REPLACE_REFUSED.has(code)) throw e;
    try {
      chmodSync(path, 0o666);
    } catch {
      // Nothing to clear (the target is a directory, or already gone): report the
      // original failure, which is the one that explains the situation.
      throw e;
    }
    renameSync(tmp, path);
  }
}

export interface StartupSandboxInput {
  /** The policy resolved from environment variables alone, before the data folder is known. */
  envPolicy: SandboxPolicy;
  /** The marker file's contents, read from the final user-data directory. */
  markerText: string | null;
  /**
   * Dates a marker that was honoured without one. Returns false when the write failed.
   * Injected rather than performed here so the whole sequence can be asserted without
   * touching the disk, and so the caller keeps ownership of the file path.
   */
  stamp: (reason: string) => boolean;
  clock?: () => number;
  platform?: string;
}

export interface StartupSandboxDecision {
  /** The policy to use for the window and for any later fallback decision. */
  policy: SandboxPolicy;
  /**
   * Whether `--no-sandbox` must be appended. Exactly one place may append it, after this
   * decision — appending it earlier and then turning the policy back on leaves the switch
   * in place with the sandbox reported as enabled, so the "fix" would do nothing.
   */
  appendNoSandbox: boolean;
  /** The marker was honoured but its date could not be written, so it was not honoured. */
  stampFailed: boolean;
}

/**
 * The whole startup sandbox sequence, as one decision.
 *
 * This exists because the sequence is the part that can be wrong while every piece
 * looks right: resolve, stamp, fall back, and only then append the switch. Each step
 * was individually tested before this function existed, and the wiring that ordered
 * them lived in the Electron entry point, where no test can reach it — so a version
 * that stamped after applying, or skipped the fallback, still passed the entire suite.
 * With the order expressed here, the order itself is what the tests assert.
 */
export function resolveStartupSandbox(input: StartupSandboxInput): StartupSandboxDecision {
  // An explicit environment choice is final: it is not second-guessed by a marker, and
  // there is nothing to date.
  if (input.envPolicy.source !== 'default') {
    return { policy: input.envPolicy, appendNoSandbox: !input.envPolicy.enabled, stampFailed: false };
  }

  const resolved = resolveSandboxPolicy({
    markerText: input.markerText,
    clock: input.clock ?? Date.now,
    platform: input.platform,
  });

  // A marker from an older build has no date. Honouring it once is right; honouring it
  // without dating it is a permanent downgrade, so an undateable marker is not honoured
  // at all — the sandbox is tried again instead.
  if (resolved.stampMarker && resolved.reason && !input.stamp(resolved.reason)) {
    const retried = retrySandboxAfterFailedStamp();
    return { policy: retried, appendNoSandbox: !retried.enabled, stampFailed: true };
  }

  return { policy: resolved, appendNoSandbox: !resolved.enabled, stampFailed: false };
}

export interface SandboxRelaunchInput {
  /** `shouldRetryWithoutSandbox()` said yes: the crash is the sandbox signature. */
  eligible: boolean;
  /** Whether the marker that justifies the unsandboxed relaunch is now on disk. */
  recorded: boolean;
}

export interface SandboxRelaunchDecision {
  relaunch: boolean;
  /** Set when the relaunch was refused, naming the reason for the log. */
  refusedBecause: string | null;
}

/**
 * Decides whether to relaunch without the sandbox, given that the evidence is now written.
 *
 * The failure this prevents is a silent infinite restart loop. `recordSandboxUnavailable()`
 * used to swallow its own write failure, so a marker file that could not be replaced — the
 * read-only attribute is enough, and a marker copied from read-only media has it — produced
 * this sequence: crash, "record" that writes nothing, relaunch, no marker on the next
 * launch, sandbox enabled again, same crash, relaunch. The person sees a window that never
 * appears and a process that keeps restarting, with nothing in the log that says why.
 *
 * A relaunch is the *reward* for recording the evidence. Without the marker on disk the
 * next launch learns nothing, so there is nothing to reward: refuse and take the visible
 * diagnostic path instead.
 */
export function decideSandboxRelaunch(input: SandboxRelaunchInput): SandboxRelaunchDecision {
  if (!input.eligible) return { relaunch: false, refusedBecause: null };
  if (!input.recorded) {
    return {
      relaunch: false,
      refusedBecause: 'the sandbox failure could not be recorded, so relaunching would '
        + 'loop without ever changing the outcome',
    };
  }
  return { relaunch: true, refusedBecause: null };
}

/**
 * The policy to use when an undated marker could not be dated.
 *
 * `stampMarker` buys exactly one trusted launch: the marker is honoured now and dated
 * now. If the write fails — a read-only data folder is the realistic case — the marker
 * still has no date, so the next launch would grant the same favour again, and the one
 * after that, forever. A downgrade that cannot be time-bounded must not be granted, so
 * the safe branch is to try the sandbox: a failed attempt costs one relaunch, an
 * unbounded downgrade costs the sandbox on that machine permanently.
 *
 * This lives beside the policy rather than in the Electron entry point because the
 * choice is a security decision, and a decision only reachable inside `main.ts` is one
 * no test can check.
 */
export function retrySandboxAfterFailedStamp(): SandboxPolicy {
  return {
    enabled: true,
    source: 'default',
    reason: null,
    notice: 'A previous sandbox startup failure was recorded but could not be dated, so the '
      + 'renderer sandbox is being tried again rather than disabled indefinitely. If Looma '
      + 'Desk fails to start, that failure will be recorded again.',
    stampMarker: false,
  };
}

/** Combine independent startup warnings so one cannot hide another. */
export function mergeStartupNotices(...notices: Array<string | null | undefined>): string | null {
  const unique = [...new Set(
    notices
      .map((notice) => notice?.trim())
      .filter((notice): notice is string => Boolean(notice)),
  )];
  return unique.length > 0 ? unique.join('\n\n') : null;
}

export interface SandboxFallbackInput {
  policy: SandboxPolicy;
  reason: string;
  exitCode: number;
  elapsedMs: number;
  /** True once the renderer has painted or finished loading successfully. */
  rendered: boolean;
  /** Prevents more than one unsandboxed relaunch in this process. */
  attempted?: boolean;
  platform?: string;
}

/**
 * A generic startup failure is never evidence that the sandbox is broken. Only
 * the observed pre-paint Windows STATUS_BREAKPOINT signature is eligible, and only
 * while running the default sandbox policy. Explicit user choices are not
 * second-guessed, and an ordinary launch failure stays on the diagnostic path.
 */
export function shouldRetryWithoutSandbox(input: SandboxFallbackInput): boolean {
  if (input.attempted || input.rendered || !input.policy.enabled) return false;
  if (input.policy.source !== 'default') return false;
  if (input.elapsedMs < 0 || input.elapsedMs >= SANDBOX_STARTUP_WINDOW_MS) return false;
  if (input.reason === 'clean-exit' || input.reason === 'killed' || input.reason === 'oom') return false;

  return input.platform === 'win32'
    && input.reason === 'crashed'
    && input.exitCode === WINDOWS_STATUS_BREAKPOINT;
}
