// Rate windows: the time a provider said it will not answer for.
//
// A 429 is not a generic failure to retry at a fixed interval. It is an instruction
// with a time in it. `Retry-After: 29` means the next attempt inside that window is
// very likely refused again, and repeated refusals are how a soft limit turns into a
// temporary ban. Three consequences follow, and all three were missing:
//
//   1. The headers are read. Nothing parsed `Retry-After` (or any `*-reset` header), so
//      the fixed `250ms x 2^n` backoff re-asked a provider that had just said "29
//      seconds" and treated the third refusal as the end of the conversation.
//   2. The window outlives the failure. It is written to `provider_rate_limits`, so a
//      restart does not walk straight back into a provider that is still cooling. That
//      table existed since v4 with this exact comment and no writer.
//   3. Cooling is visible. Choosing another target is right; doing it silently is how
//      "I bound a model and nothing answers" happens.
//
// Two rules keep this from becoming its own outage:
//
//   - A window is never shorter than what was already recorded for the same key. Two
//     responses in flight can arrive out of order, and honouring the older, shorter one
//     would retry before the provider's own latest word.
//   - A window is clamped, not trusted. A header of `Retry-After: 999999999` (a
//     misconfigured gateway, a wrong clock) would otherwise disable a target for
//     thirty years, which no operator asked for and nobody would notice.
import type { Identifier, RateWindow, RateWindowSource, Timestamp } from '../../contracts/domain.ts';
import { now } from '../util.ts';

/** The longest a window may claim. Longer is treated as a bug in the header. */
export const MAX_WINDOW_MS = 60 * 60 * 1000;

/** The sources this build understands. A row naming anything else is not restored. */
export const RATE_WINDOW_SOURCES: readonly RateWindowSource[] = [
  'retry-after-ms',
  'retry-after',
  'ratelimit-reset',
  'ratelimit-reset-header',
  'backoff',
];

export function isRateWindowSource(value: unknown): value is RateWindowSource {
  return typeof value === 'string' && (RATE_WINDOW_SOURCES as readonly string[]).includes(value);
}

/** The key a window is stored under; also the row id in `provider_rate_limits`. */
export function rateWindowKey(providerId: Identifier, model: string): string {
  return `${providerId}::${model}`;
}

export interface RecordWindowInput {
  providerId: Identifier;
  /** '' applies to every model on this provider */
  model?: string;
  until: Timestamp;
  source: RateWindowSource;
  /** the HTTP status that opened it */
  status?: number;
  observedAt?: Timestamp;
}

export class RateWindowError extends Error {}

export class RateWindowStore {
  windows = new Map<string, RateWindow>();
  private clock: () => number;

  constructor(config: { clock?: () => number } = {}) {
    this.clock = config.clock ?? now;
  }

  /**
   * Records one observation, keeping the later end.
   *
   * `until` in the past is not a window and is dropped rather than stored: a provider
   * that answers `Retry-After: 0` is telling us to go ahead now.
   */
  record(input: RecordWindowInput): RateWindow | null {
    const providerId = (input.providerId ?? '').trim();
    if (!providerId) throw new RateWindowError('A rate window belongs to a provider');
    if (!isRateWindowSource(input.source)) {
      throw new RateWindowError(`Unknown rate-window source: ${String(input.source)}`);
    }
    const model = (input.model ?? '').trim();
    // `Number(null)` is 0, so a null timestamp would otherwise look like an observation
    // at the epoch and clamp the window against 1970 instead of now.
    const observedAt = typeof input.observedAt === 'number' && Number.isFinite(input.observedAt)
      ? input.observedAt
      : this.clock();
    const stated = Number(input.until);
    if (!Number.isFinite(stated) || stated <= observedAt) return null;
    const until = Math.min(Math.trunc(stated), observedAt + MAX_WINDOW_MS);
    const key = rateWindowKey(providerId, model);
    const previous = this.windows.get(key);
    if (previous && previous.until >= until) return { ...previous };
    const window: RateWindow = {
      providerId,
      model,
      until,
      source: input.source,
      // A window with no status comes from a caller that saw a 429 through another
      // path; 0 keeps "no status" distinguishable from a real one.
      status: typeof input.status === 'number' && Number.isFinite(input.status) ? input.status : 0,
      observedAt,
    };
    this.windows.set(key, window);
    return { ...window };
  }

  /**
   * The window that still applies to `model`, or null when it may be tried.
   *
   * A provider-wide window (`model: ''`) covers every model on that provider, and the
   * answer is whichever of the two ends later.
   */
  coolingAt(providerId: Identifier, model: string, at: Timestamp = this.clock()): RateWindow | null {
    const scoped = this.windows.get(rateWindowKey(providerId, model));
    const wide = this.windows.get(rateWindowKey(providerId, ''));
    const candidates = [scoped, wide].filter((w): w is RateWindow => !!w && w.until > at);
    if (candidates.length === 0) return null;
    return { ...candidates.reduce((a, b) => (a.until >= b.until ? a : b)) };
  }

  /** True when the target may not be tried right now. */
  isCooling(providerId: Identifier, model: string, at: Timestamp = this.clock()): boolean {
    return this.coolingAt(providerId, model, at) !== null;
  }

  /** Every window still in the future, soonest first. */
  list(at: Timestamp = this.clock()): RateWindow[] {
    return [...this.windows.values()]
      .filter((w) => w.until > at)
      .sort((a, b) => a.until - b.until || a.providerId.localeCompare(b.providerId) || a.model.localeCompare(b.model))
      .map((w) => ({ ...w }));
  }

  /** Drops windows that have expired. Returns how many went. */
  prune(at: Timestamp = this.clock()): number {
    let removed = 0;
    for (const [key, window] of this.windows) {
      if (window.until > at) continue;
      this.windows.delete(key);
      removed += 1;
    }
    return removed;
  }

  clear(): void {
    this.windows.clear();
  }

  export(): RateWindow[] {
    return [...this.windows.values()].map((w) => ({ ...w }));
  }

  /**
   * Rehydrates the table under today's rules.
   *
   * A row this build cannot make sense of is dropped rather than trusted: a window with
   * a non-numeric end or an unknown source would compare as `NaN` in the failover path
   * and quietly stop matching, and a window years in the future would disable a target
   * that works. Expired rows are dropped too — they are not a fact about the future.
   */
  restore(rows: RateWindow[], at: Timestamp = this.clock()): number {
    this.windows.clear();
    let restored = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (typeof row.providerId !== 'string' || !row.providerId.trim()) continue;
      if (typeof row.model !== 'string') continue;
      if (!Number.isFinite(Number(row.until))) continue;
      if (!isRateWindowSource(row.source)) continue;
      const model = row.model.trim();
      const key = rateWindowKey(row.providerId.trim(), model);
      if (this.windows.has(key)) continue;
      const until = Math.trunc(Number(row.until));
      if (until <= at) continue;
      const observedAt = typeof row.observedAt === 'number' && Number.isFinite(row.observedAt)
        ? Math.trunc(row.observedAt)
        : at;
      this.windows.set(key, {
        providerId: row.providerId.trim(),
        model,
        until: Math.min(until, at + MAX_WINDOW_MS),
        source: row.source,
        status: typeof row.status === 'number' && Number.isFinite(row.status) ? Math.trunc(row.status) : 0,
        observedAt,
      });
      restored += 1;
    }
    return restored;
  }
}
