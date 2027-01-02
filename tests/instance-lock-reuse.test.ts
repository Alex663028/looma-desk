// PID reuse: a lock naming a pid that now belongs to an unrelated process must
// be reclaimed, not reported as "already running" forever. Also covers the
// desktop's shared file lock helper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireInstanceLock, InstanceLockError, processStartedAtMs } from '../src/host/instance-lock.ts';
import { acquireDesktopDataLock, resolveDesktopDataDir } from '../src/shell/instance-guard.ts';

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-lock-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('instance lock: a live pid whose recorded start time differs is treated as recycled', () => {
  const { dir, cleanup } = tempDir();
  try {
    const lockPath = join(dir, 'instance.lock');
    // The pid is the current process (definitely alive). A previous owner of this
    // pid number started a minute before this process did — a different process.
    const firstStart = 1_000_000;
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid, startedAt: firstStart + 5_000, processStartedAt: firstStart,
    }));
    // The live pid started at firstStart + 60s: mismatch => stale, reclaimed.
    const lock = acquireInstanceLock(dir, {
      processStartedAt: () => firstStart + 60_000,
      clock: () => firstStart + 61_000,
    });
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
    assert.notEqual(JSON.parse(readFileSync(lockPath, 'utf8')).processStartedAt, firstStart);
    lock.release();
  } finally {
    cleanup();
  }
});

test('instance lock: a live pid whose recorded start time matches still blocks', () => {
  const { dir, cleanup } = tempDir();
  try {
    const lockPath = join(dir, 'instance.lock');
    const start = 1_700_000_000_000;
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid, startedAt: start + 3_000, processStartedAt: start,
    }));
    assert.throws(
      () => acquireInstanceLock(dir, {
        processStartedAt: () => start + 500,
        clock: () => start + 10_000,
      }),
      (e: unknown) => e instanceof InstanceLockError && new RegExp(String(process.pid)).test(e.message),
    );
  } finally {
    cleanup();
  }
});

test('instance lock: a legacy record (no processStartedAt) is stale when the live pid began later', () => {
  const { dir, cleanup } = tempDir();
  try {
    const lockPath = join(dir, 'instance.lock');
    const writtenAt = 1_700_000_000_000;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: writtenAt }));
    // Current holder of the pid started a day after the lock was written.
    const reclaimed = acquireInstanceLock(dir, {
      processStartedAt: () => writtenAt + 86_400_000,
      clock: () => writtenAt + 86_400_000,
    });
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
    reclaimed.release();

    // Same legacy record, but the live pid began before the write: still the owner.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: writtenAt }));
    assert.throws(
      () => acquireInstanceLock(dir, {
        processStartedAt: () => writtenAt - 5_000,
        clock: () => writtenAt + 1_000,
      }),
      InstanceLockError,
    );
  } finally {
    cleanup();
  }
});

test('instance lock: an unqueryable start time falls back to liveness (fail closed)', () => {
  const { dir, cleanup } = tempDir();
  try {
    const lockPath = join(dir, 'instance.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: 1000, processStartedAt: 500 }));
    assert.throws(
      () => acquireInstanceLock(dir, { processStartedAt: () => null, clock: () => 99_000 }),
      InstanceLockError,
      'a live pid with no readable start time keeps its lock',
    );
  } finally {
    cleanup();
  }
});

test('instance lock: processStartedAtMs reads this process start within seconds of now', () => {
  const started = processStartedAtMs(process.pid);
  if (started === null) return; // restricted platform: the helper is best effort
  const drift = Math.abs(Date.now() - started);
  assert.ok(drift >= 0 && drift < 60_000, `unexpected start-time drift ${drift}ms`);
});

test('desktop guard: resolves the same data directory as startServices', () => {
  assert.equal(resolveDesktopDataDir('/explicit', () => '/ignored'), '/explicit');
  assert.equal(resolveDesktopDataDir(undefined, () => '/userdata/data'), '/userdata/data');
});

test('desktop guard: the shared file lock refuses a second holder and releases cleanly', () => {
  const { dir, cleanup } = tempDir();
  try {
    const first = acquireDesktopDataLock(undefined, () => dir);
    assert.throws(() => acquireDesktopDataLock(undefined, () => dir), InstanceLockError);
    first.release();
    const again = acquireDesktopDataLock(undefined, () => dir);
    again.release();
  } finally {
    cleanup();
  }
});
