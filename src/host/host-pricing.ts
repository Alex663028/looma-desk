// Per-agent price and attempt reservations used by the budget preflight.
import type { AgentModelBinding, Identifier } from '../contracts/domain.ts';
import { MOCK_PRICE } from '../core/adapters/agent-adapter.ts';
import { DEFAULT_MAX_RETRIES } from '../core/models/chat-client.ts';
import { priceForModel } from '../core/models/pricing.ts';
import type { ModelRegistry } from '../core/models/registry.ts';
import type { PluginRegistry } from '../core/plugins/plugin-registry.ts';

export interface PricingContext {
  plugins: Pick<PluginRegistry, 'adapterFor'>;
  bindings: Map<Identifier, AgentModelBinding>;
  registry: Pick<ModelRegistry, 'findModel' | 'getProvider'>;
}

/**
 * Declared price for whatever will answer as this agent, or null.
 *
 * Uses the binding's own model first, then the price table's model-only lookup, so
 * a model added without an explicit override still gets a price when it is a known
 * name. An unbound agent uses the offline adapter's declared synthetic price.
 * An unlisted model on a provider marked local is free, not "unknown".
 */
export function priceForAgent(ctx: PricingContext, agentId: Identifier): { input: number; output: number } | null {
  // The routers choose plugins before model bindings. A plugin has no declared
  // price in this build, so a configured cost cap must treat it as unknown and
  // fail closed rather than inheriting the offline mock's zero price.
  if (ctx.plugins.adapterFor(agentId)) return null;
  const binding = ctx.bindings.get(agentId);
  if (!binding) return { ...MOCK_PRICE };
  const targets = [binding, ...(binding.fallback ? [binding.fallback] : [])];
  let worst: { input: number; output: number } | null = null;
  try {
    for (const target of targets) {
      const info = ctx.registry.findModel(target.providerId, target.model);
      const provider = ctx.registry.getProvider(target.providerId);
      const price = priceForModel(target.model, provider, info);
      // Any reachable target with unknown price makes the cap unenforceable.
      if (price === null) return null;
      worst = worst
        ? { input: Math.max(worst.input, price.input), output: Math.max(worst.output, price.output) }
        : { ...price };
    }
    return worst;
  } catch {
    // A binding can briefly outlive a removed provider; keep the engine's
    // fail-closed behaviour rather than treating a missing provider as free.
    return null;
  }
}

/** Worst-case input-bearing attempts reserved by the budget preflight. */
export function attemptsForAgent(ctx: Pick<PricingContext, 'plugins' | 'bindings'>, agentId: Identifier): number {
  if (ctx.plugins.adapterFor(agentId)) return 1;
  const binding = ctx.bindings.get(agentId);
  if (!binding) return 1;
  const targets = binding.fallback ? 2 : 1;
  // Each ChatClient call may retry up to DEFAULT_MAX_RETRIES times. A primary
  // failure can therefore be followed by a full fallback retry sequence.
  return targets * (DEFAULT_MAX_RETRIES + 1);
}
