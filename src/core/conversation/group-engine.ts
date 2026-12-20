import type {
  Identifier,
  Group,
  GroupBudget,
  GroupMember,
  Message,
  RoundResult,
  StopReason,
  SubmitInput,
  TurnPolicy,
  UsageEntry,
  ContextWindow,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import type { AgentAdapter, AgentReply, AgentInvocation, CancelToken } from '../adapters/agent-adapter.ts';
import { estimateAgentInputTokens } from '../adapters/agent-request.ts';
import { createCancelToken } from '../cancel-token.ts';
import { BudgetLedger, BudgetExceededError } from '../ledger/budget-ledger.ts';
import { selectNextSpeaker, assertPolicy } from './turn-policy.ts';
import { CollectingEventSink } from '../events.ts';
import { addUsage, emptyUsage, newId, now } from '../util.ts';
import { selectContext, type ContextBudgetConfig } from './context-budget.ts';
import { SessionRefStore } from './session-refs.ts';
import type { AgentStatusLine, AgentWorkState } from '../../contracts/domain.ts';

export class GroupEngineError extends Error {}

/**
 * Raised when a round is requested for a group that already has one in flight.
 *
 * Typed rather than matched by message text: the trigger path turns exactly this
 * condition into a non-error `busy` result, and a reworded message must not turn
 * that normal collision into a recorded failure.
 */
export class RoundBusyError extends GroupEngineError {
  constructor() {
    super('a round is already running for this group');
    this.name = 'RoundBusyError';
  }
}

/**
 * Absolute per-round turn ceiling, independent of the configured budget.
 *
 * A misconfigured policy or a missing maxTurns previously let a round loop
 * forever, burning provider budget one turn at a time. The configured
 * maxTurns/turn-policy limits still apply first; this is the last-resort stop.
 */
export const MAX_ROUND_TURNS = 200;

/**
 * How many event ids per group are retained for replay idempotency.
 *
 * The map previously grew with the whole conversation (including after restore),
 * so a long-lived group accumulated every event key forever. Bounding it to a
 * recent window keeps duplicate detection useful without unbounded memory.
 */
export const MAX_SEEN_EVENT_IDS_PER_GROUP = 1_000;

/**
 * Turns an adapter failure into something the person can act on.
 *
 * Duck-typed on `code` rather than importing ModelError: the group engine is
 * transport- and provider-agnostic, and an adapter written elsewhere can report the
 * same shape. Anything unrecognised keeps its message instead of being flattened.
 */
export function describeAdapterError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  const known: Record<string, string> = {
    'no-credential': 'no API key is set for this model',
    auth: 'the provider rejected the API key',
    'rate-limit': 'the provider is rate limiting; try again shortly',
    timeout: 'the provider did not answer in time',
    network: 'the provider could not be reached',
    'bad-response': 'the provider returned a response that could not be read',
    configuration: 'the model configuration is incomplete or invalid',
    cancelled: 'the turn was cancelled',
  };
  if (typeof code === 'string' && known[code]) return `${code}: ${known[code]}`;
  if (typeof code === 'string' && code) return `${code}: ${message}`;
  return message || 'the runtime refused this turn';
}

export interface CreateGroupInput {
  title: string;
  agentIds: Identifier[];
  turnPolicy?: Partial<TurnPolicy>;
  budget?: Partial<GroupBudget>;
  contextWindow?: ContextWindow;
  recentLimit?: number;
}

