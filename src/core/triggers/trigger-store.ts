// Triggers: work that starts without a person typing.
//
// Two kinds share one record. An `interval` trigger is due on a schedule; a `webhook`
// trigger is due when a caller presents its secret. Both end in the same place: one
// message posted to a group's transcript and one round run on it.
//
// Three rules live here rather than in the host, because their failure modes are
// invisible in a host and provable in a store:
//
//   1. A webhook secret is kept as a digest, never as the value. Reading the database,
//      a backup or a log therefore does not hand out a working credential — the same
//      reason a pairing proof is stored as a key rather than a password.
//   2. A missed window is not replayed. An hourly trigger that was due while the app
//      was closed fires at most once after it reopens, then moves to its next future
//      slot; running it twelve times to "catch up" would spend twelve rounds' worth
//      of tokens on questions nobody is waiting for.
//   3. A trigger that keeps failing pauses itself. Without that, an hourly trigger on
//      a revoked key spends every hour failing forever with nobody watching, which is
//      the failure mode that makes a scheduler look alive while doing nothing.
import { createHash, randomBytes } from 'node:crypto';
import type { Identifier, Trigger, TriggerKind } from '../../contracts/domain.ts';
import { constantTimeEqual, newId, now } from '../util.ts';

export class TriggerError extends Error {}

/** A minute is the floor: anything faster is a loop, not a schedule. */
export const MIN_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_PROMPT = 4000;
/** How much of a caller's own payload may be appended to the instruction. */
export const MAX_PAYLOAD = 2000;
/** Consecutive failures before a trigger pauses and waits for a person. */
export const MAX_FAILURES = 3;

const SECRET_PREFIX = 'sha256:';

