// SSE assembly and transport helpers for the model client.
//
// Two stream dialects arrive here: OpenAI emits `choices[0].delta.content` chunks
// and a `[DONE]` sentinel; Anthropic emits typed events, with text in
// `content_block_delta`, output tokens in `message_delta` and the end in
// `message_stop`. Both are normalised into text plus the existing usage estimate.
import type { ChatRequest, ChatResponse, ProviderConfig } from './types.ts';
import { ModelError as ModelErrorClass } from './types.ts';
import type { PriceEntry } from './pricing.ts';
import { MAX_RESPONSE_CHARS, usageFrom } from './chat-response.ts';

/** Upper bound on an SSE event waiting for its blank-line terminator. */
const MAX_STREAM_BUFFER_CHARS = MAX_RESPONSE_CHARS * 2;

/** View callbacks are presentation-only; one that throws must not break a stream. */
export function emitDelta(onDelta: (delta: string) => void, delta: string): void {
  if (!delta) return;
  try {
    onDelta(delta);
  } catch {
    // ignored by design
  }
}

/**
 * Classifies aborts consistently for headers, bodies and retry delays.
 *
 * Null means "not an abort": the caller supplies its own failure classification.
 */
export function classifyRequestError(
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

/**
 * Detaches a deadline timer from the event loop's liveness.
 *
 * Node keeps the process alive while a ref'd timer is pending. Every timer in the
 * model client is a deadline for work that is already in flight, so none of them
 * should decide when the process exits: if the work is abandoned, the timer must
 * not keep the whole app (or the whole test run) waiting out its full duration.
 */
export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer.unref === 'function') timer.unref();
}

export function describeError(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: { code?: string } }).cause;
    return cause?.code ?? e.message;
  }
  return String(e);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export interface StreamReadArgs {
  res: Response;
  provider: ProviderConfig;
  request: ChatRequest;
  price: PriceEntry | null | undefined;
  onDelta: (delta: string) => void;
  signal: AbortSignal | undefined;
  timedOut: () => boolean;
}

/** Consumes an SSE answer and assembles the same ChatResponse a JSON body yields. */
export async function readChatStream(args: StreamReadArgs): Promise<ChatResponse> {
  const { res, provider, request, price, onDelta, signal, timedOut } = args;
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
    emitDelta(onDelta, delta);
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
    throw classifyRequestError(e, provider, signal, timedOut())
      ?? new ModelErrorClass('network', `stream from ${provider.label} failed: ${describeError(e)}`, false);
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
    usage: usageFrom(provider, model, price, request, text, reportedIn, reportedOut),
    finishReason,
    model,
  };
}
