// Trigger scheduling: firing one trigger, walking the due list, and owning the
// interval that drives it. Split from AppHost because the scheduler has its own
// lifecycle (start/stop/close) and its own failure rules: a busy group is normal,
// every other failure is recorded on the trigger itself.
import type { Identifier, Message, Trigger } from '../contracts/domain.ts';
import { GroupEngine, RoundBusyError } from '../core/conversation/group-engine.ts';
import { MAX_PAYLOAD, TriggerStore } from '../core/triggers/trigger-store.ts';

export interface TriggerSchedulerConfig {
  triggers: TriggerStore;
  engine: GroupEngine;
  clock: () => number;
  /** Commits trigger state after a firing; see AppHost.save(). */
  persist: () => void;
  /** Records a host-level error, e.g. a tick that failed unexpectedly. */
  recordError: (message: string) => void;
}

export interface TriggerFireResult {
  trigger: Trigger;
  /** `completed`, the engine's own stop reason, `busy`, or `failed` */
  reason: string;
  detail: string | null;
  messages: Message[];
}

export class TriggerScheduler {
  private readonly config: TriggerSchedulerConfig;
  /**
   * The scheduler's timer, when one is running.
   *
   * Owned here rather than in the entry point so `close()` can always stop it: a tick
   * firing after the database closed writes into nothing and fails where nobody looks.
   */
  private timer: ReturnType<typeof setInterval> | null = null;
  /** true while a tick is walking the due list, so a slow round cannot overlap it */
  private ticking = false;

  constructor(config: TriggerSchedulerConfig) {
    this.config = config;
  }

  /**
   * Runs one trigger: posts its instruction and runs a round on the group.
   *
   * A round already in flight is reported as `busy` rather than thrown: a schedule
   * colliding with a person typing is the normal case, not an error, and the trigger
   * keeps its slot so it fires as soon as the group is free. Everything else that goes
   * wrong is recorded on the trigger — after enough consecutive failures the store
   * pauses it, which is the only way a schedule that can never work stops asking.
   *
   * Never throws for a failed round: the caller gets the reason, and the state change
   * is already committed. It throws only when the id names nothing.
   */
  async fire(
    triggerId: Identifier,
    payload: string | null = null,
    deliveryId: string | null = null,
  ): Promise<TriggerFireResult> {
    const { triggers, engine, clock } = this.config;
    const trigger = triggers.require(triggerId);
    const at = clock();
    const text = (payload ?? '').trim();
    const delivery = typeof deliveryId === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(deliveryId.trim())
      ? deliveryId.trim()
      : null;
    const body = text
      // A caller's own text is data, not an instruction, so it is marked as such: a
      // webhook that forwards someone else's message must not be able to rewrite the
      // trigger's standing instruction by prefixing it.
      ? `${trigger.prompt}\n\n[external payload]\n${text.slice(0, MAX_PAYLOAD)}`
      : trigger.prompt;
    if (!engine.groups.has(trigger.groupId)) {
      const after = triggers.recordRun(triggerId, {
        at,
        error: 'the conversation this trigger posts to no longer exists',
      });
      this.persistState();
      return { trigger: after, reason: 'failed', detail: after.lastError, messages: [] };
    }
    try {
      const result = await engine.runRound(
        trigger.groupId,
        // A provider delivery id makes retries idempotent. Without one, the attempt
        // number and timestamp keep two ordinary firings distinct.
        {
          eventId: delivery
            ? `trigger::${trigger.id}::delivery::${delivery}`
            : `trigger::${trigger.id}::${trigger.runs + 1}::${at}`,
          author: { kind: 'human' },
          body,
        },
        {},
      );
      if (result.replayed) {
        // The original firing owns run counting and the answer. A retry with the
        // same delivery id gets the committed reply without billing another round.
        return {
          trigger: triggers.require(triggerId),
          reason: result.stopReason === 'completed' && result.messages.some((m) => m.author.kind === 'agent')
            ? 'completed'
            : 'failed',
          detail: result.stopReason === 'completed' ? null : 'this delivery was already processed without an answer',
          messages: result.messages,
        };
      }
      const answered = result.messages.some((m) => m.author.kind === 'agent');
      const failure = result.stopReason !== 'completed'
        ? result.stopDetail ?? `the round ended: ${result.stopReason}`
        : answered ? null : 'no agent answered';
      const after = triggers.recordRun(triggerId, { at, error: failure });
      this.persistState();
      return {
        trigger: after,
        reason: failure === null ? 'completed' : result.stopReason,
        detail: result.stopDetail ?? null,
        messages: result.messages,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof RoundBusyError) {
        // No state change at all: the slot stays due, and the next tick retries it.
        return { trigger: triggers.require(triggerId), reason: 'busy', detail: null, messages: [] };
      }
      const after = triggers.recordRun(triggerId, { at, error: message });
      this.persistState();
      return { trigger: after, reason: 'failed', detail: message, messages: [] };
    }
  }

  /**
   * Fires every trigger whose slot has come due.
   *
   * Sequential on purpose: two triggers on the same group would otherwise race for the
   * round lock, and the second would be reported as `busy` for no reason a person could
   * see. A trigger that is busy is left due and retried on the next tick.
   */
  async tick(at: number = this.config.clock()): Promise<{ triggerId: Identifier; reason: string }[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const out: { triggerId: Identifier; reason: string }[] = [];
    try {
      for (const trigger of this.config.triggers.due(at)) {
        const result = await this.fire(trigger.id);
        out.push({ triggerId: trigger.id, reason: result.reason });
      }
    } finally {
      this.ticking = false;
    }
    return out;
  }

  /**
   * Starts the schedule. Call after `restore()`, from whichever entry point is running
   * the host.
   *
   * The timer is unref'd so a headless run that forgot to close the host still exits:
   * a background tick is a convenience, never a reason to keep the process alive.
   */
  start(everyMs = 15_000): void {
    if (this.timer) return;
    const timer = setInterval(() => {
      this.tick().catch((e: unknown) => {
        this.config.recordError(`trigger tick failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }, Math.max(1_000, everyMs));
    timer.unref?.();
    this.timer = timer;
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Commits a trigger's new state.
   *
   * A firing does not go through `dispatch()`, so nothing else would save it: without
   * this, a trigger that just paused itself would come back unpaused after a restart
   * and fail three more times.
   */
  private persistState(): void {
    try {
      this.config.persist();
    } catch (e) {
      this.config.recordError(`persist after trigger failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
