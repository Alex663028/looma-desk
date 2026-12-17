// Reusable renderer polling loops.
//
// A round keeps two loops alive: who is mid-turn (activity) and the answer text
// streaming in. Both are best-effort reads and both used to be raw setInterval calls
// inside the conversation slice. Owning the timing here gives every poller the same
// guarantees:
//   - no overlapping polls: a slow loopback read coalesces the next tick into one
//     queued rerun instead of piling up concurrent requests;
//   - a stop is final: an in-flight result cannot call set() after runRound settled
//     because the task receives an `isCurrent()` guard;
//   - an injected scheduler, so tests exercise the loop without real timers.

/** How often the UI asks the host who is mid-turn while a round runs. */
export const ACTIVITY_POLL_MS = 750;

/** How often the UI asks for the answer text being streamed. */
export const STREAM_POLL_MS = 250;

export interface PollScheduler {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const defaultPollScheduler: PollScheduler = {
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * A poll task. `isCurrent()` is false once its poller has been stopped; check it
 * before applying a result that may have arrived while the round was settling.
 */
export type PollTask = (isCurrent: () => boolean) => void | Promise<void>;

export interface PollerOptions {
  intervalMs: number;
  immediate?: boolean;
  scheduler?: PollScheduler;
  onError?: (error: unknown) => void;
}

export class Poller {
  private readonly intervalMs: number;
  private readonly immediate: boolean;
  private readonly scheduler: PollScheduler;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly task: PollTask;
  private handle: unknown = null;
  private running = false;
  private queued = false;
  private started = false;
  private generation = 0;

  constructor(task: PollTask, options: PollerOptions) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
      throw new RangeError('poll interval must be a positive finite number');
    }
    this.task = task;
    this.intervalMs = options.intervalMs;
    this.immediate = options.immediate ?? false;
    this.scheduler = options.scheduler ?? defaultPollScheduler;
    this.onError = options.onError;
  }

  /** True while the loop accepts results. */
  get active(): boolean {
    return this.started;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.generation += 1;
    const generation = this.generation;
    this.handle = this.scheduler.setInterval(() => this.run(generation), this.intervalMs);
    if (this.immediate) this.run(generation);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.generation += 1;
    this.queued = false;
    if (this.handle !== null) {
      this.scheduler.clearInterval(this.handle);
      this.handle = null;
    }
  }

  private run(generation: number): void {
    if (generation !== this.generation || !this.started) return;
    if (this.running) {
      // Coalesce any number of ticks during a slow read into one trailing poll.
      this.queued = true;
      return;
    }
    this.running = true;
    void (async () => {
      try {
        await this.task(() => generation === this.generation && this.started);
      } catch (error) {
        if (this.onError) {
          try {
            this.onError(error);
          } catch {
            // A diagnostic callback must never break the loop.
          }
        }
      } finally {
        this.running = false;
        if (this.queued) {
          this.queued = false;
          if (generation === this.generation && this.started) this.run(generation);
        }
      }
    })();
  }
}

/** Polls who is mid-turn; the first read happens immediately so the badge is live. */
export class ActivityPoller extends Poller {
  constructor(task: PollTask, options: Omit<PollerOptions, 'intervalMs' | 'immediate'> = {}) {
    super(task, { ...options, intervalMs: ACTIVITY_POLL_MS, immediate: true });
  }
}

/** Polls the streaming answer text for a group. */
export class StreamPoller extends Poller {
  constructor(task: PollTask, options: Omit<PollerOptions, 'intervalMs' | 'immediate'> = {}) {
    super(task, { ...options, intervalMs: STREAM_POLL_MS, immediate: false });
  }
}