export interface GroupEngineConfig {
  adapter: AgentAdapter;
  /**
   * Provider session handles, when an adapter can resume one.
   *
   * Optional so every existing caller keeps working: without a store the engine
   * behaves exactly as before and passes no session ref.
   */
  sessionRefs?: SessionRefStore;
  ledger?: BudgetLedger;
  sink?: EventSink;
  clock?: () => number;
  skillsFor?: (agentId: Identifier) => string[];
  memoriesFor?: (agentId: Identifier, groupId: Identifier, queryText: string) => string[];
  /**
   * Called after the human message and after every committed reply.
   *
   * The host wires this to its incremental save: without it a whole round lived in
   * memory only, so a force-kill during a slow provider call lost the question and
   * every reply already paid for.
   */
  onProgress?: () => void;
  /** how much history to send; see context-budget.ts */
  contextBudget?: Partial<ContextBudgetConfig>;
  /**
   * USD per 1M tokens for the model that will answer for this agent, or null when
   * the price is unknown. The pre-inference estimate used to be a flat $0.01,
   * which had nothing to do with what the turn actually costs: a cheap model was
   * stopped early and an expensive one could overrun a `maxCost` cap unimpeded.
   */
  priceFor?: (agentId: Identifier) => { input: number; output: number } | null;
  /** Exact per-turn output ceiling exposed by the real model adapter. */
  outputTokensFor?: (agentId: Identifier) => number | null | undefined;
  /** Token count assumed for the reply when estimating cost. */
  estimatedOutputTokens?: number;
  /** Persona text that the real adapter puts in its system prompt. */
  personaFor?: (agentId: Identifier) => string;
  /**
   * Reports when an agent actually enters and leaves an adapter call.
   *
   * The roster's `state` is configured by the person; it cannot tell the interface
   * who is working right now. Bracketing the one awaited call gives the UI a
   * truthful "working" signal without inferring it from the conversation-wide busy
   * flag, which stays true between turns and while a stop is unwinding.
   */
  onAgentActivity?: (agentId: Identifier, active: boolean) => void;
  /**
   * Reports answer text while a model is still producing it.
   *
   * `text` is the whole answer so far, not the latest fragment, so a polling view
   * never has to reassemble a stream it may have missed between ticks.
   */
  onAgentDelta?: (agentId: Identifier, text: string) => void;
  /**
   * Called once per round, after the round-ended event and after any reply has
   * been committed. The host uses it for the native notification: the UI may be
   * hidden, minimized, or behind another app when a long round finishes.
   */
  onRoundEnded?: (summary: RoundEndedSummary) => void;
  /**
   * Reports what an agent is doing, in one line, for its card.
   *
   * The roster's `state` is configured by the person; this is the agent's own
   * report. Presentation-only: a throwing observer must not fail the turn.
   */
  onAgentStatus?: (line: AgentStatusLine) => void;
}

/** What a finished round looked like to a presentation layer. */
export interface RoundEndedSummary {
  groupId: Identifier;
  groupTitle: string;
  reason: StopReason;
  detail: string | null;
  turns: number;
  /** the last agent reply in the round, for a one-line preview */
  lastReply: string | null;
}

/** Extra controls for one round; both are absent in the normal chat path. */
export interface RoundOptions {
  /**
   * Speak in exactly this order, ignoring the group's turn policy.
   *
   * Used by a dispatched task, where the worker is decided by the dispatch rather
   * than by rotation.
   */
  speakers?: Identifier[];
  /** The task this round is doing; recorded with the status line. */
  taskId?: Identifier;
}

const DEFAULT_POLICY: TurnPolicy = {
  kind: 'round-robin',
  hostAgentId: null,
  maxTurnsPerRound: 6,
  maxRelayDepth: 3,
};

const DEFAULT_BUDGET: GroupBudget = {
  maxTokens: null,
  maxCost: null,
  maxTurns: null,
  timeoutMs: null,
};

/** The first non-empty line of a reply, for a one-line status. */
function firstLineOf(body: string): string {
  return body.split(/\r?\n/).find((line) => line.trim()) ?? '';
}

function validateBudget(budget: GroupBudget): void {
  for (const key of ['maxTokens', 'maxTurns', 'timeoutMs'] as const) {
    const value = budget[key];
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new GroupEngineError(`${key} must be a positive safe integer or null`);
    }
  }
  if (budget.maxCost !== null && (!Number.isFinite(budget.maxCost) || budget.maxCost <= 0)) {
    throw new GroupEngineError('maxCost must be a positive finite number or null');
  }
}

