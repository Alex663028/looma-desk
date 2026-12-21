import type {
  ContextWindow,
  Group,
  GroupBudget,
  Identifier,
  Message,
  RoundResult,
  SubmitInput,
  TurnPolicy,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import type { AgentAdapter, CancelToken } from '../adapters/agent-adapter.ts';
import { BudgetLedger } from '../ledger/budget-ledger.ts';
import { CollectingEventSink } from '../events.ts';
import { emptyUsage, newId, now } from '../util.ts';
import type { ContextBudgetConfig } from './context-budget.ts';
import { SessionRefStore } from './session-refs.ts';
import {
  GroupEngineError,
  MAX_ROUND_TURNS,
  MAX_SEEN_EVENT_IDS_PER_GROUP,
  RoundBusyError,
  describeAdapterError,
  type CreateGroupInput,
  type GroupEngineConfig,
  type RoundOptions,
} from './group-contract.ts';
import { buildRoundContext, type RoundContextSummary } from './round-context.ts';
import { RoundReporter } from './round-reporter.ts';
import { applyGroupPatch, buildNewGroup, mentionsIn, mergedGroupBudget } from './group-settings.ts';
import { replayRound, runRoundUnlocked as runEngineRound, type RoundEngineContext } from './group-round.ts';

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
    const ts = this.clock();
    const group = buildNewGroup(input, ts);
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
    const next = applyGroupPatch(this.require(groupId), patch, this.clock());
    this.groups.set(groupId, next);
    return next;
  }

  /**
   * Replaces a group's budget. A group that hit its hard stop is released, because
   * the whole point of raising a limit is to continue; leaving it stopped would make
   * the "raise the budget to continue" message a lie.
   */
  updateBudget(groupId: Identifier, budget: Partial<GroupBudget>): Group {
    const group = this.require(groupId);
    const merged = mergedGroupBudget(group, budget);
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
      return replayRound({ timelines: this.timelines, sink: this.sink, clock: this.clock }, groupId, replayed);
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

  private runRoundUnlocked(
    groupId: Identifier,
    humanInput: SubmitInput,
    options: RoundOptions,
  ): Promise<RoundResult> {
    const context: RoundEngineContext = {
      adapter: this.adapter,
      ledger: this.ledger,
      sink: this.sink,
      clock: this.clock,
      skillsFor: this.skillsFor,
      memoriesFor: this.memoriesFor,
      priceFor: this.priceFor,
      personaFor: this.personaFor,
      nameFor: this.nameFor,
      worktreeFor: this.worktreeFor,
      outputTokensFor: this.outputTokensFor,
      attemptsFor: this.attemptsFor,
      sessionRefs: this.sessionRefs,
      estimatedOutputTokens: this.estimatedOutputTokens,
      cancelled: this.cancelled,
      active: this.active,
      reporter: this.reporter,
      require: (id) => this.require(id),
      submit: (id, input) => this.submit(id, input),
      buildContext: (id, agentId, after) => this.buildContext(id, agentId, after),
      clearStop: (id) => this.clearStop(id),
      mentionsIn: (body, group) => mentionsIn(body, group, this.nameFor),
      adapterIdFor: (agentId) => this.adapterIdFor(agentId),
      adapterSupports: (agentId, capability) => this.adapterSupports(agentId, capability),
      progress: () => this.progress(),
    };
    return runEngineRound(context, groupId, humanInput, options);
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
