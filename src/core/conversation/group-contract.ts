// Public contract of the group engine: inputs, configuration, errors, constants
// and the pure validation helpers that do not need engine state. Kept separate so
// the engine itself reads as round logic rather than declarations.
import type {
  AgentStatusLine,
  ContextWindow,
  GroupBudget,
  Identifier,
  StopReason,
  TurnPolicy,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import type { AgentAdapter } from '../adapters/agent-adapter.ts';
import type { BudgetLedger } from '../ledger/budget-ledger.ts';
import type { ContextBudgetConfig } from './context-budget.ts';
import type { SessionRefStore } from './session-refs.ts';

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
  skillsFor?: (agentId: Identifier, groupId?: Identifier) => string[];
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
  /**
   * Worst-case provider attempts for one turn (primary + fallback, including retries).
   *
   * A hard token/cost cap must reserve for more than the single successful call:
   * failed and abandoned attempts may still be billed. Defaults to one for adapters
   * that make exactly one call.
   */
  attemptsFor?: (agentId: Identifier) => number;
  /** Token count assumed for the reply when estimating cost. */
  estimatedOutputTokens?: number;
  /** Persona text that the real adapter puts in its system prompt. */
  personaFor?: (agentId: Identifier) => string;
  /** Human-readable name for transcript labels and @mention parsing. */
  nameFor?: (agentId: Identifier) => string;
  /** The agent's managed worktree path, if it has one. */
  worktreeFor?: (agentId: Identifier) => string | null;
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

export const DEFAULT_POLICY: TurnPolicy = {
  kind: 'round-robin',
  hostAgentId: null,
  maxTurnsPerRound: 6,
  maxRelayDepth: 3,
};

export const DEFAULT_BUDGET: GroupBudget = {
  maxTokens: null,
  maxCost: null,
  maxTurns: null,
  timeoutMs: null,
};

/** The first non-empty line of a reply, for a one-line status. */
export function firstLineOf(body: string): string {
  return body.split(/\r?\n/).find((line) => line.trim()) ?? '';
}

export function validateBudget(budget: GroupBudget): void {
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
