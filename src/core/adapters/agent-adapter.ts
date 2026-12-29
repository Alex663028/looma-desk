import type { Identifier, ModelTarget, Timestamp, UsageEntry } from '../../contracts/domain.ts';
import { estimateAgentInputTokens } from './agent-request.ts';

export interface AgentInvocation {
  agentId: Identifier;
  /** The conversation this turn belongs to; tool/skill scopes are resolved per group. */
  groupId?: Identifier;
  /** Managed worktree for this agent, when one exists. File-capable adapters use it as cwd. */
  worktreePath?: string | null;
  prompt: string;
  context: string;
  skills: string[];
  memories: string[];
  remainingTokens: number | null;
  /**
   * True when `context` already contains the instruction in `prompt`.
   *
   * The engine submits the human message before building the context, so appending
   * the prompt again sent the same sentence twice on every turn — doubling its
   * cost and reading to the model as two identical requests.
   */
  promptInContext?: boolean;
  /**
   * Receives answer text as the model produces it.
   *
   * Presentation-only: the committed reply is still the value `invoke` resolves
   * with. Adapters that cannot stream simply never call it.
   */
  onDelta?: (delta: string) => void;
  /**
   * A provider session this turn continues, or null to start a fresh one.
   *
   * Only set when the adapter declared `session:resume`. The value is whatever that
   * adapter returned last time, so it is passed back verbatim and never inspected
   * here. Without it, a restart could only replay the transcript.
   */
  sessionRef?: string | null;
  /**
   * The task this turn is doing, when it came from a dispatch.
   *
   * An adapter that can act on files needs to know what it is being asked to
   * finish; the conversation alone does not say who owes what.
   */
  taskId?: Identifier;
}

export interface AgentReply {
  body: string;
  usage: UsageEntry;
  blocked: boolean;
  /**
   * The model that actually produced this reply. Present on adapters that can
   * choose a target per call; absent on the offline mock.
   */
  servedBy?: ModelTarget;
  /**
   * Set only when a configured fallback produced the reply because the primary
   * target failed. The primary's target is kept, so the interface can say which
   * one broke without re-reading configuration that may have changed since.
   */
  servedByFallback?: ModelTarget | null;
  /**
   * Set when the primary was skipped (not failed) because its provider was still
   * cooling and the fallback answered instead.
   *
   * Distinct from `servedByFallback` on purpose: "the primary broke" and "the primary
   * asked us not to knock" are different facts, and a reply that silently came from
   * somewhere else is what makes a person believe their bound model is being ignored.
   */
  coolingSkipped?: { target: ModelTarget; until: Timestamp } | null;
  /**
   * The session to continue next time, when this adapter can resume one.
   *
   * Absent means "this adapter has no resumable session", which is different from
   * an empty string: an adapter that cannot resume must not make the engine believe
   * the next turn will continue where this one stopped.
   */
  sessionRef?: string | null;
  /** The session this reply continued, echoed so a caller can verify a resume. */
  resumedFrom?: string | null;
  /**
   * One short line about what the agent did, for its card.
   *
   * Reported by the agent rather than inferred from the conversation-wide busy
   * flag: "working" says nothing, "reproduced the failure; testing a fix" does.
   */
  statusComment?: string | null;
}

/**
 * One request's cancellation handle. An agent can be running in several groups
 * at once, so cancelling by agent id alone would stop every conversation that
 * shares it — the caller stops its own request and nothing else.
 */
export interface CancelToken {
  /** The adapter aborts this signal when the token is cancelled. */
  controller: AbortController;
  /** Aborts this request, and only this request. */
  cancel(): void;
  /** True once aborted; never resets. */
  readonly aborted: boolean;
  /**
   * An adapter that honours this token calls `adopt()` before awaiting provider
   * I/O. The engine reads it to decide whether the coarse `cancel(agentId)` is
   * still needed: an adapter that never adopted the token ignored it, so the
   * turn has to be cancelled the old way or it never settles.
   */
  adopt(): void;
  /** True once an adapter has taken ownership of this token's signal. */
  readonly adopted: boolean;
}

