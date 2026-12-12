// Price table used to turn token counts into cost. Prices are USD per 1M tokens
// and are *declared data*, not policy: users may override per model, and a provider
// that reports its own cost always wins.
import type { ModelInfo, ProviderConfig } from './types.ts';

export interface PriceEntry {
  input: number;
  output: number;
}

// Keyed by `providerhint/modelid` with a fallback by model id alone.
// Values are intentionally easy to edit; unknown models yield a null price so the
// UI can say "cost unknown" instead of inventing a number.
export const PRICE_TABLE: Record<string, PriceEntry> = {
  // OpenAI
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1': { input: 2.0, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'o3-mini': { input: 1.1, output: 4.4 },
  // Anthropic
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-opus-4-1': { input: 15, output: 75 },
  // DeepSeek
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  // Others commonly used with OpenAI-compatible endpoints
  'glm-4.6': { input: 0.6, output: 2.2 },
  'kimi-k2': { input: 0.6, output: 2.5 },
  'qwen-max': { input: 1.6, output: 6.4 },
  // Local models cost nothing per token; the entry makes that explicit.
  'local': { input: 0, output: 0 },
};

export function lookupPrice(model: string, providerHint?: string): PriceEntry | null {
  if (providerHint) {
    const scoped = PRICE_TABLE[`${providerHint}/${model}`];
    if (scoped) return scoped;
  }
  const direct = PRICE_TABLE[model];
  if (direct) return direct;
  // Match on a suffix, e.g. "openrouter/anthropic/claude-sonnet-4-5".
  const tail = model.split('/').pop();
  if (tail) {
    const byTail = PRICE_TABLE[tail];
    if (byTail) return byTail;
  }
  // Tolerate dated suffixes such as "gpt-4o-mini-2024-11-20".
  //
  // Longest key first, and only on a real separator boundary: a plain `startsWith`
  // over insertion order made "gpt-4o-mini-2024-11-20" match "gpt-4o" (about 16x
  // the real price), which both inflated the pre-inference estimate and tripped
  // cost caps that should never have fired.
  const candidates = Object.keys(PRICE_TABLE)
    .filter((key) => model === key || model.startsWith(`${key}-`) || model.startsWith(`${key}.`) || model.startsWith(`${key}:`))
    .sort((a, b) => b.length - a.length);
  if (candidates[0]) return PRICE_TABLE[candidates[0]] ?? null;
  return null;
}

// Local inference has no per-token charge. Keep the declaration separate from the
// model-name table: an unlisted Ollama/LM Studio model is still free to run.
export const LOCAL_PRICE: PriceEntry = { input: 0, output: 0 };

/**
 * Resolves the declared price for a model on a concrete provider.
 *
 * Explicit model prices win, then the shared name table. Only a provider marked
 * local falls back to free; an unknown hosted model remains unknown so a cost cap
 * cannot be bypassed by treating an unbounded paid request as zero-cost.
 */
export function priceForModel(
  model: string,
  provider: ProviderConfig,
  info?: ModelInfo | null,
): PriceEntry | null {
  if (info) {
    const declared = fromInfo(info);
    if (declared) return declared;
  }
  return lookupPrice(model) ?? (provider.local ? { ...LOCAL_PRICE } : null);
}

export function costOf(
  model: string,
  tokensIn: number,
  tokensOut: number,
  providerHint?: string,
  override?: PriceEntry | null,
): { cost: number; estimated: boolean } {
  const price = override ?? lookupPrice(model, providerHint);
  if (!price) return { cost: 0, estimated: false };
  const cost = (tokensIn / 1_000_000) * price.input + (tokensOut / 1_000_000) * price.output;
  return { cost, estimated: true };
}

export function describePrice(model: string, price: PriceEntry | null = lookupPrice(model)): string {
  if (!price) return 'price unknown';
  if (price.input === 0 && price.output === 0) return 'free (local)';
  return `$${price.input}/M in · $${price.output}/M out`;
}

export function fromInfo(info: ModelInfo): PriceEntry | null {
  if (info.inputPricePerMTok === null || info.outputPricePerMTok === null) return null;
  return { input: info.inputPricePerMTok, output: info.outputPricePerMTok };
}
