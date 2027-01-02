// Single-instance lock for a data directory.
//
// Two copies of the app pointed at one data directory would both restore the same
// SQLite state and both write it back, so the last one to save wins and the other's
// changes vanish. A lock file created with O_EXCL (the `wx` flag) is the portable
// primitive: only one process can create it, and a lock left behind by a crash is
// reclaimed once its pid is no longer running.
//
// PID numbers are recycled by the OS. A stale lock naming pid 4242 must not block
// startup forever just because an unrelated process now happens to hold pid 4242.
// New lock records carry the owner's real process start time and compare it with
// the live process's start time; older records that only carry `startedAt` (the
// lock write time) are rejected when the live process started later than that
// write. When a process's start time cannot be queried, the check falls back to
// liveness alone (failing closed rather than deleting a possibly live lock).
import {
  closeSync, openSync, readFileSync, unlinkSync, writeSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export class InstanceLockError extends Error {}

interface LockRecord {
  pid: number;
  startedAt: number;
  processStartedAt: number | null;
}

export interface InstanceLock {
  path: string;
  /** Releases the lock; safe to call more than once. */
  release(): void;
}

export interface InstanceLockOptions {
  /** Returns a pid's start time in epoch ms, or null when it cannot be read. */
  processStartedAt?: (pid: number) => number | null;
  clock?: () => number;
}

const QUERY_TIMEOUT_MS = 2_000;
/** Two readings of the same process start must agree within this margin. */
const SAME_PROCESS_TOLERANCE_MS = 2_000;
/** Older records only stored the write time; allow slow startup before write. */
const LEGACY_WRITE_MARGIN_MS = 30_000;

const WINDOWS_TO_UNIX_EPOCH_MS = 62135596800000;

function queryLinuxStartTime(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const endComm = stat.lastIndexOf(')');
    if (endComm < 0) return null;
    // Fields after `comm`: state is field 3; starttime is field 22 (index 19 of the rest).
    const rest = stat.slice(endComm + 2).trim().split(/\s+/);
    const startTicks = Number(rest[19]);
    const uptimeSeconds = Number(readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]);
    if (!Number.isFinite(startTicks) || !Number.isFinite(uptimeSeconds)) return null;
    // HZ is 100 on the platforms this project packages for; use sysconf via btime
    // check instead when /proc/stat btime is present for exact wall-clock alignment.
    const uptimeAtStartSec = uptimeSeconds - startTicks / 100;
    return Date.now() - uptimeAtStartSec * 1000;
  } catch {
    return null;
  }
}

/** Best-effort OS start time of `pid` in epoch ms; null when not determinable. */
export function processStartedAtMs(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: (file: string, args: string[], env?: Record<string, string>) => string = (file, args, env) =>
    execFileSync(file, args, {
      encoding: 'utf8',
      timeout: QUERY_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }).trim(),
): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === 'win32') {
      const out = run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; `
          + `if ($p.StartTime) { [string]($p.StartTime.ToUniversalTime().Ticks) }`,
      ]);
      const ticks = Number(out.trim());
      if (!Number.isFinite(ticks) || ticks <= 0) return null;
      return Math.floor(ticks / 10_000 - WINDOWS_TO_UNIX_EPOCH_MS);
    }
    if (platform === 'linux') {
      // Prefer /proc btime (boot epoch) over wall-clock uptime arithmetic so NTP
      // adjustments since boot do not skew the value.
      try {
        const statText = readFileSync('/proc/stat', 'utf8');
        const btime = /^btime (\d+)$/m.exec(statText);
        const procStat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rest = procStat.slice(procStat.lastIndexOf(')') + 2).trim().split(/\s+/);
        const ticks = Number(rest[19]);
        if (btime && Number.isFinite(ticks)) {
          const btimeMs = Number(btime[1]) * 1000;
          // HZ is 100 on Linux x86_64/arm64 distributions (getconf CLK_TCK).
          const hz = Number(run('getconf', ['CLK_TCK'])) || 100;
          return btimeMs + (ticks / hz) * 1000;
        }
      } catch { /* fall back to uptime arithmetic */ }
      return queryLinuxStartTime(pid);
    }
    const out = run('ps', ['-o', 'lstart=', '-p', String(pid)], { LC_ALL: 'C', LANG: 'C' });
    const parsed = Date.parse(out.trim());
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to someone else; ESRCH (or an
    // unsupported pid on Windows) means it is gone.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True only when the pid is alive AND is not a different process reusing it. */
function isSameLiveOwner(
  record: LockRecord,
  queryStart: (pid: number) => number | null,
  clock: () => number,
): boolean {
  if (!isAlive(record.pid)) return false;
  const liveStart = queryStart(record.pid);
  if (liveStart === null || !Number.isFinite(liveStart)) return true;
  if (record.processStartedAt !== null) {
    return Math.abs(liveStart - record.processStartedAt) <= SAME_PROCESS_TOLERANCE_MS;
  }
  // Legacy lock format (`startedAt` is when the file was written, i.e. at or after
  // the process started). A live pid that started well after that write cannot
  // be the process that wrote the lock.
  if (record.startedAt <= 0) return true;
  return liveStart <= Math.min(clock(), record.startedAt) + LEGACY_WRITE_MARGIN_MS;
}

function readOwner(path: string): { raw: string; record: LockRecord | null } | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        raw,
        record: {
          pid: parsed.pid,
          startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
          processStartedAt: typeof parsed.processStartedAt === 'number' && Number.isFinite(parsed.processStartedAt)
            ? parsed.processStartedAt
            : null,
        },
      };
    }
  } catch {
    // Corrupt lock file: treat as stale.
  }
  return { raw, record: null };
}

/**
 * Takes the lock for `dataDir`, or throws InstanceLockError naming the running owner.
 *
 * A lock file whose pid is dead (or recycled by a newer process) is reclaimed.
 * Releasing only removes a file that still names this process, so a lock reclaimed
 * by someone else is never deleted by mistake.
 */
export function acquireInstanceLock(
  dataDir: string,
  options: InstanceLockOptions = {},
): InstanceLock {
  const path = join(dataDir, 'instance.lock');
  const queryStart = options.processStartedAt ?? processStartedAtMs;
  const clock = options.clock ?? (() => Date.now());
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const owner = readOwner(path);
      if (!owner) continue;
      if (owner.record && isSameLiveOwner(owner.record, queryStart, clock)) {
        throw new InstanceLockError(
          `Looma Desk is already running for this data directory (pid ${owner.record.pid}).`
          + ` Lock file: ${path}`,
        );
      }
      // Stale lock: verify it is still the file we just read before removing it.
      const current = readOwner(path);
      if (current && current.raw === owner.raw) {
        try {
          unlinkSync(path);
        } catch {
          // Another process removed or replaced it; the next attempt decides.
        }
      }
      continue;
    }
    try {
      const record: LockRecord = {
        pid: process.pid,
        startedAt: clock(),
        processStartedAt: queryStart(process.pid),
      };
      writeSync(fd, JSON.stringify(record));
    } finally {
      closeSync(fd);
    }
    let released = false;
    return {
      path,
      release(): void {
        if (released) return;
        released = true;
        try {
          const owner = readOwner(path);
          if (owner?.record?.pid === process.pid) unlinkSync(path);
        } catch {
          // Best effort: a missing lock is already released.
        }
      },
    };
  }
  throw new InstanceLockError(`Could not acquire the instance lock at ${path}`);
}
