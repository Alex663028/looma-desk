// Real model client. Speaks two wire protocols over `fetch`:
//   openai-chat        -> POST {baseUrl}/chat/completions
//   anthropic-messages -> POST {baseUrl}/messages
// Both are plain JSON over HTTP, so local runtimes (Ollama, LM Studio, vLLM) and
// hosted providers (OpenAI, DeepSeek, Moonshot, OpenRouter) work with one code path.
import { costOf, type PriceEntry } from './pricing.ts';
import { redactSecrets } from './credentials.ts';
import type { RateWindowSource } from '../../contracts/domain.ts';
import { parseRateLimitWindow } from './rate-headers.ts';
import type {
  ChatRequest, ChatResponse, CredentialStore, ModelError, ProviderConfig,
} from './types.ts';
import { ModelError as ModelErrorClass } from './types.ts';
import { estimateInputTokens, parseAnthropicResponse, parseOpenAiResponse } from './chat-response.ts';
import { addUsage, emptyUsage } from '../util.ts';
import {
  classifyRequestError, describeError, emitDelta, readChatStream, sleep, unrefTimer,
} from './chat-stream.ts';

export { MAX_RESPONSE_CHARS } from './chat-response.ts';

/**
 * The longest this client will sit waiting inside one turn.
 *
 * A provider that says "29 seconds" is not offering a retry, it is telling the caller to
 * come back later. Stalling a turn for that long reads as a hang; five seconds is short
 * enough that a person still sees an answer and long enough to clear the one- and
 * two-second windows providers do use.
 */
export const MAX_RETRY_WAIT_MS = 5_000;

/**
 * Upper bound on how much of an HTTP error body is read for diagnostics.
 *
 * The excerpt kept is only 300 characters; without a byte cap a provider that streams
 * an endless error page could pin memory and keep the request alive past its deadline.
 * Eight kilobytes is far more than a 300-character excerpt needs (even at four bytes
 * per code point) while still bounding the work done on a hostile response.
 */
export const MAX_HTTP_ERROR_BODY_BYTES = 8 * 1024;

async function readBoundedErrorBody(res: Response, maxBytes: number): Promise<string> {
  const body = res.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const room = maxBytes - total;
      const slice = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (slice.byteLength < value.byteLength) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed, aborted or errored; nothing to release.
    }
  }
  if (chunks.length === 0) return '';
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** A 429 that named a time. Reported so the host can remember and show it. */
export interface RateLimitEvent {
  provider: ProviderConfig;
  /** the model that was asked for */
  model: string;
  /** the status that carried the window; 429 today */
  status: number;
  /** epoch ms after which the provider is willing to answer again */
  until: number;
  source: RateWindowSource;
  /** the header the number came from, for the log */
  header: string;
}

export interface ChatClientOptions {
  fetchImpl?: typeof fetch;
  credentials: CredentialStore;
  clock?: () => number;
  /**
   * Receives every 429 that named a time, before the error is thrown.
   *
   * A callback rather than a store: this client knows how to speak to a provider, not
   * where windows are kept, and the host decides whether they outlive the process.
   */
  onRateLimit?: (event: RateLimitEvent) => void;
}

export interface CallOptions {
  signal?: AbortSignal;
  /** retries for retryable failures (timeouts, 429, 5xx) */
  maxRetries?: number;
  retryDelayMs?: number;
  /**
   * The longest a stated provider window may be waited out inside this call.
   *
   * A longer window ends the retrying and throws instead: the caller can then try
   * another target or report the time, both of which are better than a silent stall.
   */
  maxRetryWaitMs?: number;
  /** Model-specific declared price; overrides the global table for accounting. */
  price?: PriceEntry | null;
  /**
   * A one-off key for this call only, used by a draft connection test before any
   * provider exists. It overrides the store lookup and is never persisted.
   */
  apiKey?: string;
  /**
   * Receive the answer as the provider produces it.
   *
   * When set, the request asks for a streamed response and every text delta is
   * passed through this callback. A runtime that ignores `stream` and answers with
   * ordinary JSON still works: the whole text arrives as a single delta.
   */
  onDelta?: (delta: string) => void;
}

