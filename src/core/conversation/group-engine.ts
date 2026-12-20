import type {
  Identifier,
  Group,
  GroupBudget,
  ContextWindow,
  GroupMember,
  Message,
  RoundResult,
  StopReason,
  SubmitInput,
  TurnPolicy,
  UsageEntry,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import type { AgentAdapter, AgentReply, AgentInvocation, CancelToken } from '../adapters/agent-adapter.ts';
import { estimateAgentInputTokens } from '../adapters/agent-request.ts';
import { createCancelToken } from '../cancel-token.ts';
import { BudgetLedger, BudgetExceededError } from '../ledger/budget-ledger.ts';
import { selectNextSpeaker, assertPolicy } from './turn-policy.ts';
import { CollectingEventSink } from '../events.ts';
import { addUsage, emptyUsage, newId, now } from '../util.ts';
import type { ContextBudgetConfig } from './context-budget.ts';
import { SessionRefStore } from './session-refs.ts';
import {
  DEFAULT_BUDGET,
  DEFAULT_POLICY,
  GroupEngineError,
  MAX_ROUND_TURNS,
  MAX_SEEN_EVENT_IDS_PER_GROUP,
  RoundBusyError,
  describeAdapterError,
  firstLineOf,
  validateBudget,
  type CreateGroupInput,
  type GroupEngineConfig,
  type RoundOptions,
} from './group-contract.ts';
import { buildRoundContext, type RoundContextSummary } from './round-context.ts';
import { RoundReporter } from './round-reporter.ts';

export {
  GroupEngineError,
  MAX_ROUND_TURNS,
  MAX_SEEN_EVENT_IDS_PER_GROUP,
  RoundBusyError,
  describeAdapterError,
} from './group-contract.ts';
export type {
  CreateGroupInput,
  GroupEngineConfig,
  RoundEndedSummary,
  RoundOptions,
} from './group-contract.ts';

export class GroupEngine {
  groups = new Map<Identifier, Group>();
  timelines = new Map<Identifier, Message[]>();
  seenEventIds = new Map<Identifier, Message>();
  cancelled = new Set<Identifier>();
  /** Groups with a round currently executing; one round per group at a time. */
  private running = new Set<Identifier>();
  /** In-flight rounds by group+event id, so a retry joins the original result. */
  private inflightRounds = new Map<string, Promise<RoundResult>>();
  adapter: AgentAdapter;
  ledger: BudgetLedger;
  sink: EventSink;
  clock: () => number;
  skillsFor: (agentId: Identifier, groupId?: Identifier) => string[];
  memoriesFor: (agentId: Identifier, groupId: Identifier, queryText: string) => string[];
  onProgress: () => void;
  contextBudget: Partial<ContextBudgetConfig>;
  priceFor: (agentId: Identifier) => { input: number; output: number } | null;
  personaFor: (agentId: Identifier) => string;
  /** Human-readable name for transcript labels and @mention parsing. */
  nameFor?: (agentId: Identifier) => string;
  /** The agent's managed worktree path, if it has one. */
  worktreeFor?: (agentId: Identifier) => string | null;
  /** Exact per-turn output ceiling exposed by the real model adapter. */
  outputTokensFor?: (agentId: Identifier) => number | null | undefined;
  /** Worst-case input-bearing attempts (primary/fallback/retries) for budget preflight. */
  attemptsFor?: (agentId: Identifier) => number;
  /** Provider session handles, or null when nothing here can resume one. */
  sessionRefs: SessionRefStore | null;
  estimatedOutputTokens: number;
  /** Presentation observers and live preview text; never part of round logic. */
  private readonly reporter: RoundReporter;
  /** summary of the most recent context selection, for the UI */
  lastContext: RoundContextSummary | null;
  /**
   * The request currently running for each group, so stop() can reach it.
   * Each group owns its own cancellation token: the same agent can be mid-turn
   * in another conversation, and stopping this group must not kill that one.
   */
  private active = new Map<Identifier, { agentId: Identifier; token?: CancelToken }>();

  constructor(config: GroupEngineConfig) {
    this.adapter = config.adapter;
    this.ledger = config.ledger ?? new BudgetLedger();
    this.sink = config.sink ?? new CollectingEventSink();
    this.clock = config.clock ?? now;
    this.skillsFor = config.skillsFor ?? (() => []);
    this.memoriesFor = config.memoriesFor ?? (() => []);
    this.onProgress = config.onProgress ?? (() => {});
    this.contextBudget = config.contextBudget ?? {};
    this.priceFor = config.priceFor ?? (() => null);
    this.personaFor = config.personaFor ?? (() => '');
    this.nameFor = config.nameFor;
    this.worktreeFor = config.worktreeFor;
    this.outputTokensFor = config.outputTokensFor;
    this.attemptsFor = config.attemptsFor;
    this.sessionRefs = config.sessionRefs ?? null;
    this.estimatedOutputTokens = config.estimatedOutputTokens ?? 512;
    this.lastContext = null;
    this.reporter = new RoundReporter({
      clock: () => this.clock(),
      onAgentActivity: config.onAgentActivity ?? (() => {}),
      onAgentDelta: config.onAgentDelta ?? (() => {}),
      onAgentStatus: config.onAgentStatus ?? (() => {}),
      onRoundEnded: config.onRoundEnded ?? (() => {}),
    });
  }

  /**
   * The answer being streamed for a group, or null when nothing is in flight.
   *
   * Read by the host's local API so the interface can render a live bubble without
   * holding an event stream open across the renderer/host boundary.
   */
  liveFor(groupId: Identifier): { agentId: Identifier; text: string } | null {
    return this.reporter.liveFor(groupId);
  }

  private adapterIdFor(agentId: Identifier): string {
    try {
      return this.adapter.adapterIdFor?.(agentId) ?? this.adapter.id;
    } catch {
      return this.adapter.id;
    }
  }

  /** True when the adapter that will answer for this agent can resume a session. */
  private adapterSupports(agentId: Identifier, capability: string): boolean {
    try {
      if (this.adapter.supports) return this.adapter.supports(capability, agentId);
      return this.adapter.capabilities().includes(capability);
    } catch {
      // A router that cannot answer is treated as unable: the cost of not resuming
      // is a larger prompt, while the cost of claiming a resume that does not exist
      // is a turn with no history at all.
      return false;
    }
  }

  createGroup(input: CreateGroupInput): Group {
    if (!input || typeof input !== 'object') throw new GroupEngineError('Group input is required');
    if (typeof input.title !== 'string') throw new GroupEngineError('Group title is required');
    const title = input.title.trim();
    if (!title) throw new GroupEngineError('Group title is required');
    if (!Array.isArray(input.agentIds) || input.agentIds.some((id) => typeof id !== 'string' || !id)) {
      throw new GroupEngineError('agentIds must be a list of agent ids');
    }
    const unique = [...new Set(input.agentIds)];
    if (unique.length < 2 || unique.length > 6) {
      throw new GroupEngineError('A group requires between 2 and 6 distinct agents');
    }
    if (input.contextWindow !== undefined && !['all', 'recent', 'mentions-only'].includes(input.contextWindow)) {
      throw new GroupEngineError('contextWindow must be all, recent or mentions-only');
    }
    if (input.recentLimit !== undefined && (!Number.isSafeInteger(input.recentLimit) || input.recentLimit < 1)) {
      throw new GroupEngineError('recentLimit must be a positive integer');
    }
    for (const [field, value] of [['turnPolicy', input.turnPolicy], ['budget', input.budget]] as const) {
      if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
        throw new GroupEngineError(`${field} must be an object`);
      }
    }
    const ts = this.clock();
    const policyInput = input.turnPolicy ?? {};
    // By default one round lets each member speak exactly once.
    const policy: TurnPolicy = {
      ...DEFAULT_POLICY,
      maxTurnsPerRound: policyInput.maxTurnsPerRound ?? unique.length,
      ...policyInput,
    };
    // A host policy that does not name its host defaults to the first member. This
    // has to happen before assertPolicy, which refuses a host policy with no host:
    // running it afterwards made the default unreachable and rejected every
    // `{ kind: 'host' }` request.
    if (policy.kind === 'host' && policy.hostAgentId === null) {
      policy.hostAgentId = unique[0] ?? null;
    }
    assertPolicy(policy);
    const members: GroupMember[] = unique.map((agentId, i) => ({
      agentId,
      joinedAt: ts,
      role: i === 0 && policy.kind === 'host' ? 'host' : 'member',
    }));
    const budget = { ...DEFAULT_BUDGET, ...input.budget };
    validateBudget(budget);
    const group: Group = {
      id: newId('group'),
      title,
      members,
      turnPolicy: policy,
      budget,
      contextWindow: input.contextWindow ?? 'all',
      recentLimit: input.recentLimit ?? 20,
      createdAt: ts,
      updatedAt: ts,
    };
    this.groups.set(group.id, group);
    this.timelines.set(group.id, []);
    this.ledger.setLimit(group.id, {
      maxTokens: group.budget.maxTokens,
      maxCost: group.budget.maxCost,
      maxTurns: group.budget.maxTurns,
    });
    this.sink.emit({ type: 'group.created', at: ts, groupId: group.id });
    return group;
  }

  require(groupId: Identifier): Group {
    const g = this.groups.get(groupId);
    if (!g) throw new GroupEngineError(`Unknown group: ${groupId}`);
    return g;
  }

  history(groupId: Identifier): Message[] {
    this.require(groupId);
    return [...(this.timelines.get(groupId) ?? [])];
  }

  // Idempotent by eventId: returning the already-stored message, never appending twice.
  submit(groupId: Identifier, input: SubmitInput): Message {
    const group = this.require(groupId);
    // A missing event id collapsed every such message onto the key `group::undefined`:
    // the second one looked like a replay and was silently dropped. A missing body
    // stored a message whose text was `undefined`.
    if (typeof input.eventId !== 'string' || !input.eventId.trim()) {
      throw new GroupEngineError('A message needs an event id');
    }
    if (typeof input.body !== 'string') {
      throw new GroupEngineError('A message needs a text body');
    }
    const key = `${groupId}::${input.eventId}`;
    const existing = this.seenEventIds.get(key);
    if (existing) return existing;

    const ts = this.clock();
    const message: Message = {
      id: newId('msg'),
      eventId: input.eventId,
      groupId,
      author: input.author,
      body: input.body,
      kind: input.kind ?? 'text',
      replyTo: input.replyTo ?? null,
      mentions: input.mentions ?? [],
      createdAt: ts,
      usage: input.usage ?? null,
      inert: input.inert ?? false,
    };
    this.timelines.get(group.id)?.push(message);
    this.rememberEvent(groupId, input.eventId, message);
    this.sink.emit({ type: 'group.message', at: ts, groupId, messageId: message.id });
    return message;
  }

  /** Records an event id and trims this group's oldest ids beyond the cap. */
  private rememberEvent(groupId: Identifier, eventId: Identifier, message: Message): void {
    const key = `${groupId}::${eventId}`;
    this.seenEventIds.delete(key);
    this.seenEventIds.set(key, message);
    const prefix = `${groupId}::`;
    let count = 0;
    for (const existing of this.seenEventIds.keys()) {
      if (existing.startsWith(prefix)) count += 1;
    }
    let excess = count - MAX_SEEN_EVENT_IDS_PER_GROUP;
    if (excess <= 0) return;
    for (const existing of this.seenEventIds.keys()) {
      if (excess <= 0) break;
      if (existing.startsWith(prefix)) {
        this.seenEventIds.delete(existing);
        excess -= 1;
      }
    }
  }

  /**
   * The transcript sent to the model, plus the ids it actually contains.
   *
   * The ids matter: the caller has already submitted the human message, so the
   * prompt is in the text. Sending it again as a separate instruction duplicated
   * every turn's input. `afterMessageId` is the resume point: when an adapter continues a provider
   * session, everything up to and including that message is already on the other
   * side, and sending it again would pay for the same text twice.
   */
  buildContext(
    groupId: Identifier,
    agentId: Identifier,
    afterMessageId: Identifier | null = null,
  ): { text: string; includedIds: Set<Identifier> } {
    const group = this.require(groupId);
    const names: Record<Identifier, string> = {};
    for (const member of group.members) {
      names[member.agentId] = this.nameFor?.(member.agentId) || member.agentId;
    }
    const context = buildRoundContext(
      group,
      this.history(groupId),
      agentId,
      afterMessageId,
      this.contextBudget,
      names,
    );
    this.lastContext = context.summary;
    return { text: context.text, includedIds: context.includedIds };
  }

  /** Edits conversation-level settings that are not budget caps. */
  updateGroup(
    groupId: Identifier,
    patch: {
      title?: string;
      turnPolicy?: Partial<TurnPolicy>;
      contextWindow?: ContextWindow;
      recentLimit?: number;
    },
  ): Group {
    const group = this.require(groupId);
    const title = patch.title === undefined ? group.title : patch.title.trim();
    if (!title) throw new GroupEngineError('Group title is required');
    if (patch.contextWindow !== undefined && !['all', 'recent', 'mentions-only'].includes(patch.contextWindow)) {
      throw new GroupEngineError('contextWindow must be all, recent or mentions-only');
    }
    if (patch.recentLimit !== undefined
      && (!Number.isSafeInteger(patch.recentLimit) || patch.recentLimit < 1)) {
      throw new GroupEngineError('recentLimit must be a positive integer');
    }
    const nextPolicy: TurnPolicy = {
      ...group.turnPolicy,
      ...(patch.turnPolicy ?? {}),
    };
    if (nextPolicy.kind === 'host' && !nextPolicy.hostAgentId) {
      nextPolicy.hostAgentId = group.members[0]?.agentId ?? null;
    }
    assertPolicy(nextPolicy);
    const next: Group = {
      ...group,
      title,
      turnPolicy: nextPolicy,
      contextWindow: patch.contextWindow ?? group.contextWindow,
      recentLimit: patch.recentLimit ?? group.recentLimit,
      members: group.members.map((member) => ({
        ...member,
        role: nextPolicy.kind === 'host' && member.agentId === nextPolicy.hostAgentId ? 'host' : 'member',
      })),
      updatedAt: this.clock(),
    };
    this.groups.set(groupId, next);
    return next;
  }

  /** Finds member names mentioned as `@Name` (or `@agentId`) in a message body. */
  private mentionsIn(body: string, group: Group): Identifier[] {
    const hits: Identifier[] = [];
    if (!body.includes('@')) return hits;
    for (const member of group.members) {
      const labels = [this.nameFor?.(member.agentId) ?? member.agentId, member.agentId]
        .filter((label, index, all) => label.length > 1 && all.indexOf(label) === index);
      const matched = labels.some((label) => {
        const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`@${escaped}(?=$|[^\\p{L}\\p{N}_-])`, 'iu').test(body);
      });
      if (matched) hits.push(member.agentId);
    }
    return hits;
  }

  /**
   * Replaces a group's budget. A group that hit its hard stop is released, because
   * the whole point of raising a limit is to continue; leaving it stopped would make
   * the "raise the budget to continue" message a lie.
   */
  updateBudget(groupId: Identifier, budget: Partial<GroupBudget>): Group {
    const group = this.require(groupId);
    const merged = { ...group.budget, ...budget };
    validateBudget(merged);
    const next: Group = {
      ...group,
      budget: merged,
      updatedAt: this.clock(),
    };
    this.groups.set(groupId, next);
    this.ledger.setLimit(groupId, {
      maxTokens: next.budget.maxTokens,
      maxCost: next.budget.maxCost,
      maxTurns: next.budget.maxTurns,
    });
    // The stop is released only if the spend already on the ledger now fits under
    // the new caps. Raising a limit to below what was already spent would leave the
    // control looking broken: "saved" but the very next send is refused again.
    this.ledger.hardStopped.delete(groupId);
    if (this.ledger.wouldExceed(groupId, emptyUsage())) this.ledger.hardStopped.add(groupId);
    return next;
  }

  /** True when the group cannot continue until its budget changes. */
  isBlockedByBudget(groupId: Identifier): boolean {
    this.require(groupId);
    return this.ledger.isHardStopped(groupId);
  }

  stop(groupId: Identifier): void {
    this.require(groupId);
    this.cancelled.add(groupId);
    // Setting a flag alone only took effect between turns. Reach the adapter's
    // in-flight controller as well, so a stalled provider is aborted immediately.
    const active = this.active.get(groupId);
    if (active) {
      // Precise first: this group's own token, so another conversation that
      // happens to share the same agent keeps running. The agent-wide cancel
      // is only the coarse fallback for adapters that ignored the token —
      // firing it unconditionally would cancel every conversation sharing the
      // agent, not just this one.
      active.token?.cancel();
      // Only fall back to the agent-wide cancel when the adapter ignored the
      // token. Testing `aborted` here would be dead code: cancel() just set it,
      // so the fallback could never run and stop() would hang for adapters that
      // never look at the signal. `adopted` records whether one actually did.
      if (!active.token?.adopted) this.adapter.cancel(active.agentId);
    }
  }

  clearStop(groupId: Identifier): void {
    this.cancelled.delete(groupId);
  }

  /** Calls the host's persistence hook; a failing save must not abort the round. */
  private progress(): void {
    try {
      this.onProgress();
    } catch {
      // The host records its own persistence errors; the round keeps going because
      // the messages are still in memory and the next save will include them.
    }
  }

  /**
   * Runs one round.
   *
   * `options.speakers` overrides the turn policy with an explicit, ordered list. A
   * dispatched task needs exactly one named worker; deriving that from round-robin
   * would hand the work to whoever happened to be next.
   */
  async runRound(
    groupId: Identifier,
    humanInput: SubmitInput,
    options: RoundOptions = {},
  ): Promise<RoundResult> {
    this.require(groupId);
    // A replay is idempotent even while the original is still in flight: it must
    // return the committed message, not start a second set of model calls.
    const replayKey = `${groupId}::${humanInput.eventId}`;
    // A retry while the original is still waiting for the provider is still the same
    // logical round. Returning a synthetic `completed` before the original settled
    // told callers the work was finished, dropped its usage/failure, and let them
    // start a second round against the same transcript. Join the original instead.
    const inflight = this.inflightRounds.get(replayKey);
    if (inflight) return { ...(await inflight), replayed: true };
    const replayed = this.seenEventIds.get(replayKey);
    if (replayed) {
      // Return the committed round, not just the human prompt. A retry is asking
      // for the outcome of that event; the old one-message "completed" result made
      // a successful webhook retry look like an agent-less failure and undercounted
      // turns/usage. The reply messages carry the deterministic `${eventId}::turn::N`
      // key and were persisted with the original human message.
      const replyPrefix = `${replayed.eventId}::turn::`;
      const replies = (this.timelines.get(groupId) ?? []).filter(
        (message) => message.author.kind === 'agent'
          && message.eventId.startsWith(replyPrefix)
          && /^\d+$/.test(message.eventId.slice(replyPrefix.length)),
      );
      let usage = emptyUsage();
      for (const reply of replies) if (reply.usage) usage = addUsage(usage, reply.usage);
      this.sink.emit({ type: 'group.round-ended', at: this.clock(), groupId, reason: 'completed' });
      return {
        groupId,
        messages: [replayed, ...replies],
        turns: replies.length,
        stopReason: 'completed',
        usage,
        replayed: true,
      };
    }
    // One round per group. Without this, two callers overwrite the single active
    // token, interleave messages, and make stop() cancel only whichever started
    // last. Rejecting is better than silently corrupting the transcript.
    if (this.running.has(groupId)) {
      throw new RoundBusyError();
    }
    this.running.add(groupId);
    const run = this.runRoundUnlocked(groupId, humanInput, options);
    this.inflightRounds.set(replayKey, run);
    try {
      return await run;
    } finally {
      this.inflightRounds.delete(replayKey);
      this.running.delete(groupId);
    }
  }

  private async runRoundUnlocked(
    groupId: Identifier,
    humanInput: SubmitInput,
    options: RoundOptions,
  ): Promise<RoundResult> {
    const group = this.require(groupId);
    const speakers = options.speakers ?? null;
    if (speakers) {
      const members = new Set(group.members.map((m) => m.agentId));
      for (const speaker of speakers) {
        if (!members.has(speaker)) throw new GroupEngineError(`Not a member of this group: ${speaker}`);
      }
    }
    const startedAt = this.clock();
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
    const mentions = explicitMentions.length > 0 ? explicitMentions : this.mentionsIn(humanInput.body, group);
    const humanMessage = this.submit(groupId, { ...humanInput, mentions });
    roundMessages.push(humanMessage);
    this.clearStop(groupId);
    // The question is committed state from this moment; losing it to a crash while
    // the first provider call is still in flight was the behaviour this replaces.
    this.progress();

    const timeout = group.budget.timeoutMs;
    let timedOut = false;
    // The clock check above handles a budget that expired before the round began;
    // this timer handles the important case: one provider call that never settles.
    const deadline = timeout === null ? null : setTimeout(() => {
      timedOut = true;
      const active = this.active.get(groupId);
      if (active) {
        active.token?.cancel();
        if (!active.token?.adopted) this.adapter.cancel(active.agentId);
      }
    }, Math.max(0, timeout - (this.clock() - startedAt)));
    // The deadline exists to interrupt other work; it never settles the round by
    // itself. Leaving it ref'd means an abandoned round (a caller that stopped
    // awaiting, or a failing test that has already thrown) holds the event loop
    // open for the whole timeout — measured as 60 s of dead wait for a test whose
    // assertion failed in 27 ms. `unref()` keeps the interruption working while
    // guaranteeing the timer is never the only reason the process stays alive.
    if (deadline && typeof deadline.unref === 'function') deadline.unref();

    try {
      for (let turnIndex = 0; ; turnIndex += 1) {
      if (timedOut || (timeout !== null && this.clock() - startedAt >= timeout)) {
        reason = 'timeout';
        break;
      }
      if (this.cancelled.has(groupId)) {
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
      const resumeSupported = this.sessionRefs !== null
        && this.adapterSupports(nextSpeaker, 'session:resume');
      const adapterId = this.adapterIdFor(nextSpeaker);
      const storedRef = resumeSupported ? this.sessionRefs?.get(groupId, nextSpeaker) ?? null : null;
      // A plugin/model switch must not feed one implementation's opaque handle to
      // another. Legacy rows without adapterId are tolerated once, then replaced.
      const resume = storedRef && (!storedRef.adapterId || storedRef.adapterId === adapterId)
        ? storedRef
        : null;
      const context = this.buildContext(groupId, nextSpeaker, resume?.messageId ?? null);
      const invocation: AgentInvocation = {
        agentId: nextSpeaker,
        groupId,
        worktreePath: this.worktreeFor?.(nextSpeaker) ?? null,
        prompt: humanInput.body,
        context: context.text,
        promptInContext: context.includedIds.has(humanMessage.id),
        skills: this.skillsFor(nextSpeaker, groupId),
        // Retrieval is scored against the instruction, not the agent id: every
        // memory used to lose the keyword comparison and nothing was ever injected.
        memories: this.memoriesFor(nextSpeaker, groupId, humanInput.body),
        remainingTokens: this.ledger.remainingTokens(groupId),
        onDelta: (delta) => this.reporter.delta(groupId, nextSpeaker, delta),
        ...(resumeSupported ? { sessionRef: resume?.ref ?? null } : {}),
        ...(options.taskId ? { taskId: options.taskId } : {}),
      };
      const estimatedTokensIn = estimateAgentInputTokens(invocation, this.personaFor(nextSpeaker));
      // Retries resend the input, and a fallback target is another attempt. Reserving
      // only the successful call let a transient failure or a cheap primary followed
      // by an expensive fallback cross a cost/token cap before the ledger saw the bill.
      const rawAttempts = this.attemptsFor?.(nextSpeaker) ?? 1;
      const attempts = Number.isFinite(rawAttempts) && rawAttempts >= 1
        ? Math.min(20, Math.ceil(rawAttempts))
        : 1;
      const tokensIn = estimatedTokensIn * attempts;
      const tokensOut = this.outputTokensFor?.(nextSpeaker) ?? this.estimatedOutputTokens;
      const price = this.priceFor(nextSpeaker);
      const estimated: UsageEntry = {
        tokensIn,
        tokensOut,
        cost: price ? (tokensIn / 1_000_000) * price.input + (tokensOut / 1_000_000) * price.output : 0,
        costEstimated: price !== null,
      };

      // Hard stop BEFORE inference, so no charge is incurred after a breach. Unknown
      // pricing is fail-closed only when a cost cap exists: without a cap it can still
      // use the provider, but a real usage figure may overrun an estimate of zero.
      const priceUnknown = price === null && this.ledger.limitOf(groupId).maxCost !== null;
      if (priceUnknown || this.ledger.wouldExceed(groupId, estimated)) {
        this.ledger.hardStopped.add(groupId);
        this.sink.emit({ type: 'group.budget-exceeded', at: this.clock(), groupId });
        reason = 'budget';
        break;
      }

      this.sink.emit({ type: 'group.turn-started', at: this.clock(), groupId, agentId: nextSpeaker });
      // An event listener may have called stop() synchronously from the callback.
      if (this.cancelled.has(groupId)) {
        reason = 'cancelled';
        break;
      }

      // Each group's turn gets its own token, so stop() on one group cannot
      // abort a turn of the same agent that another group is running.
      const token = createCancelToken();
      const active = { agentId: nextSpeaker, token };
      this.active.set(groupId, active);
      // A retried or new turn starts its preview empty rather than appending to the
      // previous speaker's unfinished text.
      this.reporter.clearLive(groupId);
      let reply: AgentReply;
      this.reporter.activity(nextSpeaker, true);
      this.reporter.status(nextSpeaker, null, 'in-progress', options.taskId ?? null);
      try {
        reply = await this.adapter.invoke(invocation, token);
      } catch (e) {
        // A failed turn can still have spent money: a primary provider timed out,
        // a retry reached the server, or an earlier tool round returned a bill. Charge
        // what the adapter attached before deciding the stop reason.
        const spent = (e as { usage?: UsageEntry } | null)?.usage;
        if (spent && (spent.tokensIn > 0 || spent.tokensOut > 0 || spent.cost > 0)) {
          try {
            this.ledger.record(groupId, spent);
          } catch (recordError) {
            if (!(recordError instanceof BudgetExceededError)) throw recordError;
            this.ledger.recordOverrun(groupId, spent);
          }
          totalUsage = addUsage(totalUsage, spent);
        }
        // Keep the code: a 401, a dead URL and a missing key need different fixes,
        // and "Runtime blocked" told the person none of them.
        stopDetail = describeAdapterError(e);
        reason = timedOut
          ? 'timeout'
          : this.cancelled.has(groupId) || (e as { code?: unknown } | null)?.code === 'cancelled'
            ? 'cancelled'
            : 'adapter-blocked';
        break;
      } finally {
        if (this.active.get(groupId) === active) this.active.delete(groupId);
        this.reporter.releaseLive(groupId, nextSpeaker);
        // Balance the `true` above on every exit path: success, adapter error,
        // timeout and stop all unwind through here.
        this.reporter.activity(nextSpeaker, false);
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
        this.ledger.record(groupId, reply.usage);
      } catch (e) {
        if (!(e instanceof BudgetExceededError)) throw e;
        this.ledger.recordOverrun(groupId, reply.usage);
        overrun = true;
      }
      totalUsage = addUsage(totalUsage, reply.usage);

      // Usage travels with the submit so the stored message is complete on creation;
      // mutating it afterwards would leave the persisted snapshot stale.
      const replyMessage = this.submit(groupId, {
        eventId: `${humanInput.eventId}::turn::${turnIndex}`,
        author: { kind: 'agent', agentId: nextSpeaker },
        body: reply.body,
        kind: 'text',
        mentions: this.mentionsIn(reply.body, group),
        usage: reply.usage,
      });
      lastReply = replyMessage.body;
      roundMessages.push(replyMessage);
      // Store the handle the reply carried so the next turn — and the next launch —
      // continues this conversation instead of rebuilding it.
      if (resumeSupported && typeof reply.sessionRef === 'string' && reply.sessionRef.trim()) {
        try {
          this.sessionRefs?.set({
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
      this.reporter.status(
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
      this.progress();

      if (overrun) {
        // The real cost came in above the estimate and breached the cap. The round
        // ends here, but the reply above is kept.
        this.sink.emit({ type: 'group.budget-exceeded', at: this.clock(), groupId });
        reason = 'budget';
        break;
      }
      if (timedOut || this.cancelled.has(groupId)) {
        reason = timedOut ? 'timeout' : 'cancelled';
        break;
      }
      }
    } finally {
      if (deadline !== null) clearTimeout(deadline);
      this.active.delete(groupId);
      // A stream that never settled must not leave a preview behind for the next
      // round to inherit.
      this.reporter.clearLive(groupId);
    }

    this.clearStop(groupId);
    this.sink.emit({ type: 'group.round-ended', at: this.clock(), groupId, reason });

    // Presentation-only, like activity: a failing notification must not turn a
    // round that actually succeeded into a thrown error.
    this.reporter.roundEnded({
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

  export(groupId: Identifier): { group: Group; messages: Message[] } {
    return { group: this.require(groupId), messages: this.history(groupId) };
  }

  restore(snapshot: { group: Group; messages: Message[] }): void {
    const g = snapshot.group;
    this.groups.set(g.id, g);
    this.timelines.set(g.id, [...snapshot.messages]);
    const prefix = `${g.id}::`;
    for (const key of [...this.seenEventIds.keys()]) {
      if (key.startsWith(prefix)) this.seenEventIds.delete(key);
    }
    const retained = snapshot.messages.slice(-MAX_SEEN_EVENT_IDS_PER_GROUP);
    for (const m of retained) this.seenEventIds.set(`${g.id}::${m.eventId}`, m);
    this.ledger.setLimit(g.id, {
      maxTokens: g.budget.maxTokens,
      maxCost: g.budget.maxCost,
      maxTurns: g.budget.maxTurns,
    });
  }
}