export interface AgentAdapter {
  id: string;
  capabilities(): string[];
  /** The concrete adapter id that would answer for an agent, for session-ref scoping. */
  adapterIdFor?(agentId: Identifier): string;
  /**
   * Whether this adapter (or, when `agentId` is given, the one that will answer for
   * that agent) declares a capability.
   *
   * A router needs this per agent: the same engine talks to a mock, a model and a
   * plugin at once, and only one of them may be able to resume a session.
   */
  supports?(capability: string, agentId?: Identifier): boolean;
  /**
   * `token` is the caller's handle for THIS request. Passing it lets the caller
   * cancel its own turn without touching another conversation that shares the
   * same agent; adapters that cannot honour it may ignore the argument.
   */
  invoke(request: AgentInvocation, token?: CancelToken): Promise<AgentReply>;
  /**
   * Cancels by agent id: a coarse, agent-wide stop that reaches every
   * in-flight request of the agent, across all callers. Precise cancellation
   * goes through the token passed to `invoke`.
   */
  cancel(agentId: Identifier): void;
}

export interface MockAdapterOptions {
  callsPerAgent?: Map<Identifier, number>;
  blockAll?: boolean;
  failWith?: string | null;
  /** Synthetic per-turn price for the offline adapter; defaults to free. */
  price?: { input: number; output: number };
  /**
   * Declares and honours `session:resume`.
   *
   * Off by default: enabling it changes what the engine sends on every later turn
   * (only the delta), and an offline adapter used as a stand-in for a stateless HTTP
   * provider must not silently pretend it can continue one.
   */
  resume?: boolean;
  /** One line reported on every reply, for the agent's card. */
  statusComment?: string | null;
}

/**
 * Declared synthetic price for the dependency-free offline adapter.
 *
 * Zero: the mock performs no inference and bills nobody. A non-zero placeholder
 * used to put invented money in the Usage pane and counted against cost caps for
 * work that never touched a provider.
 */
export const MOCK_PRICE = { input: 0, output: 0 };

// Deterministic, dependency-free adapter for M1 verification.
// A real adapter wraps a separately launched permissive runtime.
export class MockAgentAdapter implements AgentAdapter {
  id = 'mock';
  calls = 0;
  cancelled: Identifier[] = [];
  options: MockAdapterOptions;

  constructor(options: MockAdapterOptions = {}) {
    this.options = options;
  }

  capabilities(): string[] {
    return this.options.resume ? ['chat', 'streaming:false', 'session:resume'] : ['chat', 'streaming:false'];
  }

  supports(capability: string): boolean {
    return this.capabilities().includes(capability);
  }

  async invoke(request: AgentInvocation, _token?: CancelToken): Promise<AgentReply> {
    this.calls += 1;
    if (this.options.failWith) throw new Error(this.options.failWith);
    const prior = (this.options.callsPerAgent?.get(request.agentId) ?? 0) + 1;
    this.options.callsPerAgent?.set(request.agentId, prior);
    const tokensIn = estimateAgentInputTokens(request);
    const tokensOut = 24;
    const price = this.options.price ?? MOCK_PRICE;
    return {
      body: `（离线模拟回复 ${this.calls}）收到你的消息：「${request.prompt.slice(0, 60)}」。当前智能体未绑定真实模型，绑定后这里会是模型的真实回复。`,
      ...(this.options.resume
        ? { sessionRef: `mock:${request.agentId}:${prior}`, resumedFrom: request.sessionRef ?? null }
        : {}),
      ...(this.options.statusComment ? { statusComment: this.options.statusComment } : {}),
      usage: {
        tokensIn,
        tokensOut,
        cost: (tokensIn / 1_000_000) * price.input + (tokensOut / 1_000_000) * price.output,
        costEstimated: true,
      },
      blocked: this.options.blockAll === true,
    };
  }

  cancel(agentId: Identifier): void {
    this.cancelled.push(agentId);
  }
}