/** Default retry budget for one provider call; preflight reserves for all attempts. */
export const DEFAULT_MAX_RETRIES = 2;

export class ChatClient {
  fetchImpl: typeof fetch;
  credentials: CredentialStore;
  clock: () => number;
  onRateLimit?: (event: RateLimitEvent) => void;

  constructor(options: ChatClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.credentials = options.credentials;
    this.clock = options.clock ?? (() => Date.now());
    this.onRateLimit = options.onRateLimit;
  }

  private authHeader(provider: ProviderConfig, apiKey?: string): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    // An explicit one-off key (a draft test) wins over the store; without one the
    // saved credential ref is resolved exactly as before.
    const secret = apiKey ?? (provider.credentialRef ? this.credentials.get(provider.credentialRef) : null);
    if (provider.credentialRef && !secret) {
      throw new ModelErrorClass('no-credential', `no credential stored for ${provider.credentialRef}`);
    }
    if (secret) {
      if (provider.protocol === 'anthropic-messages') {
        headers['x-api-key'] = secret;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers['authorization'] = `Bearer ${secret}`;
      }
    } else if (provider.protocol === 'anthropic-messages') {
      headers['anthropic-version'] = '2023-06-01';
    }
    for (const [k, v] of Object.entries(provider.headers)) {
      const key = k.toLowerCase();
      // Extra headers are for gateways that need a routing or tracing header. They
      // must not be able to replace the credential this client resolved from the
      // store — that would let a saved provider config redirect a key.
      if (key === 'authorization' || key === 'x-api-key') continue;
      headers[key] = v;
    }
    return headers;
  }

  private endpoint(provider: ProviderConfig): string {
    const base = provider.baseUrl.replace(/\/+$/, '');
    return provider.protocol === 'anthropic-messages' ? `${base}/messages` : `${base}/chat/completions`;
  }

  private body(provider: ProviderConfig, request: ChatRequest, stream = false): Record<string, unknown> {
    const streamed = stream ? { stream: true } : {};
    if (provider.protocol === 'anthropic-messages') {
      const system = request.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const rest = request.messages.filter((m) => m.role !== 'system');
      const messages: { role: 'user' | 'assistant'; content: unknown }[] = [];
      for (const message of rest) {
        if (message.role === 'assistant') {
          const blocks: Record<string, unknown>[] = [];
          if (message.content) blocks.push({ type: 'text', text: message.content });
          for (const call of message.toolCalls ?? []) {
            let input: unknown = {};
            try {
              const parsed = JSON.parse(call.arguments || '{}');
              input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
            } catch {
              input = {};
            }
            blocks.push({ type: 'tool_use', id: call.id, name: call.name, input });
          }
          messages.push({ role: 'assistant', content: blocks.length > 0 ? blocks : message.content });
          continue;
        }
        if (message.role === 'tool') {
          const result = {
            type: 'tool_result',
            tool_use_id: message.toolCallId ?? '',
            content: message.content,
            ...(message.isError ? { is_error: true } : {}),
          };
          const previous = messages[messages.length - 1];
          if (previous?.role === 'user') {
            if (Array.isArray(previous.content)) previous.content.push(result);
            else previous.content = [{ type: 'text', text: String(previous.content) }, result];
          } else {
            messages.push({ role: 'user', content: [result] });
          }
          continue;
        }
        messages.push({ role: 'user', content: message.content });
      }
      return {
        model: request.model,
        max_tokens: request.maxTokens ?? 1024,
        ...(system ? { system } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.stop ? { stop_sequences: request.stop } : {}),
        ...(request.tools?.length
          ? { tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema,
          })) }
          : {}),
        ...streamed,
        messages,
      };
    }
    return {
      model: request.model,
      messages: request.messages.map((message) => {
        if (message.role === 'tool') {
          return {
            role: 'tool',
            tool_call_id: message.toolCallId,
            content: message.content,
          };
        }
        if (message.role === 'assistant' && message.toolCalls?.length) {
          return {
            role: 'assistant',
            content: message.content || null,
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          };
        }
        return { role: message.role, content: message.content };
      }),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.stop ? { stop: request.stop } : {}),
      ...(request.tools?.length
        ? { tools: request.tools.map((tool) => ({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        })) }
        : {}),
      ...streamed,
    };
  }

  async chat(provider: ProviderConfig, request: ChatRequest, options: CallOptions = {}): Promise<ChatResponse> {
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const delay = options.retryDelayMs ?? 250;
    let lastError: unknown = null;
    // A retryable failure may already have reached (and billed) the provider: a
    // timeout is exactly the case where it usually did. Only the successful
    // attempt's usage was recorded, so retried input vanished from the ledger.
    let abandonedInputTokens = 0;
    // Once visible text has been emitted a retry would append a second answer to
    // the first. The failed attempt stays failed; the caller sees the error and the
    // partial text the person already read.
    let emitted = false;
    const onDelta = options.onDelta
      ? (delta: string): void => {
        emitted = true;
        options.onDelta?.(delta);
      }
      : undefined;
    const callOptions: CallOptions = { ...options, onDelta };

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const response = await this.once(provider, request, callOptions);
        if (abandonedInputTokens > 0) {
          const hint = provider.protocol === 'anthropic-messages' ? 'anthropic' : 'openai';
          const extra = costOf(request.model, abandonedInputTokens, 0, hint, options.price ?? null);
          response.usage.tokensIn += abandonedInputTokens;
          response.usage.cost += extra.cost;
          response.usage.costEstimated = response.usage.costEstimated || extra.estimated;
        }
        return response;
      } catch (e) {
        lastError = e;
        const err = e as ModelErrorClass;
        if (!(e instanceof ModelErrorClass) || !e.retryable || attempt === maxRetries || emitted) {
          // The caller still paid for attempts already sent, including the final
          // failed one. Attach the spend so GroupEngine can charge it; otherwise a
          // timeout/401 after two retries made the whole round look free.
          if (e instanceof ModelErrorClass && !['no-credential', 'configuration', 'cancelled'].includes(e.code)) {
            const additional = abandonedInputTokens + estimateInputTokens(request);
            if (additional > 0) {
              const hint = provider.protocol === 'anthropic-messages' ? 'anthropic' : 'openai';
              const extra = costOf(request.model, additional, 0, hint, options.price ?? null);
              e.usage = addUsage(e.usage ?? emptyUsage(), {
                tokensIn: additional,
                tokensOut: 0,
                cost: extra.cost,
                costEstimated: extra.estimated,
              });
            }
          }
          throw e;
        }
        // The request body was sent, so its input tokens are the honest estimate of
        // what a retry costs on top of the eventual answer.
        abandonedInputTokens += estimateInputTokens(request);
        const wait = this.retryWait(e, delay * Math.pow(2, attempt), options);
        // null means the provider named a window longer than this call will hold a turn
        // open. Waiting it out is indistinguishable from a hang, and re-asking at 250 ms
        // is what produced three refusals for one exhausted quota.
        if (wait === null) throw e;
        await sleep(wait, options.signal);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new ModelErrorClass('network', 'request failed');
  }

  /**
   * How long to wait before the next attempt, or null to stop retrying.
   *
   * The provider's own number wins over the fixed backoff, because the backoff is a
   * guess and the header is a statement. A window longer than the caller allows ends the
   * retries: the honest answer is the error plus its time, which a fallback target or a
   * person can act on.
   */
  private retryWait(error: ModelErrorClass, backoff: number, options: CallOptions): number | null {
    const window = error.retryAfterMs;
    if (window === null || !Number.isFinite(window)) return backoff;
    const ceiling = options.maxRetryWaitMs ?? MAX_RETRY_WAIT_MS;
    if (window > ceiling) return null;
    return Math.max(backoff, window);
  }

  /** Reports a window to whoever keeps them. A broken listener must not mask the 429. */
  private noteRateLimit(
    provider: ProviderConfig,
    model: string,
    status: number,
    window: { until: number; source: RateWindowSource; header: string },
  ): void {
    try {
      this.onRateLimit?.({ provider, model, status, until: window.until, source: window.source, header: window.header });
    } catch {
      // ignored by design: reporting a window is not the failure being reported
    }
  }

  private async once(
    provider: ProviderConfig,
    request: ChatRequest,
    options: CallOptions,
  ): Promise<ChatResponse> {
    const { signal, price, apiKey, onDelta } = options;
    // Cancellation wins even over credential validation: a pre-cancelled call
    // must not inspect secrets or start a request.
    if (signal?.aborted) throw new ModelErrorClass('cancelled', 'request cancelled', false);
    const headers = this.authHeader(provider, apiKey);
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, provider.timeoutMs);
    // The deadline interrupts a request; it must not be the reason the process is
    // still alive. Should the caller abandon this call (a failed assertion, a
    // cancelled round nobody awaits any more), a ref'd timer kept Node running for
    // the whole provider timeout — 60 s by default — after the work was over.
    unrefTimer(timeout);
    const onAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    // An already-cancelled invocation must not start a request just because the
    // listener was added after the signal had fired.
    if (signal?.aborted) controller.abort();

    try {
      // The signal can have fired while authHeader resolved a credential. Do not
      // hand an already-aborted request to fetch in that case.
      if (controller.signal.aborted) throw new ModelErrorClass('cancelled', 'request cancelled', false);
      let res: Response;
      try {
        // Manual redirects, same rule as discovery: fetch's automatic
        // following strips Authorization cross-origin but NOT x-api-key or
        // provider custom headers, and 307/308 would re-POST the whole
        // conversation to the new host. Only same-origin 307/308 (method
        // and body preserved) are followed, at most twice; anything else
        // is refused before a key or the conversation can leave the origin
        // the person configured.
        const payload = JSON.stringify(this.body(provider, request, onDelta !== undefined));
        let target = this.endpoint(provider);
        for (let hop = 0; ; hop += 1) {
          res = await this.fetchImpl(target, {
            method: 'POST',
            headers,
            body: payload,
            signal: controller.signal,
            redirect: 'manual',
          });
          if (res.status < 300 || res.status >= 400) break;
          const location = res.headers.get('location');
          if (!location) {
            throw new ModelErrorClass('bad-response', 'The provider redirected without a destination.', false);
          }
          if (res.status !== 307 && res.status !== 308) {
            throw new ModelErrorClass(
              'bad-response',
              `The provider answered a chat POST with HTTP ${res.status}; refusing to follow it with credentials attached.`,
              false,
            );
          }
          if (hop >= 2) {
            throw new ModelErrorClass('bad-response', 'The provider redirected too many times.', false);
          }
          let next: URL;
          try { next = new URL(location, target); } catch {
            throw new ModelErrorClass('bad-response', 'The provider redirected to an invalid URL.', false);
          }
          if (next.origin !== new URL(target).origin) {
            throw new ModelErrorClass(
              'bad-response',
              'The provider redirected to another host; enter that host as the provider URL.',
              false,
            );
          }
          target = next.toString();
        }
      } catch (e) {
        if (e instanceof ModelErrorClass) throw e;
        throw classifyRequestError(e, provider, signal, timedOut)
          ?? new ModelErrorClass('network', `cannot reach ${provider.label}: ${describeError(e)}`, true);
      }

      if (!res.ok) {
        const secret = apiKey ?? (provider.credentialRef ? this.credentials.get(provider.credentialRef) : null);
        throw await this.mapHttpError(res, provider, request, signal, () => timedOut, secret);
      }

      if (onDelta) {
        const type = (res.headers.get('content-type') ?? '').toLowerCase();
        if (!type.includes('text/event-stream')) {
          // Compatible runtimes may ignore `stream` and send one ordinary JSON body.
          // Deliver it as a single delta rather than failing a working endpoint.
          const json = await this.readJson(res, provider, signal, () => timedOut);
          const parsed = provider.protocol === 'anthropic-messages'
            ? parseAnthropicResponse(json, provider, request, price)
            : parseOpenAiResponse(json, provider, request, price);
          emitDelta(onDelta, parsed.text);
          return parsed;
        }
        return await readChatStream({ res, provider, request, price, onDelta, signal, timedOut: () => timedOut });
      }

      const json = await this.readJson(res, provider, signal, () => timedOut);
      return provider.protocol === 'anthropic-messages'
        ? parseAnthropicResponse(json, provider, request, price)
        : parseOpenAiResponse(json, provider, request, price);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Reads a non-streamed body inside the request deadline.
   *
   * The deadline covers the body as well as the headers. A provider can send a 200
   * response and then stall forever halfway through the JSON payload.
   */
  private async readJson(
    res: Response,
    provider: ProviderConfig,
    signal: AbortSignal | undefined,
    timedOut: () => boolean,
  ): Promise<unknown> {
    try {
      return await res.json();
    } catch (e) {
      throw classifyRequestError(e, provider, signal, timedOut())
        ?? new ModelErrorClass('bad-response', `provider returned non-JSON: ${describeError(e)}`, false);
    }
  }

  private async mapHttpError(
    res: Response,
    provider: ProviderConfig,
    request: ChatRequest,
    signal: AbortSignal | undefined,
    timedOut: () => boolean,
    secret: string | null = null,
  ): Promise<ModelErrorClass> {
    let detail = '';
    try {
      const text = await readBoundedErrorBody(res, MAX_HTTP_ERROR_BODY_BYTES);
      // Provider error bodies sometimes echo the request back — including the key
      // that was just sent. Scrub before truncating so a secret straddling the cut
      // is not preserved in halves, then keep a short diagnostic excerpt.
      detail = redactSecrets(text, secret ? [secret] : []).slice(0, 300);
    } catch (e) {
      // Reading an error body is part of the same deadline. Do not turn a stalled
      // error response into an auth/network error with a misleading status.
      throw classifyRequestError(e, provider, signal, timedOut())
        ?? new ModelErrorClass('bad-response', `provider returned an unreadable error response: ${describeError(e)}`, false);
    }
    const suffix = detail ? `: ${detail}` : '';
    if (res.status === 401 || res.status === 403) {
      return new ModelErrorClass('auth', `${provider.label} rejected the credential (HTTP ${res.status})${suffix}`, false);
    }
    if (res.status === 429) {
      // The provider's own deadline, when it named one. This is the difference between
      // "retryable" and "retry at this moment": without it every 429 looked like a
      // hiccup worth re-asking in 250 ms, which is how one exhausted quota became three
      // refusals and a round that failed anyway.
      const at = this.clock();
      const window = parseRateLimitWindow(res.headers, at);
      if (window) this.noteRateLimit(provider, request.model, res.status, window);
      const stated = window ? Math.max(0, window.until - at) : null;
      const when = stated === null ? '' : `, retry in ${Math.max(1, Math.round(stated / 1000))}s`;
      return new ModelErrorClass('rate-limit', `${provider.label} rate-limited the request (HTTP 429${when})${suffix}`, true, stated);
    }
    if (res.status >= 500) {
      return new ModelErrorClass('network', `${provider.label} failed (HTTP ${res.status})${suffix}`, true);
    }
    return new ModelErrorClass('bad-response', `${provider.label} rejected the request (HTTP ${res.status})${suffix}`, false);
  }
}

