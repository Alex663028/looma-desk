// One operation per package at a time.
//
// Two global installs running at once write into the same directory: npm's staging
// directory collides, one of them fails with a confusing error, and the install tree
// can be left half-written. A per-key lock makes the second caller wait instead.
import { t } from '../i18n.ts';

export interface LockOptions {
  /** how long a queued caller waits before giving up */
  timeoutMs?: number;
  /** current time, injected for tests */
  clock?: () => number;
}

export class LockTimeoutError extends Error {
  constructor(key: string, waitedMs: number) {
    super(t('lock.busy', { key, seconds: Math.round(waitedMs / 1000) }));
    this.name = 'LockTimeoutError';
  }
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class PackageLock {
  /** package id -> the work currently holding it */
  held = new Map<string, string>();
  /** package id -> callers waiting for it */
  waiting = new Map<string, Waiter[]>();
  timeoutMs: number;
  clock: () => number;
  /** number of operations that ever had to wait, for a support report */
  contended = 0;

  constructor(options: LockOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 5 * 60_000;
    this.clock = options.clock ?? (() => Date.now());
  }

  isLocked(key: string): boolean {
    return this.held.has(key);
  }

  /** Who is holding the lock, for an error message that names the operation. */
  holder(key: string): string | null {
    return this.held.get(key) ?? null;
  }

  private acquire(key: string, operation: string): Promise<void> {
    if (!this.held.has(key)) {
      this.held.set(key, operation);
      return Promise.resolve();
    }
    this.contended += 1;
    return new Promise<void>((resolve, reject) => {
      const started = this.clock();
      const timer = setTimeout(() => {
        const queue = this.waiting.get(key) ?? [];
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        if (queue.length === 0) this.waiting.delete(key);
        reject(new LockTimeoutError(key, this.clock() - started));
      }, this.timeoutMs);
      // Keep the timer referenced: while a caller is queued on the lock, this timer
      // is the only thing that can settle its promise. An unref'd timer lets the
      // event loop drain first, so the process can exit with the caller still
      // waiting instead of reporting LockTimeoutError (observed as cancelled tests
      // under Node 22). The holder's own work keeps the process alive while the
      // lock is legitimately held; the timer is cleared as soon as the lock is
      // handed over or the caller times out.

      const waiter: Waiter = { resolve, reject, timer };
      const queue = this.waiting.get(key) ?? [];
      queue.push(waiter);
      this.waiting.set(key, queue);
    });
  }

  private release(key: string): void {
    const queue = this.waiting.get(key) ?? [];
    const next = queue.shift();
    if (next) {
      if (next.timer) clearTimeout(next.timer);
      if (queue.length === 0) this.waiting.delete(key);
      // Hand the lock straight to the next caller; the map never goes empty.
      next.resolve();
      return;
    }
    this.held.delete(key);
  }

  /**
   * Runs `work` while holding `key`.
   *
   * The lock is always released, including when the work throws — a lock leaked by a
   * failed install would make the package permanently uninstallable.
   */
  async run<T>(key: string, operation: string, work: () => Promise<T>): Promise<T> {
    await this.acquire(key, operation);
    try {
      return await work();
    } finally {
      this.release(key);
    }
  }
}