export class GroupEngine {
  groups = new Map<Identifier, Group>();
  timelines = new Map<Identifier, Message[]>();
  seenEventIds = new Map<Identifier, Message>();
  cancelled = new Set<Identifier>();
  /** Groups with a round currently executing; one round per group at a time. */
  private running = new Set<Identifier>();
  adapter: AgentAdapter;
  ledger: BudgetLedger;
  sink: EventSink;
  clock: () => number;
  skillsFor: (agentId: Identifier) => string[];
  memoriesFor: (agentId: Identifier, groupId: Identifier, queryText: string) => string[];
  onProgress: () => void;
  contextBudget: Partial<ContextBudgetConfig>;
  priceFor: (agentId: Identifier) => { input: number; output: number } | null;
  personaFor: (agentId: Identifier) => string;
  /** Exact per-turn output ceiling exposed by the real model adapter. */
  outputTokensFor?: (agentId: Identifier) => number | null | undefined;
  onAgentActivity: (agentId: Identifier, active: boolean) => void;
  onAgentDelta: (agentId: Identifier, text: string) => void;
  onRoundEnded: (summary: RoundEndedSummary) => void;
  onAgentStatus: (line: AgentStatusLine) => void;
  /** Provider session handles, or null when nothing here can resume one. */
  sessionRefs: SessionRefStore | null;
  estimatedOutputTokens: number;
  /** answer text being produced right now, one entry per running group */
  private live = new Map<Identifier, { agentId: Identifier; text: string }>();
  /** summary of the most recent context selection, for the UI */
  lastContext: {
    dropped: number;
    estimatedTokens: number;
    stopReason: string;
    /** dropped messages folded into the digest */
    summarized: number;
    /** estimated tokens of the digest block */
    digestTokens: number;
  } | null;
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
    this.outputTokensFor = config.outputTokensFor;
    this.onAgentActivity = config.onAgentActivity ?? (() => {});
    this.onAgentDelta = config.onAgentDelta ?? (() => {});
    this.onRoundEnded = config.onRoundEnded ?? (() => {});
    this.onAgentStatus = config.onAgentStatus ?? (() => {});
    this.sessionRefs = config.sessionRefs ?? null;
    this.estimatedOutputTokens = config.estimatedOutputTokens ?? 512;
    this.lastContext = null;
  }

  /**
   * Activity observers are presentation-only. One that throws must not turn a
   * legitimate adapter call into a failed round, so failures are swallowed here.
   */
  private reportActivity(agentId: Identifier, active: boolean): void {
    try {
      this.onAgentActivity(agentId, active);
    } catch {
      // ignored by design
    }
  }

  /**
   * Appends a streamed fragment and publishes the whole answer so far.
   *
   * Presentation-only, like activity: a throwing observer must not fail a turn that
   * the provider is billing for.
   */
  private reportDelta(groupId: Identifier, agentId: Identifier, delta: string): void {
    if (!delta) return;
    const current = this.live.get(groupId);
    const text = (current && current.agentId === agentId ? current.text : '') + delta;
    this.live.set(groupId, { agentId, text });
    try {
      this.onAgentDelta(agentId, text);
    } catch {
      // ignored by design
    }
  }

  /**
   * The answer being streamed for a group, or null when nothing is in flight.
   *
   * Read by the host's local API so the interface can render a live bubble without
   * holding an event stream open across the renderer/host boundary.
   */
  liveFor(groupId: Identifier): { agentId: Identifier; text: string } | null {
    const current = this.live.get(groupId);
    return current ? { ...current } : null;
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

  /**
   * Publishes one status line for an agent's card.
   *
   * Presentation-only and bounded: a model reply can be long, and a card that shows
   * 4 kB of text is not a status. Failures are swallowed because this must never
   * turn a paid-for turn into an error.
   */
  private reportStatus(
    agentId: Identifier,
    comment: string | null | undefined,
    state: AgentWorkState,
    taskId: Identifier | null,
  ): void {
    const text = (comment ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    try {
      this.onAgentStatus({
        agentId,
        comment: text || (state === 'in-progress' ? 'working' : 'idle'),
        state,
        taskId,
        at: this.clock(),
      });
    } catch {
      // ignored by design
    }
  }

  createGroup(input: CreateGroupInput): Group {
    const title = input.title.trim();
    if (!title) throw new GroupEngineError('Group title is required');
    const unique = [...new Set(input.agentIds)];
    if (unique.length < 2 || unique.length > 6) {
      throw new GroupEngineError('A group requires between 2 and 6 distinct agents');
    }
    const ts = this.clock();
    const policyInput = input.turnPolicy ?? {};
    // By default one round lets each member speak exactly once.
    const policy: TurnPolicy = {
      ...DEFAULT_POLICY,
      maxTurnsPerRound: policyInput.maxTurnsPerRound ?? unique.length,
      ...policyInput,
    };
    assertPolicy(policy);
    const members: GroupMember[] = unique.map((agentId, i) => ({
      agentId,
      joinedAt: ts,
      role: i === 0 && policy.kind === 'host' ? 'host' : 'member',
    }));
    if (policy.kind === 'host' && policy.hostAgentId === null) {
      policy.hostAgentId = members[0]?.agentId ?? null;
    }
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
    const all = this.history(groupId);
    let candidates = all;
    if (afterMessageId !== null) {
      const index = all.findIndex((m) => m.id === afterMessageId);
      // A stale handle (the transcript was replaced, or the message was pruned) must
      // not silently send an empty context: it falls back to the full window.
      if (index >= 0) candidates = all.slice(index + 1);
    }
    if (group.contextWindow === 'recent') candidates = candidates.slice(-group.recentLimit);
    if (group.contextWindow === 'mentions-only') {
      candidates = candidates.filter((m) => m.mentions.includes(agentId) || m.author.kind === 'human');
    }

    // Even after the window filter a long conversation can exceed what the model
    // accepts, so the selection is additionally capped by a token budget. What was
    // dropped is recorded so the UI can say so rather than silently losing history.
    const names: Record<string, string> = {};
    for (const member of group.members) names[member.agentId] = member.agentId;
    const selection = selectContext(candidates, names, this.contextBudget);
    this.lastContext = {
      dropped: selection.dropped,
      estimatedTokens: selection.estimatedTokens,
      stopReason: selection.stopReason,
      summarized: selection.summarized,
      digestTokens: selection.digestTokens,
    };
    // Remote-origin content is inert: it is included as plain text only, never parsed.
    return { text: selection.text, includedIds: new Set(selection.messages.map((m) => m.id)) };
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
    const replayed = this.seenEventIds.get(replayKey);
    if (replayed) {
      this.sink.emit({ type: 'group.round-ended', at: this.clock(), groupId, reason: 'completed' });
      return { groupId, messages: [replayed], turns: 0, stopReason: 'completed', usage: emptyUsage() };
    }
    // One round per group. Without this, two callers overwrite the single active
    // token, interleave messages, and make stop() cancel only whichever started
    // last. Rejecting is better than silently corrupting the transcript.
    if (this.running.has(groupId)) {
      throw new RoundBusyError();
    }
    this.running.add(groupId);
    try {
      return await this.runRoundUnlocked(groupId, humanInput, options);
    } finally {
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

    const humanMessage = this.submit(groupId, humanInput);
    roundMessages.push(humanMessage);
    this.clearStop(groupId);
    // The question is committed state from this moment; losing it to a crash while
    // the first provider call is still in flight was the behaviour this replaces.
    this.progress();

    const mentions = humanInput.mentions ?? [];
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
      const resume = resumeSupported ? this.sessionRefs?.get(groupId, nextSpeaker) ?? null : null;
      const context = this.buildContext(groupId, nextSpeaker, resume?.messageId ?? null);
      const invocation: AgentInvocation = {
        agentId: nextSpeaker,
        prompt: humanInput.body,
        context: context.text,
        promptInContext: context.includedIds.has(humanMessage.id),
        skills: this.skillsFor(nextSpeaker),
        // Retrieval is scored against the instruction, not the agent id: every
        // memory used to lose the keyword comparison and nothing was ever injected.
        memories: this.memoriesFor(nextSpeaker, groupId, humanInput.body),
        remainingTokens: this.ledger.remainingTokens(groupId),
        onDelta: (delta) => this.reportDelta(groupId, nextSpeaker, delta),
        ...(resumeSupported ? { sessionRef: resume?.ref ?? null } : {}),
        ...(options.taskId ? { taskId: options.taskId } : {}),
      };
      const tokensIn = estimateAgentInputTokens(invocation, this.personaFor(nextSpeaker));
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
      this.live.delete(groupId);
      let reply: AgentReply;
      this.reportActivity(nextSpeaker, true);
      this.reportStatus(nextSpeaker, null, 'in-progress', options.taskId ?? null);
      try {
        reply = await this.adapter.invoke(invocation, token);
      } catch (e) {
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
        if (this.live.get(groupId)?.agentId === nextSpeaker) this.live.delete(groupId);
        // Balance the `true` above on every exit path: success, adapter error,
        // timeout and stop all unwind through here.
        this.reportActivity(nextSpeaker, false);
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
        mentions: [],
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
            ref: reply.sessionRef,
            messageId: replyMessage.id,
          });
        } catch {
          // An unusable handle costs a larger prompt next turn, not this reply.
        }
      }
      this.reportStatus(nextSpeaker, reply.statusComment ?? firstLineOf(reply.body), 'completed', options.taskId ?? null);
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
      this.live.delete(groupId);
    }

    this.clearStop(groupId);
    this.sink.emit({ type: 'group.round-ended', at: this.clock(), groupId, reason });

    // Presentation-only, like activity: a failing notification must not turn a
    // round that actually succeeded into a thrown error.
    try {
      this.onRoundEnded({
        groupId,
        groupTitle: group.title,
        reason,
        detail: reason === 'adapter-blocked' ? stopDetail : null,
        turns,
        lastReply,
      });
    } catch {
      // ignored by design
    }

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