/**
 * Probes a provider without spending many tokens: asks for a short answer.
 *
 * `apiKey` is for testing a form draft that has not been saved: the key is used
 * for this one request and never written anywhere.
 */
export async function probeProvider(
  client: ChatClient,
  provider: ProviderConfig,
  model: string,
  price?: PriceEntry | null,
  apiKey?: string,
): Promise<{ ok: boolean; detail: string; latencyMs: number; priceKnown: boolean }> {
  // The client's clock, not Date.now(): the host injects one clock everywhere, and
  // the 429 window inside chat() is already measured with it. A frozen test clock
  // must give a latency consistent with the timestamps the same call reported.
  const now = (): number => client.clock();
  const started = now();
  try {
    const r = await client.chat(provider, {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 8,
    }, { maxRetries: 0, price, apiKey });
    const latencyMs = Math.max(0, now() - started);
    return {
      ok: true,
      detail: `${r.model} answered in ${latencyMs}ms`,
      latencyMs,
      priceKnown: price !== undefined ? price !== null : r.usage.costEstimated,
    };
  } catch (e) {
    const err = e as ModelErrorClass;
    return {
      ok: false,
      detail: `${err.code}: ${err.message}`,
      latencyMs: Math.max(0, now() - started),
      priceKnown: false,
    };
  }
}
