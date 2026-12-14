// AgentAdapter backed by a real model. This is what replaces the mock once a
// provider is configured; the group engine cannot tell the difference.
import type {
  AgentModelBinding, Identifier, ModelTarget, RateWindow, UsageEntry,
} from '../../contracts/domain.ts';
import type { AgentAdapter, AgentInvocation, AgentReply, CancelToken } from '../adapters/agent-adapter.ts';
import { buildAgentMessages } from '../adapters/agent-request.ts';
import { ChatClient } from './chat-client.ts';
import type { ModelRegistry } from './registry.ts';
import { priceForModel } from './pricing.ts';
import { ModelError, type ChatResponse, type ProviderConfig } from './types.ts';

export interface ModelAdapterConfig {
  registry: ModelRegistry;
  client: ChatClient;
  /**
   * Resolve which model an agent should use. Returning null marks it unconfigured.
   * A returned binding may name a fallback target; resolving the fallback is this
   * adapter's job, because only it sees the primary's failure.
   */
  modelFor: (agentId: Identifier) => AgentModelBinding | null;
  /** Persona/system prompt for an agent. */
  personaFor?: (agentId: Identifier) => string;
  /** Hard ceiling for output tokens per turn. */
  maxOutputTokens?: number;
  /** Per-model output ceiling, used before the group's preflight estimate too. */
  outputTokensFor?: (agentId: Identifier) => number | null | undefined;
  temperature?: number;
  /**
   * The window a provider said it is still in, for one target.
   *
   * Returning one lets this adapter skip a known refusal when a fallback exists. It is
   * a lookup rather than a flag so the decision is made from the same rows the
   * interface shows, at the moment of the call.
   */
  coolingFor?: (target: ModelTarget) => RateWindow | null;
}

export interface ModelAdapterStats {
  calls: number;
  failures: number;
  /** Turns that were completed by the fallback after the primary failed. */
  failovers: number;
  /**
   * Turns that went to the fallback without trying the primary, because the primary's
   * provider had said it was still cooling. Also counted in `failovers` — the fallback
   * did answer — and kept separately because nothing broke in these: a rising count
   * means a provider is limiting us, not failing.
   */
  cooldownSkips: number;
  lastError: string | null;
}

/**
 * Failure codes worth trying another endpoint for.
 *
 * `bad-response` is absent on purpose: the provider answered, so the endpoint
 * works and a different model would only hide a parsing or compatibility fault.
 * `cancelled` is absent because a person (or the round deadline) asked to stop;
 * quietly spending money elsewhere would ignore that.
 */
const FAILOVER_CODES: ReadonlySet<ModelError['code']> = new Set<ModelError['code']>([
  'auth',
  'rate-limit',
  'timeout',
  'network',
  'configuration',
  'no-credential',
]);

export function canFailover(error: unknown): boolean {
  return error instanceof ModelError && FAILOVER_CODES.has(error.code);
}

/** One in-flight request. Keyed by request id, not agent id: two requests for the
 *  same agent (two groups running a round at once) must not overwrite each other's
 *  controller, or cancelling one would leave the other running and vice versa. */
interface InflightEntry {
  agentId: Identifier;
  controller: AbortController;
}

interface AttemptResult {
  response: ChatResponse;
  usage: UsageEntry;
}

export class ModelAgentAdapter implements AgentAdapter {
  id = 'model';
  config: ModelAdapterConfig;
  stats: ModelAdapterStats = { calls: 0, failures: 0, failovers: 0, cooldownSkips: 0, lastError: null };
  inflight = new Map<Identifier, InflightEntry>();
  /** Request ids are per-instance and monotonic; they are never reused. */
  private requestSeq = 0;

  constructor(config: ModelAdapterConfig) {
    this.config = config;
  }

  capabilities(): string[] {
    return ['chat', 'streaming:true', 'real-models', 'failover:true'];
  }

