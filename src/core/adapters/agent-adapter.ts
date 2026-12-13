import type { Identifier, ModelTarget, UsageEntry } from '../../contracts/domain.ts';
import { estimateAgentInputTokens } from './agent-request.ts';

export interface AgentInvocation {
  agentId: Identifier;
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
    return ['chat', 'streaming:false'];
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
      body: `[${request.agentId}] reply #${prior}: ${request.prompt.slice(0, 60)}`,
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
