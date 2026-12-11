// AgentAdapter backed by a real model. This is what replaces the mock once a
// provider is configured; the group engine cannot tell the difference.
import type { Identifier, UsageEntry } from '../../contracts/domain.ts';
import type { AgentAdapter, AgentInvocation, AgentReply, CancelToken } from '../adapters/agent-adapter.ts';
import { buildAgentMessages } from '../adapters/agent-request.ts';
import { ChatClient } from './chat-client.ts';
import type { ModelRegistry } from './registry.ts';
import { priceForModel } from './pricing.ts';
import { ModelError, type ProviderConfig } from './types.ts';

export interface ModelAdapterConfig {
  registry: ModelRegistry;
  client: ChatClient;
  /** Resolve which model an agent should use. Returning null marks it unconfigured. */
  modelFor: (agentId: Identifier) => { providerId: Identifier; model: string } | null;
  /** Persona/system prompt for an agent. */
  personaFor?: (agentId: Identifier) => string;
  /** Hard ceiling for output tokens per turn. */
  maxOutputTokens?: number;
  /** Per-model output ceiling, used before the group's preflight estimate too. */
  outputTokensFor?: (agentId: Identifier) => number | null | undefined;
  temperature?: number;
}

export interface ModelAdapterStats {
  calls: number;
  failures: number;
  lastError: string | null;
}

/** One in-flight request. Keyed by request id, not agent id: two requests for the
 *  same agent (two groups running a round at once) must not overwrite each other's
 *  controller, or cancelling one would leave the other running and vice versa. */
interface InflightEntry {
  agentId: Identifier;
  controller: AbortController;
}

export class ModelAgentAdapter implements AgentAdapter {
  id = 'model';
  config: ModelAdapterConfig;
  stats: ModelAdapterStats = { calls: 0, failures: 0, lastError: null };
  inflight = new Map<Identifier, InflightEntry>();
  /** Request ids are per-instance and monotonic; they are never reused. */
  private requestSeq = 0;

  constructor(config: ModelAdapterConfig) {
    this.config = config;
  }

  capabilities(): string[] {
    return ['chat', 'streaming:false', 'real-models'];
  }

  async invoke(request: AgentInvocation, token?: CancelToken): Promise<AgentReply> {
    let provider: ProviderConfig;
    try {
      const binding = this.config.modelFor(request.agentId);
      if (!binding) {
        throw new ModelError('configuration', `agent ${request.agentId} has no model bound`);
      }
      provider = this.config.registry.getProvider(binding.providerId);
    } catch (e) {
      if (e instanceof ModelError) throw e;
      throw new ModelError('configuration', e instanceof Error ? e.message : String(e));
    }

    const binding = this.config.modelFor(request.agentId)!;
    const info = this.config.registry.findModel(binding.providerId, binding.model);
    const price = priceForModel(binding.model, provider, info);
    const messages = buildAgentMessages(request, this.config.personaFor?.(request.agentId) ?? '');
    const maxTokens = this.outputTokensFor(request.agentId);
    // A caller-supplied token wins: it lets the group engine cancel exactly its
    // own turn. Without one (or when the caller asks again later) the agent-wide
    // entry still tracks this request for cancel(agentId).
    // Adopting the token tells the engine its precise cancel landed, so it does
    // not also fire the agent-wide cancel and kill a same-agent turn elsewhere.
    token?.adopt();
    const controller = token ? token.controller : new AbortController();
    const requestId = `req-${++this.requestSeq}`;
    this.inflight.set(requestId, { agentId: request.agentId, controller });
    this.stats.calls += 1;

    try {
      const response = await this.config.client.chat(provider, {
        model: binding.model,
        messages,
        maxTokens,
        temperature: this.config.temperature,
      }, { signal: controller.signal, price });

      const usage: UsageEntry = {
        tokensIn: response.usage.tokensIn,
        tokensOut: response.usage.tokensOut,
        cost: response.usage.cost,
        costEstimated: response.usage.costEstimated,
      };
      return { body: response.text, usage, blocked: false };
    } catch (e) {
      this.stats.failures += 1;
      this.stats.lastError = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      this.inflight.delete(requestId);
    }
  }

  /** The actual request ceiling; the group engine uses this for preflight too. */
  outputTokensFor(agentId: Identifier): number {
    return this.config.outputTokensFor?.(agentId) ?? this.config.maxOutputTokens ?? 1024;
  }

  cancel(agentId: Identifier): void {
    for (const [requestId, entry] of this.inflight) {
      if (entry.agentId === agentId) {
        entry.controller.abort();
        this.inflight.delete(requestId);
      }
    }
  }

  cancelAll(): void {
    for (const entry of this.inflight.values()) entry.controller.abort();
    this.inflight.clear();
  }
}
