// One group round: turn loop, budget preflight, adapter invocation, reply
// commit and stop-reason handling. GroupEngine owns the lifecycle around it.
import type {
  Group,
  Identifier,
  Message,
  RoundResult,
  StopReason,
  SubmitInput,
  UsageEntry,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import type { AgentAdapter, AgentInvocation, AgentReply, CancelToken } from '../adapters/agent-adapter.ts';
import { estimateAgentInputTokens } from '../adapters/agent-request.ts';
import { createCancelToken } from '../cancel-token.ts';
import { BudgetLedger, BudgetExceededError } from '../ledger/budget-ledger.ts';
import { selectNextSpeaker } from './turn-policy.ts';
import { addUsage, emptyUsage } from '../util.ts';
import { SessionRefStore } from './session-refs.ts';
import {
  GroupEngineError,
  MAX_ROUND_TURNS,
  describeAdapterError,
  firstLineOf,
  type RoundOptions,
} from './group-contract.ts';
import { RoundReporter } from './round-reporter.ts';

/** The engine surface one round needs; pass-throughs keep private members private. */
export interface RoundEngineContext {
  adapter: AgentAdapter;
  ledger: BudgetLedger;
  sink: EventSink;
  clock: () => number;
  skillsFor: (agentId: Identifier, groupId?: Identifier) => string[];
  memoriesFor: (agentId: Identifier, groupId: Identifier, queryText: string) => string[];
  priceFor: (agentId: Identifier) => { input: number; output: number } | null;
  personaFor: (agentId: Identifier) => string;
  nameFor?: (agentId: Identifier) => string;
  worktreeFor?: (agentId: Identifier) => string | null;
  outputTokensFor?: (agentId: Identifier) => number | null | undefined;
  attemptsFor?: (agentId: Identifier) => number;
  sessionRefs: SessionRefStore | null;
  estimatedOutputTokens: number;
  cancelled: Set<Identifier>;
  active: Map<Identifier, { agentId: Identifier; token?: CancelToken }>;
  reporter: RoundReporter;
  require(groupId: Identifier): Group;
  submit(groupId: Identifier, input: SubmitInput): Message;
  buildContext(
    groupId: Identifier,
    agentId: Identifier,
    afterMessageId?: Identifier | null,
  ): { text: string; includedIds: Set<Identifier> };
  clearStop(groupId: Identifier): void;
  mentionsIn(body: string, group: Group): Identifier[];
  adapterIdFor(agentId: Identifier): string;
  adapterSupports(agentId: Identifier, capability: string): boolean;
  progress(): void;
}

/** Rebuilds the committed result of a round whose event id was already stored. */
export function replayRound(
  deps: { timelines: Map<Identifier, Message[]>; sink: EventSink; clock: () => number },
  groupId: Identifier,
  replayed: Message,
): RoundResult {
  // Return the committed round, not just the human prompt. A retry is asking
  // for the outcome of that event; the old one-message "completed" result made
  // a successful webhook retry look like an agent-less failure and undercounted
  // turns/usage. The reply messages carry the deterministic `${eventId}::turn::N`
  // key and were persisted with the original human message.
  const replyPrefix = `${replayed.eventId}::turn::`;
  const replies = (deps.timelines.get(groupId) ?? []).filter(
    (message) => message.author.kind === 'agent'
      && message.eventId.startsWith(replyPrefix)
      && /^\d+$/.test(message.eventId.slice(replyPrefix.length)),
  );
  let usage = emptyUsage();
  for (const reply of replies) if (reply.usage) usage = addUsage(usage, reply.usage);
  deps.sink.emit({ type: 'group.round-ended', at: deps.clock(), groupId, reason: 'completed' });
  return {
    groupId,
    messages: [replayed, ...replies],
    turns: replies.length,
    stopReason: 'completed',
    usage,
    replayed: true,
  };
}

export async function runRoundUnlocked(
  ctx: RoundEngineContext,
  groupId: Identifier,
  humanInput: SubmitInput,
  options: RoundOptions,
): Promise<RoundResult> {
  const group = ctx.require(groupId);
  const speakers = options.speakers ?? null;
  if (speakers) {
    const members = new Set(group.members.map((m) => m.agentId));
    for (const speaker of speakers) {
      if (!members.has(speaker)) throw new GroupEngineError(`Not a member of this group: ${speaker}`);
    }
  }
  const startedAt = ctx.clock();
  const roundMessages: Message[] = [];
  let totalUsage: UsageEntry = emptyUsage();
  let turns = 0;
  let lastSpeakerId: Identifier | null = null;
  let relayDepth = 0;
  let reason: StopReason = 'completed';
  /** why this round's adapter failed, scoped to this round rather than the engine */
  let stopDetail: string | null = null;
  /** the most recent committed agent reply, for the notification preview */
  let lastReply: string | null = null;
  /** committed turns that a configured fallback model answered instead */
  let failovers = 0;
  /** the model behind the latest committed reply, after any failover */
  let servedBy: { providerId: Identifier; model: string } | null = null;

  const explicitMentions = humanInput.mentions ?? [];
  // The CLI/API may name mentions explicitly; the desktop composer just types
  // `@Name`, so derive the same set from the body when none were supplied.
  const mentions = explicitMentions.length > 0 ? explicitMentions : ctx.mentionsIn(humanInput.body, group);
  const humanMessage = ctx.submit(groupId, { ...humanInput, mentions });
  roundMessages.push(humanMessage);
  ctx.clearStop(groupId);
  // The question is committed state from this moment; losing it to a crash while
  // the first provider call is still in flight was the behaviour this replaces.
  ctx.progress();

  const timeout = group.budget.timeoutMs;
  let timedOut = false;
  // The clock check above handles a budget that expired before the round began;
  // this timer handles the important case: one provider call that never settles.
  const deadline = timeout === null ? null : setTimeout(() => {
    timedOut = true;
    const active = ctx.active.get(groupId);
    if (active) {
      active.token?.cancel();
      if (!active.token?.adopted) ctx.adapter.cancel(active.agentId);
    }
  }, Math.max(0, timeout - (ctx.clock() - startedAt)));
  // The deadline exists to interrupt other work; it never settles the round by
  // itself. Leaving it ref'd means an abandoned round (a caller that stopped
  // awaiting, or a failing test that has already thrown) holds the event loop
  // open for the whole timeout — measured as 60 s of dead wait for a test whose
  // assertion failed in 27 ms. `unref()` keeps the interruption working while
  // guaranteeing the timer is never the only reason the process stays alive.
  if (deadline && typeof deadline.unref === 'function') deadline.unref();

  try {
    for (let turnIndex = 0; ; turnIndex += 1) {
      if (timedOut || (timeout !== null && ctx.clock() - startedAt >= timeout)) {
        reason = 'timeout';
        break;
      }
      if (ctx.cancelled.has(groupId)) {
        reason = 'cancelled';
        break;
      }
      if (group.budget.maxTurns !== null && turns >= group.budget.maxTurns) {
        reason = 'turn-limit';
        break;
      }
      if (turns >= MAX_ROUND_TURNS) {
        reason = 'hard-cap';
        break;
      }

      const nextSpeaker: Identifier | null = speakers !== null
        ? (speakers[turnIndex] ?? null)
        : selectNextSpeaker({
          policy: group.turnPolicy,
          members: group.members,
          turnIndex,
          mentions,
          lastSpeakerId,
          relayDepth,
        });
      if (nextSpeaker === null) {
        reason = turns === 0 ? 'no-speaker' : 'completed';
        break;
      }

      // Resuming is per adapter and per agent: a stateless HTTP provider has no
      // session to continue, so the full window is still the right context for it.
      const resumeSupported = ctx.sessionRefs !== null
        && ctx.adapterSupports(nextSpeaker, 'session:resume');
      const adapterId = ctx.adapterIdFor(nextSpeaker);
      const storedRef = resumeSupported ? ctx.sessionRefs?.get(groupId, nextSpeaker) ?? null : null;
      // A plugin/model switch must not feed one implementation's opaque handle to
      // another. Legacy rows without adapterId are tolerated once, then replaced.
      const resume = storedRef && (!storedRef.adapterId || storedRef.adapterId === adapterId)
        ? storedRef
        : null;
      const context = ctx.buildContext(groupId, nextSpeaker, resume?.messageId ?? null);
      const invocation: AgentInvocation = {
        agentId: nextSpeaker,
        groupId,
        worktreePath: ctx.worktreeFor?.(nextSpeaker) ?? null,
        prompt: humanInput.body,
        context: context.text,
        promptInContext: context.includedIds.has(humanMessage.id),
        skills: ctx.skillsFor(nextSpeaker, groupId),
        // Retrieval is scored against the instruction, not the agent id: every
        // memory used to lose the keyword comparison and nothing was ever injected.
        memories: ctx.memoriesFor(nextSpeaker, groupId, humanInput.body),
        remainingTokens: ctx.ledger.remainingTokens(groupId),
        onDelta: (delta) => ctx.reporter.delta(groupId, nextSpeaker, delta),
        ...(resumeSupported ? { sessionRef: resume?.ref ?? null } : {}),
        ...(options.taskId ? { taskId: options.taskId } : {}),
      };
      const estimatedTokensIn = estimateAgentInputTokens(invocation, ctx.personaFor(nextSpeaker));
      // Retries resend the input, and a fallback target is another attempt. Reserving
      // only the successful call let a transient failure or a cheap primary followed
      // by an expensive fallback cross a cost/token cap before the ledger saw the bill.
      const rawAttempts = ctx.attemptsFor?.(nextSpeaker) ?? 1;
      const attempts = Number.isFinite(rawAttempts) && rawAttempts >= 1
        ? Math.min(20, Math.ceil(rawAttempts))
        : 1;
      const tokensIn = estimatedTokensIn * attempts;
      const tokensOut = ctx.outputTokensFor?.(nextSpeaker) ?? ctx.estimatedOutputTokens;
      const price = ctx.priceFor(nextSpeaker);
      const estimated: UsageEntry = {
        tokensIn,
        tokensOut,
        cost: price ? (tokensIn / 1_000_000) * price.input + (tokensOut / 1_000_000) * price.output : 0,
        costEstimated: price !== null,
      };

      // Hard stop BEFORE inference, so no charge is incurred after a breach. Unknown
      // pricing is fail-closed only when a cost cap exists: without a cap it can still
      // use the provider, but a real usage figure may overrun an estimate of zero.
      const priceUnknown = price === null && ctx.ledger.limitOf(groupId).maxCost !== null;
      if (priceUnknown || ctx.ledger.wouldExceed(groupId, estimated)) {
        ctx.ledger.hardStopped.add(groupId);
        ctx.sink.emit({ type: 'group.budget-exceeded', at: ctx.clock(), groupId });
        reason = 'budget';
        break;
      }

      ctx.sink.emit({ type: 'group.turn-started', at: ctx.clock(), groupId, agentId: nextSpeaker });
      // An event listener may have called stop() synchronously from the callback.
      if (ctx.cancelled.has(groupId)) {
        reason = 'cancelled';
        break;
      }

      // Each group's turn gets its own token, so stop() on one group cannot
      // abort a turn of the same agent that another group is running.
      const token = createCancelToken();
      const active = { agentId: nextSpeaker, token };
      ctx.active.set(groupId, active);
      // A retried or new turn starts its preview empty rather than appending to the
      // previous speaker's unfinished text.
      ctx.reporter.clearLive(groupId);
      let reply: AgentReply;
      ctx.reporter.activity(nextSpeaker, true);
      ctx.reporter.status(nextSpeaker, null, 'in-progress', options.taskId ?? null);
      try {
        reply = await ctx.adapter.invoke(invocation, token);
      } catch (e) {
        // A failed turn can still have spent money: a primary provider timed out,
        // a retry reached the server, or an earlier tool round returned a bill. Charge
        // what the adapter attached before deciding the stop reason.
        const spent = (e as { usage?: UsageEntry } | null)?.usage;
        if (spent && (spent.tokensIn > 0 || spent.tokensOut > 0 || spent.cost > 0)) {
          try {
            ctx.ledger.record(groupId, spent);
          } catch (recordError) {
            if (!(recordError instanceof BudgetExceededError)) throw recordError;
            ctx.ledger.recordOverrun(groupId, spent);
          }
          totalUsage = addUsage(totalUsage, spent);
        }
        // Keep the code: a 401, a dead URL and a missing key need different fixes,
        // and "Runtime blocked" told the person none of them.
        stopDetail = describeAdapterError(e);
        reason = timedOut
          ? 'timeout'
          : ctx.cancelled.has(groupId) || (e as { code?: unknown } | null)?.code === 'cancelled'
            ? 'cancelled'
            : 'adapter-blocked';
        break;
      } finally {
        if (ctx.active.get(groupId) === active) ctx.active.delete(groupId);
        ctx.reporter.releaseLive(groupId, nextSpeaker);
        // Balance the `true` above on every exit path: success, adapter error,
        // timeout and stop all unwind through here.
        ctx.reporter.activity(nextSpeaker, false);
      }
      if (reply.blocked) {
        stopDetail = 'the runtime refused this turn';
        reason = 'adapter-blocked';
        break;
      }

      // The reply is already paid for. Whether or not it fits the cap, it is
      // committed to the timeline and counted in usage; dropping it left the person
      // charged for an answer they never saw.
      let overrun = false;
      try {
        ctx.ledger.record(groupId, reply.usage);
      } catch (e) {
        if (!(e instanceof BudgetExceededError)) throw e;
        ctx.ledger.recordOverrun(groupId, reply.usage);
        overrun = true;
      }
      totalUsage = addUsage(totalUsage, reply.usage);

      // Usage travels with the submit so the stored message is complete on creation;
      // mutating it afterwards would leave the persisted snapshot stale.
      const replyMessage = ctx.submit(groupId, {
        eventId: `${humanInput.eventId}::turn::${turnIndex}`,
        author: { kind: 'agent', agentId: nextSpeaker },
        body: reply.body,
        kind: 'text',
        mentions: ctx.mentionsIn(reply.body, group),
        usage: reply.usage,
      });
      lastReply = replyMessage.body;
      roundMessages.push(replyMessage);
      // Store the handle the reply carried so the next turn — and the next launch —
      // continues this conversation instead of rebuilding it.
      if (resumeSupported && typeof reply.sessionRef === 'string' && reply.sessionRef.trim()) {
        try {
          ctx.sessionRefs?.set({
            groupId,
            agentId: nextSpeaker,
            adapterId,
            ref: reply.sessionRef,
            messageId: replyMessage.id,
          });
        } catch {
          // An unusable handle costs a larger prompt next turn, not this reply.
        }
      }
      ctx.reporter.status(
        nextSpeaker,
        reply.statusComment ?? firstLineOf(reply.body),
        'completed',
        options.taskId ?? null,
      );
      if (reply.servedByFallback) failovers += 1;
      if (reply.servedBy) servedBy = { providerId: reply.servedBy.providerId, model: reply.servedBy.model };
      turns += 1;
      lastSpeakerId = nextSpeaker;
      relayDepth += 1;
      // The reply is paid for and committed; persist it before the next call, so a
      // crash between turns cannot drop work the person has already been charged for.
      ctx.progress();

      if (overrun) {
        // The real cost came in above the estimate and breached the cap. The round
        // ends here, but the reply above is kept.
        ctx.sink.emit({ type: 'group.budget-exceeded', at: ctx.clock(), groupId });
        reason = 'budget';
        break;
      }
      if (timedOut || ctx.cancelled.has(groupId)) {
        reason = timedOut ? 'timeout' : 'cancelled';
        break;
      }
    }
  } finally {
    if (deadline !== null) clearTimeout(deadline);
    ctx.active.delete(groupId);
    // A stream that never settled must not leave a preview behind for the next
    // round to inherit.
    ctx.reporter.clearLive(groupId);
  }

  ctx.clearStop(groupId);
  ctx.sink.emit({ type: 'group.round-ended', at: ctx.clock(), groupId, reason });

  // Presentation-only, like activity: a failing notification must not turn a
  // round that actually succeeded into a thrown error.
  ctx.reporter.roundEnded({
    groupId,
    groupTitle: group.title,
    reason,
    detail: reason === 'adapter-blocked' ? stopDetail : null,
    turns,
    lastReply,
  });

  return {
    groupId,
    messages: roundMessages,
    turns,
    stopReason: reason,
    usage: totalUsage,
    stopDetail: reason === 'adapter-blocked' ? stopDetail : null,
    failovers,
    servedBy,
  };
}
