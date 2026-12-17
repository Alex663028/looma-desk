// Single-instance lock for a data directory.
//
// Two copies of the app pointed at one data directory would both restore the same
// SQLite state and both write it back, so the last one to save wins and the other's
// changes vanish. A lock file created with O_EXCL (the `wx` flag) is the portable
// primitive: only one process can create it, and a lock left behind by a crash is
// reclaimed once its pid is no longer running.
import {
  closeSync, openSync, readFileSync, unlinkSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';

export class InstanceLockError extends Error {}

interface LockRecord {
  pid: number;
  startedAt: number;
}

export interface InstanceLock {
  path: string;
  /** Releases the lock; safe to call more than once. */
  release(): void;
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
        record: { pid: parsed.pid, startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0 },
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
 * A lock file whose pid is dead is reclaimed. Releasing only removes a file that still
 * names this process, so a lock reclaimed by someone else is never deleted by mistake.
 */
export function acquireInstanceLock(dataDir: string): InstanceLock {
  const path = join(dataDir, 'instance.lock');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const owner = readOwner(path);
      if (!owner) continue;
      if (owner.record && isAlive(owner.record.pid)) {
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
      const record: LockRecord = { pid: process.pid, startedAt: Date.now() };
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
