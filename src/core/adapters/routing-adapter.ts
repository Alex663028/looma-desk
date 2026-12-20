// Routes each invocation to the right adapter. A fresh install has no model
// configured, so agents fall back to the offline mock and the app still works;
// once an agent is bound to a model, its turns go to the real provider.
import type { Identifier } from '../../contracts/domain.ts';
import type { AgentAdapter, AgentInvocation, AgentReply, CancelToken } from './agent-adapter.ts';

export interface RoutingAdapterConfig {
  fallback: AgentAdapter;
  /** Returns null when the agent should use the fallback. */
  selectFor: (agentId: Identifier) => AgentAdapter | null;
}

function adapterSupports(adapter: AgentAdapter, capability: string): boolean {
  return adapter.supports?.(capability) ?? adapter.capabilities().includes(capability);
}

export class RoutingAgentAdapter implements AgentAdapter {
  id = 'routing';
  fallback: AgentAdapter;
  selectFor: (agentId: Identifier) => AgentAdapter | null;
  /** The token chosen for each currently running invocation, for cancellation.
   *  Keyed by request id, not agent id: two in-flight invocations of the same
   *  agent must each reach their own cancel(). */
  private active = new Map<string, { agentId: Identifier; adapter: AgentAdapter; token?: CancelToken }>();
  private requestSeq = 0;
  /** counts per underlying adapter id, for the usage/diagnostics panel */
  routed = new Map<string, number>();

  constructor(config: RoutingAdapterConfig) {
    this.fallback = config.fallback;
    this.selectFor = config.selectFor;
  }

  capabilities(): string[] {
    return ['chat', 'routing', ...this.fallback.capabilities()];
  }

  /**
   * Reports a capability of the adapter that will actually answer for `agentId`.
   *
   * Answering from the fallback's list would be wrong in both directions: a
   * model-backed agent would claim it can resume because the mock can, and a plugin
   * agent's real capability would be invisible. Without an agent id this is the
   * union of what the router can reach.
   */
  supports(capability: string, agentId?: Identifier): boolean {
    if (agentId !== undefined) return adapterSupports(this.forAgent(agentId), capability);
    return this.selectedAdapters().some((adapter) => adapterSupports(adapter, capability));
  }

  /** The adapter that would answer for one agent, without invoking it. */
  forAgent(agentId: Identifier): AgentAdapter {
    try {
      return this.selectFor(agentId) ?? this.fallback;
    } catch {
      return this.fallback;
    }
  }

  adapterIdFor(agentId: Identifier): string {
    return this.forAgent(agentId).id;
  }

  /** Every distinct adapter this router has handed work to. */
  private selectedAdapters(): AgentAdapter[] {
    const seen = new Set<AgentAdapter>([this.fallback]);
    for (const entry of this.active.values()) seen.add(entry.adapter);
    return [...seen];
  }

  async invoke(request: AgentInvocation, token?: CancelToken): Promise<AgentReply> {
    const chosen = this.selectFor(request.agentId) ?? this.fallback;
    const requestId = `req-${++this.requestSeq}`;
    this.active.set(requestId, { agentId: request.agentId, adapter: chosen, token });
    this.routed.set(chosen.id, (this.routed.get(chosen.id) ?? 0) + 1);
    try {
      return await chosen.invoke(request, token);
    } finally {
      if (this.active.get(requestId)?.adapter === chosen) this.active.delete(requestId);
    }
  }

  cancel(agentId: Identifier): void {
    this.fallback.cancel(agentId);
    // Reach the adapter that is actually running, not only the offline fallback.
    // The model adapter owns the AbortController; the router only routes cancel().
    for (const [requestId, entry] of this.active) {
      if (entry.agentId === agentId && entry.adapter !== this.fallback) {
        entry.adapter.cancel(agentId);
        this.active.delete(requestId);
      }
    }
  }
}
