// Real model client. Speaks two wire protocols over `fetch`:
//   openai-chat        -> POST {baseUrl}/chat/completions
//   anthropic-messages -> POST {baseUrl}/messages
// Both are plain JSON over HTTP, so local runtimes (Ollama, LM Studio, vLLM) and
// hosted providers (OpenAI, DeepSeek, Moonshot, OpenRouter) work with one code path.
import { costOf, type PriceEntry } from './pricing.ts';
import { redactSecrets } from './credentials.ts';
import { estimateTokens } from '../util.ts';
import type { RateWindowSource } from '../../contracts/domain.ts';
import { parseRateLimitWindow } from './rate-headers.ts';
import type {
  ChatRequest, ChatResponse, ChatUsage, CredentialStore, ModelError, ProviderConfig,
} from './types.ts';
import { ModelError as ModelErrorClass } from './types.ts';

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
 * Upper bound on the answer text a single provider response may carry.
 *
 * `maxTokens` is a request, not a guarantee: a misbehaving or compromised endpoint can
 * stream chunks forever, and the old code accumulated every one into memory (and into
 * the UI's live view) until the process died. Two million characters is well beyond
 * any real turn while keeping the worst case bounded.
 */
export const MAX_RESPONSE_CHARS = 2_000_000;

/** Upper bound on an SSE event waiting for its blank-line terminator. */
const MAX_STREAM_BUFFER_CHARS = MAX_RESPONSE_CHARS * 2;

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
      return {
        model: request.model,
        max_tokens: request.maxTokens ?? 1024,
        ...(system ? { system } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.stop ? { stop_sequences: request.stop } : {}),
        ...streamed,
        messages: rest.map((m) => ({ role: m.role, content: m.content })),
      };
    }
    return {
      model: request.model,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.stop ? { stop: request.stop } : {}),
      ...streamed,
    };
  }

  async chat(provider: ProviderConfig, request: ChatRequest, options: CallOptions = {}): Promise<ChatResponse> {
    const maxRetries = options.maxRetries ?? 2;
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
        if (!(e instanceof ModelErrorClass) || !e.retryable || attempt === maxRetries || emitted) throw e;
        // The request body was sent, so its input tokens are the honest estimate of
        // what a retry costs on top of the eventual answer.
        abandonedInputTokens += this.estimateInputTokens(request);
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

  /** Rough input-token count for a request whose provider reported nothing. */
  private estimateInputTokens(request: ChatRequest): number {
    return request.messages.reduce((total, m) => total + 4 + estimateTokens(m.content), 0);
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
        res = await this.fetchImpl(this.endpoint(provider), {
          method: 'POST',
          headers,
          body: JSON.stringify(this.body(provider, request, onDelta !== undefined)),
          signal: controller.signal,
        });
      } catch (e) {
        throw this.requestError(e, provider, signal, timedOut)
          ?? new ModelErrorClass('network', `cannot reach ${provider.label}: ${describe(e)}`, true);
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
            ? this.parseAnthropic(json, provider, request, price)
            : this.parseOpenAi(json, provider, request, price);
          this.emitDelta(onDelta, parsed.text);
          return parsed;
        }
        return await this.readStream(res, provider, request, price, onDelta, signal, () => timedOut);
      }

      const json = await this.readJson(res, provider, signal, () => timedOut);
      return provider.protocol === 'anthropic-messages'
        ? this.parseAnthropic(json, provider, request, price)
        : this.parseOpenAi(json, provider, request, price);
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
      throw this.requestError(e, provider, signal, timedOut())
        ?? new ModelErrorClass('bad-response', `provider returned non-JSON: ${describe(e)}`, false);
    }
  }

  /** View callbacks are presentation-only; one that throws must not break a stream. */
  private emitDelta(onDelta: (delta: string) => void, delta: string): void {
    if (!delta) return;
    try {
      onDelta(delta);
    } catch {
      // ignored by design
    }
  }

  /**
   * Consumes an SSE answer and assembles the same ChatResponse a JSON body yields.
   *
   * Two dialects arrive here: OpenAI emits `choices[0].delta.content` chunks and a
   * `[DONE]` sentinel; Anthropic emits typed events, with text in
   * `content_block_delta`, output tokens in `message_delta` and the end in
   * `message_stop`. Both are normalised into text plus the existing usage estimate.
   */
  private async readStream(
    res: Response,
    provider: ProviderConfig,
    request: ChatRequest,
    price: PriceEntry | null | undefined,
    onDelta: (delta: string) => void,
    signal: AbortSignal | undefined,
    timedOut: () => boolean,
  ): Promise<ChatResponse> {
    if (!res.body) {
      throw new ModelErrorClass('bad-response', `${provider.label} returned an empty stream`, false);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let text = '';
    let finishReason: string | null = null;
    let model = request.model;
    let reportedIn: number | undefined;
    let reportedOut: number | undefined;

    const appendText = (delta: string): void => {
      if (text.length + delta.length > MAX_RESPONSE_CHARS) {
        throw new ModelErrorClass(
          'bad-response',
          `${provider.label} response exceeded ${MAX_RESPONSE_CHARS} characters`,
          false,
        );
      }
      text += delta;
      this.emitDelta(onDelta, delta);
    };

    const handleEvent = (raw: string): boolean => {
      let eventName = '';
      const data: string[] = [];
      for (const line of raw.split('\n')) {
        // `:` starts an SSE comment (providers send keep-alives this way).
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') eventName = value;
        else if (field === 'data') data.push(value);
      }
      const payload = data.join('\n').trim();
      if (!payload) return false;
      if (payload === '[DONE]') return true;
      let json: unknown;
      try {
        json = JSON.parse(payload);
      } catch {
        throw new ModelErrorClass('bad-response', `${provider.label} sent an unreadable stream event`, false);
      }
      const j = json as {
        type?: string;
        model?: string;
        error?: { message?: string };
        message?: { model?: string; usage?: { input_tokens?: number; output_tokens?: number } };
        delta?: { type?: string; text?: string; stop_reason?: string };
        usage?: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
        choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
      };
      if (j?.error?.message) {
        throw new ModelErrorClass('bad-response', `${provider.label}: ${j.error.message}`, false);
      }
      if (provider.protocol === 'anthropic-messages') {
        const type = j.type ?? eventName;
        if (type === 'message_start') {
          if (j.message?.model) model = j.message.model;
          if (typeof j.message?.usage?.input_tokens === 'number') reportedIn = j.message.usage.input_tokens;
        } else if (type === 'content_block_delta') {
          if (j.delta?.type === 'text_delta' && typeof j.delta.text === 'string') {
            appendText(j.delta.text);
          }
        } else if (type === 'message_delta') {
          if (j.delta?.stop_reason) finishReason = j.delta.stop_reason;
          if (typeof j.usage?.output_tokens === 'number') reportedOut = j.usage.output_tokens;
        } else if (type === 'message_stop') {
          return true;
        } else if (type === 'error') {
          throw new ModelErrorClass('bad-response', `${provider.label}: ${j.error?.message ?? 'stream error'}`, false);
        }
        return false;
      }
      if (j.model) model = j.model;
      const choice = j.choices?.[0];
      const delta = choice?.delta?.content;
      if (typeof delta === 'string' && delta) appendText(delta);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (typeof j.usage?.prompt_tokens === 'number') reportedIn = j.usage.prompt_tokens;
      if (typeof j.usage?.completion_tokens === 'number') reportedOut = j.usage.completion_tokens;
      return false;
    };

    let ended = false;
    try {
      while (!ended) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
        let split = pending.indexOf('\n\n');
        while (split !== -1) {
          const raw = pending.slice(0, split);
          pending = pending.slice(split + 2);
          if (handleEvent(raw)) {
            ended = true;
            break;
          }
          split = pending.indexOf('\n\n');
        }
        if (!ended && pending.length > MAX_STREAM_BUFFER_CHARS) {
          throw new ModelErrorClass('bad-response', `${provider.label} sent an oversized stream event`, false);
        }
      }
      if (!ended) {
        pending += decoder.decode();
        if (pending.length > MAX_STREAM_BUFFER_CHARS) {
          throw new ModelErrorClass('bad-response', `${provider.label} sent an oversized stream event`, false);
        }
        if (pending.trim()) handleEvent(pending);
      }
    } catch (e) {
      if (e instanceof ModelErrorClass) throw e;
      throw this.requestError(e, provider, signal, timedOut())
        ?? new ModelErrorClass('network', `stream from ${provider.label} failed: ${describe(e)}`, false);
    } finally {
      try {
        await reader.cancel();
      } catch {
        // already closed
      }
    }

    if (!text) {
      throw new ModelErrorClass('bad-response', `${provider.label} returned no text content`, false);
    }
    return {
      text,
      usage: this.usageFrom(provider, model, price, request, text, reportedIn, reportedOut),
      finishReason,
      model,
    };
  }

  /** Classifies aborts consistently for headers, bodies and retry delays. */
  private requestError(
    error: unknown,
    provider: ProviderConfig,
    signal: AbortSignal | undefined,
    timedOut: boolean,
  ): ModelErrorClass | null {
    if (signal?.aborted) return new ModelErrorClass('cancelled', 'request cancelled', false);
    const name = (error as { name?: string } | null)?.name;
    if (timedOut || name === 'AbortError' || name === 'TimeoutError') {
      return new ModelErrorClass('timeout', `provider did not answer within ${provider.timeoutMs}ms`, true);
    }
    return null;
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
      throw this.requestError(e, provider, signal, timedOut())
        ?? new ModelErrorClass('bad-response', `provider returned an unreadable error response: ${describe(e)}`, false);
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

  private usageOf(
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
  private usageFrom(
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
    const tokensIn = measuredIn ? reportedIn : this.estimateInputTokens(request);
    const tokensOut = measuredOut ? reportedOut : 4 + estimateTokens(text);
    const usage = this.usageOf(provider, model, tokensIn, tokensOut, price);
    if (!measuredIn || !measuredOut) usage.costEstimated = true;
    return usage;
  }

  private parseOpenAi(
    json: unknown,
    provider: ProviderConfig,
    request: ChatRequest,
    price?: PriceEntry | null,
  ): ChatResponse {
    const j = json as {
      choices?: { message?: { content?: string | null }; finish_reason?: string }[];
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
    if (!text) throw new ModelErrorClass('bad-response', `${provider.label} returned an empty message`, false);
    if (text.length > MAX_RESPONSE_CHARS) {
      throw new ModelErrorClass(
        'bad-response',
        `${provider.label} response exceeded ${MAX_RESPONSE_CHARS} characters`,
        false,
      );
    }
    return {
      text,
      usage: this.usageFrom(
        provider, j.model ?? request.model, price, request, text,
        j.usage?.prompt_tokens, j.usage?.completion_tokens,
      ),
      finishReason: choice.finish_reason ?? null,
      model: j.model ?? request.model,
    };
  }

  private parseAnthropic(
    json: unknown,
    provider: ProviderConfig,
    request: ChatRequest,
    price?: PriceEntry | null,
  ): ChatResponse {
    const j = json as {
      content?: { type: string; text?: string }[];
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
    if (!text) throw new ModelErrorClass('bad-response', `${provider.label} returned no text content`, false);
    if (text.length > MAX_RESPONSE_CHARS) {
      throw new ModelErrorClass(
        'bad-response',
        `${provider.label} response exceeded ${MAX_RESPONSE_CHARS} characters`,
        false,
      );
    }
    return {
      text,
      usage: this.usageFrom(
        provider, j.model ?? request.model, price, request, text,
        j.usage?.input_tokens, j.usage?.output_tokens,
      ),
      finishReason: j.stop_reason ?? null,
      model: j.model ?? request.model,
    };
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
  const started = Date.now();
  try {
    const r = await client.chat(provider, {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 8,
    }, { maxRetries: 0, price, apiKey });
    return {
      ok: true,
      detail: `${r.model} answered in ${Date.now() - started}ms`,
      latencyMs: Date.now() - started,
      priceKnown: price !== undefined ? price !== null : r.usage.costEstimated,
    };
  } catch (e) {
    const err = e as ModelErrorClass;
    return { ok: false, detail: `${err.code}: ${err.message}`, latencyMs: Date.now() - started, priceKnown: false };
  }
}

/**
 * Detaches a deadline timer from the event loop's liveness.
 *
 * Node keeps the process alive while a ref'd timer is pending. Every timer in this
 * file is a deadline for work that is already in flight, so none of them should
 * decide when the process exits: if the work is abandoned, the timer must not keep
 * the whole app (or the whole test run) waiting out its full duration.
 */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer.unref === 'function') timer.unref();
}

function describe(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: { code?: string } }).cause;
    return cause?.code ?? e.message;
  }
  return String(e);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ModelErrorClass('cancelled', 'request cancelled', false));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new ModelErrorClass('cancelled', 'request cancelled', false));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    // A retry delay is also a deadline, not work: an abandoned call must not hold
    // the process open for the entire backoff.
    unrefTimer(timer);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