/** The stored form of a webhook secret: a digest, with its algorithm named. */
export function digestSecret(secret: string): string {
  return `${SECRET_PREFIX}${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

function clean(value: unknown, max: number): string {
  // A non-string (a number prompt or group id from a hand-written request) used to
  // throw `value.trim is not a function`; treat it as absent and let the caller's
  // required-field check report it.
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export interface CreateTriggerInput {
  groupId: Identifier;
  /** what is posted to the conversation when this fires */
  prompt: string;
  kind: TriggerKind;
  /** interval triggers only */
  intervalMs?: number | null;
}

export interface CreateTriggerResult {
  trigger: Trigger;
  /**
   * The webhook secret, in the clear, exactly once.
   *
   * It is not stored anywhere, so this is the only moment it can be shown. Null for
   * an interval trigger, which has no caller to authenticate.
   */
  secret: string | null;
}

export interface TriggerRunResult {
  /** how many attempts were made; the run itself is recorded on the trigger */
  runs: number;
}

export class TriggerStore {
  triggers = new Map<Identifier, Trigger>();
  private clock: () => number;
  private idFactory: (prefix: string) => string;
  private secretFactory: () => string;

  constructor(config: {
    clock?: () => number;
    idFactory?: (prefix: string) => string;
    secretFactory?: () => string;
  } = {}) {
    this.clock = config.clock ?? now;
    this.idFactory = config.idFactory ?? ((prefix) => newId(prefix));
    this.secretFactory = config.secretFactory ?? (() => randomBytes(32).toString('base64url'));
  }

  create(input: CreateTriggerInput): CreateTriggerResult {
    const groupId = clean(input.groupId, 200);
    if (!groupId) throw new TriggerError('A trigger belongs to a conversation');
    const prompt = clean(input.prompt, MAX_PROMPT);
    if (!prompt) throw new TriggerError('A trigger needs an instruction to post');
    if (input.kind !== 'interval' && input.kind !== 'webhook') {
      throw new TriggerError(`Unknown trigger kind: ${String(input.kind)}`);
    }
    const ts = this.clock();
    const interval = input.kind === 'interval' ? this.checkInterval(input.intervalMs) : null;
    const secret = input.kind === 'webhook' ? this.secretFactory() : null;
    const trigger: Trigger = {
      id: this.idFactory('trigger'),
      groupId,
      kind: input.kind,
      prompt,
      intervalMs: interval,
      // A webhook has no schedule: it is due when a caller arrives. An interval that
      // started "now" would fire immediately, which is not what a person who asked for
      // an hourly trigger meant.
      nextRunAt: interval === null ? null : ts + interval,
      secretHash: secret === null ? null : digestSecret(secret),
      enabled: true,
      lastRunAt: null,
      failures: 0,
      lastError: null,
      runs: 0,
      createdAt: ts,
    };
    this.triggers.set(trigger.id, trigger);
    return { trigger: { ...trigger }, secret };
  }

  list(groupId?: Identifier): Trigger[] {
    const all = [...this.triggers.values()];
    const filtered = groupId === undefined ? all : all.filter((t) => t.groupId === groupId);
    // Stable order: creation time, then id for rows created inside one millisecond.
    return filtered.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  get(id: Identifier): Trigger | null {
    const found = this.triggers.get(id);
    return found ? { ...found } : null;
  }

  require(id: Identifier): Trigger {
    const found = this.triggers.get(id);
    if (!found) throw new TriggerError(`Unknown trigger: ${id}`);
    return found;
  }

  /**
   * Edits what a person owns: the instruction, the interval and whether it runs.
   *
   * Re-enabling restarts the clock rather than resuming the old slot: a trigger that
   * was paused for a day must not fire immediately for a window that has already
   * passed while it was off.
   */
  update(id: Identifier, patch: { prompt?: string; intervalMs?: number; enabled?: boolean }): Trigger {
    const current = this.require(id);
    const ts = this.clock();
    const next: Trigger = { ...current };
    if (patch.prompt !== undefined) {
      const prompt = clean(patch.prompt, MAX_PROMPT);
      if (!prompt) throw new TriggerError('A trigger needs an instruction to post');
      next.prompt = prompt;
    }
    if (patch.intervalMs !== undefined) {
      if (current.kind !== 'interval') throw new TriggerError('Only a scheduled trigger has an interval');
      next.intervalMs = this.checkInterval(patch.intervalMs);
    }
    if (patch.enabled !== undefined) {
      // A truthy string ("false", "no") was stored verbatim on the record: the
      // scheduler kept treating it as enabled while the type said boolean.
      if (typeof patch.enabled !== 'boolean') throw new TriggerError('enabled must be true or false');
      if (patch.enabled !== current.enabled) {
        next.enabled = patch.enabled;
        if (current.kind === 'interval' && next.intervalMs !== null) {
          next.nextRunAt = patch.enabled ? ts + next.intervalMs : null;
        }
        // A person turning it back on has decided the failures are dealt with, so the
        // counter starts again rather than pausing on the very next failure.
        if (patch.enabled) {
          next.failures = 0;
          next.lastError = null;
        }
      }
    }
    // Changing the period of a running trigger moves its next slot: leaving the old
    // slot in place would fire at the old cadence exactly once, which looks like the
    // edit did not take.
    if (patch.intervalMs !== undefined && next.enabled && next.intervalMs !== null) {
      next.nextRunAt = ts + next.intervalMs;
    }
    this.triggers.set(id, next);
    return { ...next };
  }

  remove(id: Identifier): boolean {
    return this.triggers.delete(id);
  }

  /** Every trigger whose schedule has come due, oldest slot first. */
  due(at: number = this.clock()): Trigger[] {
    return [...this.triggers.values()]
      .filter((t) => t.enabled && t.kind === 'interval' && t.intervalMs !== null && t.nextRunAt !== null && t.nextRunAt <= at)
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.id.localeCompare(b.id))
      .map((t) => ({ ...t }));
  }

  /**
   * Records one attempt and moves the schedule forward.
   *
   * Called whether the round succeeded or failed: a trigger that fired and failed has
   * still consumed its window, and retrying it a moment later on the same slot would
   * turn one bad provider into a tight loop.
   */
  recordRun(id: Identifier, input: { at?: number; error?: string | null }): Trigger {
    const current = this.require(id);
    const at = input.at ?? this.clock();
    const error = input.error === undefined || input.error === null ? null : clean(input.error, 400) || 'the run failed';
    const failures = error === null ? 0 : current.failures + 1;
    const paused = error !== null && failures >= MAX_FAILURES;
    const interval = current.intervalMs;
    const nextRunAt = current.kind !== 'interval' || interval === null || paused
      ? null
      : this.nextSlot(current.nextRunAt ?? at, interval, at);
    const next: Trigger = {
      ...current,
      runs: current.runs + 1,
      lastRunAt: at,
      failures,
      lastError: paused
        ? `Paused after ${failures} failures: ${error}`
        : error,
      // A failing schedule that nobody is watching must stop asking. The reason is
      // kept in `lastError` so the card can say why it stopped instead of going quiet.
      enabled: paused ? false : current.enabled,
      nextRunAt,
    };
    this.triggers.set(id, next);
    return { ...next };
  }

  /**
   * Checks a caller's secret against a webhook trigger.
   *
   * Every failure that does not prove knowledge of the secret answers identically:
   * an unknown id, a non-webhook trigger, a missing secret and a wrong secret all
   * return the same `401` reason. Distinct status codes are an enumeration oracle —
   * with predictable ids (or even without them) they tell an attacker which hooks
   * exist and which secret guesses landed. The digest is computed even for an
   * unknown id and an absent header, so the work done does not reveal which branch
   * was taken either. Only a caller who already presented the right secret learns
   * that the trigger is switched off (`403`).
   */
  verifyWebhook(id: Identifier, presented: string | null | undefined): {
    ok: boolean;
    reason: string;
    status: number;
    trigger: Trigger | null;
  } {
    const trigger = this.triggers.get(id);
    const raw = typeof presented === 'string' && presented.length > 0 ? presented : '';
    const presentedHash = digestSecret(raw);
    const denied = trigger === undefined
      || trigger.kind !== 'webhook'
      || typeof trigger.secretHash !== 'string'
      || trigger.secretHash.length === 0
      || raw.length === 0
      || !constantTimeEqual(trigger.secretHash, presentedHash);
    if (denied) {
      return { ok: false, reason: 'invalid webhook or secret', status: 401, trigger: null };
    }
    if (!trigger.enabled) {
      return { ok: false, reason: 'this trigger is switched off', status: 403, trigger: null };
    }
    return { ok: true, reason: 'accepted', status: 200, trigger: { ...trigger } };
  }

  export(): Trigger[] {
    return this.list();
  }

  /**
   * Rehydrates the table under today's rules.
   *
   * A row that an older build could write, but today's validation refuses, is dropped
   * rather than trusted: a webhook with no digest would otherwise accept an unauthenticated
   * caller, and an interval of ten seconds would start a loop the moment the app opens.
   */
  restore(rows: Trigger[], at: number = this.clock()): number {
    this.triggers.clear();
    let restored = 0;
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || typeof row.groupId !== 'string') continue;
      if (!row.groupId.trim() || typeof row.prompt !== 'string' || !row.prompt.trim()) continue;
      if (row.kind !== 'interval' && row.kind !== 'webhook') continue;
      if (this.triggers.has(row.id)) continue;
      const prompt = clean(row.prompt, MAX_PROMPT);
      let interval: number | null = null;
      let secretHash: string | null = null;
      if (row.kind === 'interval') {
        const stored = Number(row.intervalMs);
        if (!Number.isFinite(stored) || stored < MIN_INTERVAL_MS || stored > MAX_INTERVAL_MS) continue;
        interval = stored;
      } else {
        if (typeof row.secretHash !== 'string' || !row.secretHash.startsWith(SECRET_PREFIX)) continue;
        secretHash = row.secretHash;
      }
      const enabled = row.enabled !== false;
      // A slot that passed while the app was closed is not replayed: it moves to the
      // next future window, which is what `nextSlot` returns for a past base.
      const storedNext = Number(row.nextRunAt);
      const nextRunAt = row.kind === 'interval' && interval !== null
        ? (Number.isFinite(storedNext) && storedNext > at
          // A future slot is still valid: a restart must not add another full period
          // (the old unconditional nextSlot made daily triggers starve when the app
          // was restarted every day).
          ? storedNext
          : this.nextSlot(Number.isFinite(storedNext) && storedNext > 0 ? storedNext : at, interval, at))
        : null;
      this.triggers.set(row.id, {
        id: row.id,
        groupId: row.groupId.trim(),
        kind: row.kind,
        prompt,
        intervalMs: interval,
        nextRunAt: enabled ? nextRunAt : null,
        secretHash,
        enabled,
        // A trigger that never ran stores null here; Number(null) is 0, so a plain
        // finite check would turn "never" into "at the epoch".
        lastRunAt: typeof row.lastRunAt === 'number' && Number.isFinite(row.lastRunAt) ? row.lastRunAt : null,
        failures: typeof row.failures === 'number' && Number.isFinite(row.failures) ? Math.max(0, row.failures) : 0,
        lastError: typeof row.lastError === 'string' && row.lastError ? row.lastError : null,
        runs: typeof row.runs === 'number' && Number.isFinite(row.runs) ? Math.max(0, row.runs) : 0,
        createdAt: typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : at,
      });
      restored += 1;
    }
    return restored;
  }

  /** Smallest `base + k * interval` that is strictly after `at`, k >= 1. */
  private nextSlot(base: number, interval: number, at: number): number {
    const behind = at - base;
    const steps = behind < 0 ? 1 : Math.floor(behind / interval) + 1;
    return base + steps * interval;
  }

  private checkInterval(value: number | null | undefined): number {
    if (typeof value !== 'number') {
      throw new TriggerError('An interval must be a whole number of milliseconds');
    }
    const interval = value;
    if (!Number.isFinite(interval) || !Number.isInteger(interval)) {
      throw new TriggerError('An interval must be a whole number of milliseconds');
    }
    if (interval < MIN_INTERVAL_MS) throw new TriggerError('The shortest interval is one minute');
    if (interval > MAX_INTERVAL_MS) throw new TriggerError('The longest interval is 24 hours');
    return interval;
  }
}
