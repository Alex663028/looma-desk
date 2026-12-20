// Response parsing and usage accounting for both wire protocols.
//
// Kept as pure functions so the HTTP/streaming client stays focused on transport
// and the same parsing can be exercised directly.
import { costOf, type PriceEntry } from './pricing.ts';
import { estimateTokens } from '../util.ts';
import type { ChatRequest, ChatResponse, ChatToolCall, ChatUsage, ProviderConfig } from './types.ts';
import { ModelError as ModelErrorClass } from './types.ts';

/**
 * Upper bound on the answer text a single provider response may carry.
 *
 * `maxTokens` is a request, not a guarantee: a misbehaving or compromised endpoint can
 * stream chunks forever, and the old code accumulated every one into memory (and into
 * the UI's live view) until the process died. Two million characters is well beyond
 * any real turn while keeping the worst case bounded.
 */
export const MAX_RESPONSE_CHARS = 2_000_000;

/** Rough input-token count for a request whose provider reported nothing. */
export function estimateInputTokens(request: ChatRequest): number {
  return request.messages.reduce((total, m) => total + 4 + estimateTokens(m.content), 0);
}

export function usageOf(
  provider: ProviderConfig,
  model: string,
  tokensIn: number,
  tokensOut: number,
  price?: PriceEntry | null,
): ChatUsage {
  const priced = costOf(
    model,
    tokensIn,
    tokensOut,
    provider.protocol === 'anthropic-messages' ? 'anthropic' : 'openai',
    price,
  );
  return {
    tokensIn,
    tokensOut,
    cost: priced.cost,
    costEstimated: priced.estimated,
  };
}

/**
 * Usage for a parsed response, falling back to an estimate.
 *
 * A provider (or a local proxy, or a compatible endpoint) that omits `usage` used
 * to report zero tokens and therefore zero cost: the budget ledger never advanced
 * and every spend cap was silently bypassed. An estimate is worse than a measured
 * count and far better than a free lunch, and the flag says which one it is.
 */
export function usageFrom(
  provider: ProviderConfig,
  model: string,
  price: PriceEntry | null | undefined,
  request: ChatRequest,
  text: string,
  reportedIn?: number,
  reportedOut?: number,
): ChatUsage {
  const measuredIn = typeof reportedIn === 'number' && Number.isFinite(reportedIn) && reportedIn > 0;
  const measuredOut = typeof reportedOut === 'number' && Number.isFinite(reportedOut) && reportedOut > 0;
  const tokensIn = measuredIn ? reportedIn : estimateInputTokens(request);
  const tokensOut = measuredOut ? reportedOut : 4 + estimateTokens(text);
  const usage = usageOf(provider, model, tokensIn, tokensOut, price);
  if (!measuredIn || !measuredOut) usage.costEstimated = true;
  return usage;
}

/** Parses an OpenAI-compatible chat completion body. */
export function parseOpenAiResponse(
  json: unknown,
  provider: ProviderConfig,
  request: ChatRequest,
  price?: PriceEntry | null,
): ChatResponse {
  const j = json as {
    choices?: {
      message?: {
        content?: string | null;
        tool_calls?: {
          id?: unknown; type?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        }[];
      };
      finish_reason?: string;
    }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    model?: string;
    error?: { message?: string };
  };
  if (j?.error?.message) {
    throw new ModelErrorClass('bad-response', `${provider.label}: ${j.error.message}`, false);
  }
  const choice = j?.choices?.[0];
  if (!choice) throw new ModelErrorClass('bad-response', `${provider.label} returned no choices`, false);
  const text = choice.message?.content ?? '';
  const toolCalls: ChatToolCall[] = [];
  for (const call of choice.message?.tool_calls ?? []) {
    const name = call?.function?.name;
    if (typeof name !== 'string' || !name) {
      throw new ModelErrorClass('bad-response', `${provider.label} returned a tool call without a name`, false);
    }
    const args = call.function?.arguments;
    toolCalls.push({
      id: typeof call.id === 'string' && call.id ? call.id : `call-${toolCalls.length + 1}`,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    });
  }
  if (!text && toolCalls.length === 0) {
    throw new ModelErrorClass('bad-response', `${provider.label} returned an empty message`, false);
  }
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new ModelErrorClass(
      'bad-response',
      `${provider.label} response exceeded ${MAX_RESPONSE_CHARS} characters`,
      false,
    );
  }
  return {
    text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage: usageFrom(
      provider, j.model ?? request.model, price, request, text || JSON.stringify(toolCalls),
      j.usage?.prompt_tokens, j.usage?.completion_tokens,
    ),
    finishReason: choice.finish_reason ?? null,
    model: j.model ?? request.model,
  };
}

/** Parses an Anthropic messages response body. */
export function parseAnthropicResponse(
  json: unknown,
  provider: ProviderConfig,
  request: ChatRequest,
  price?: PriceEntry | null,
): ChatResponse {
  const j = json as {
    content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
    usage?: { input_tokens?: number; output_tokens?: number };
    stop_reason?: string;
    model?: string;
    error?: { message?: string };
  };
  if (j?.error?.message) {
    throw new ModelErrorClass('bad-response', `${provider.label}: ${j.error.message}`, false);
  }
  const blocks = j?.content ?? [];
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  const toolCalls: ChatToolCall[] = [];
  for (const block of blocks) {
    if (block.type !== 'tool_use' || typeof block.name !== 'string' || !block.name) continue;
    toolCalls.push({
      id: typeof block.id === 'string' && block.id ? block.id : `call-${toolCalls.length + 1}`,
      name: block.name,
      arguments: JSON.stringify(block.input ?? {}),
    });
  }
  if (!text && toolCalls.length === 0) {
    throw new ModelErrorClass('bad-response', `${provider.label} returned no text content`, false);
  }
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new ModelErrorClass(
      'bad-response',
      `${provider.label} response exceeded ${MAX_RESPONSE_CHARS} characters`,
      false,
    );
  }
  return {
    text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage: usageFrom(
      provider, j.model ?? request.model, price, request, text || JSON.stringify(toolCalls),
      j.usage?.input_tokens, j.usage?.output_tokens,
    ),
    finishReason: j.stop_reason ?? null,
    model: j.model ?? request.model,
  };
}