  async invoke(request: AgentInvocation, token?: CancelToken): Promise<AgentReply> {
    let binding: AgentModelBinding | null;
    try {
      binding = this.config.modelFor(request.agentId);
    } catch (e) {
      if (e instanceof ModelError) throw e;
      throw new ModelError('configuration', e instanceof Error ? e.message : String(e));
    }
    if (!binding) {
      throw new ModelError('configuration', `agent ${request.agentId} has no model bound`);
    }

    const messages = buildAgentMessages(request, this.config.personaFor?.(request.agentId) ?? '');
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

    // Once any text has reached the person, switching targets would show two
    // different answers glued together; the primary's failure is reported instead.
    let emitted = false;
    const forward = request.onDelta;
    const onDelta = forward
      ? (delta: string): void => {
        emitted = true;
        forward(delta);
      }
      : undefined;

    try {
      const fallback = binding.fallback ?? null;
      const cooling: RateWindow | null = this.config.coolingFor?.(binding) ?? null;
      // The target to try before the primary, when the primary's provider has already
      // said it is still in a window. Null in every other case, which keeps the ordinary
      // path below byte-for-byte what it was.
      const standIn: { target: ModelTarget; cooling: RateWindow } | null
        = cooling !== null && fallback !== null && !sameTarget(binding, fallback)
          ? { target: fallback, cooling }
          : null;
      // Set when the stand-in was tried first and failed: the primary is then the only
      // target left, so the failover path below must not try the same stand-in twice.
      let standInFailed = false;

      if (standIn !== null) {
        // With a second target the choice is free, so the known refusal is skipped
        // instead of paid for. It is reported on the reply: answering from somewhere
        // else without saying so is how a person concludes their bound model is being
        // ignored.
        try {
          const preferred = await this.attempt(request.agentId, standIn.target, messages, controller.signal, onDelta);
          this.stats.failovers += 1;
          this.stats.cooldownSkips += 1;
          return {
            body: preferred.response.text,
            usage: preferred.usage,
            blocked: false,
            servedBy: targetOf(standIn.target),
            servedByFallback: targetOf(binding),
            coolingSkipped: { target: targetOf(binding), until: standIn.cooling.until },
          };
        } catch (e) {
          standInFailed = true;
          // Text already reached the person: a second answer must not be appended to it.
          if (emitted) throw e;
        }
      }

      try {
        const first = await this.attempt(request.agentId, binding, messages, controller.signal, onDelta);
        return {
          body: first.response.text,
          usage: first.usage,
          blocked: false,
          servedBy: targetOf(binding),
        };
      } catch (error) {
        if (
          fallback === null
          || standInFailed
          || emitted
          || sameTarget(binding, fallback)
          || !canFailover(error)
        ) {
          throw error;
        }
        const second = await this.attempt(request.agentId, fallback, messages, controller.signal, onDelta);
        // Count only a fallback that actually produced the reply: incrementing
        // before the attempt would report a completed failover when both targets
        // failed.
        this.stats.failovers += 1;
        return {
          body: second.response.text,
          usage: second.usage,
          blocked: false,
          servedBy: targetOf(fallback),
          servedByFallback: targetOf(binding),
        };
      }
    } catch (e) {
      this.stats.failures += 1;
      this.stats.lastError = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      this.inflight.delete(requestId);
    }
  }

  /** One provider call for one target. Throws the provider-facing error as-is. */
  private async attempt(
    agentId: Identifier,
    target: ModelTarget,
    messages: ReturnType<typeof buildAgentMessages>,
    signal: AbortSignal,
    onDelta: ((delta: string) => void) | undefined,
  ): Promise<AttemptResult> {
    let provider: ProviderConfig;
    let maxTokens: number;
    let price: ReturnType<typeof priceForModel>;
    try {
      provider = this.config.registry.getProvider(target.providerId);
      const info = this.config.registry.findModel(target.providerId, target.model);
      if (!info) throw new ModelError('configuration', `unknown model ${target.model} on provider ${target.providerId}`);
      price = priceForModel(target.model, provider, info);
      maxTokens = this.maxTokensFor(agentId, info.maxOutputTokens);
    } catch (e) {
      if (e instanceof ModelError) throw e;
      // RegistryError and friends are configuration faults, not provider faults.
      throw new ModelError('configuration', e instanceof Error ? e.message : String(e));
    }

    const response = await this.config.client.chat(provider, {
      model: target.model,
      messages,
      maxTokens,
      temperature: this.config.temperature,
    }, {
      signal,
      price,
      ...(onDelta ? { onDelta } : {}),
    });

    const usage: UsageEntry = {
      tokensIn: response.usage.tokensIn,
      tokensOut: response.usage.tokensOut,
      cost: response.usage.cost,
      costEstimated: response.usage.costEstimated,
    };
    return { response, usage };
  }

  /**
   * The request ceiling for one target: the configured ceiling, capped by the
   * model's documented maximum. The fallback can be a smaller model, so the cap
   * is applied per attempt rather than once from the primary.
   */
  private maxTokensFor(agentId: Identifier, modelMax: number | null): number {
    const chosen = this.config.outputTokensFor?.(agentId) ?? this.config.maxOutputTokens ?? 1024;
    return modelMax !== null ? Math.min(chosen, modelMax) : chosen;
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

function targetOf(target: ModelTarget): ModelTarget {
  return { providerId: target.providerId, model: target.model };
}

function sameTarget(a: ModelTarget, b: ModelTarget): boolean {
  return a.providerId === b.providerId && a.model === b.model;
}
