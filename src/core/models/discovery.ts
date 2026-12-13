import { ModelError } from './types.ts';
import type { WireProtocol } from './types.ts';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_MODELS = 500;
const MAX_MODEL_ID_LENGTH = 200;
/** A model list is a few kilobytes; anything past this is not a listing. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 2;

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export type DiscoveryProtocol = WireProtocol | 'auto';

export interface DiscoveryInput {
  /** Explicit protocol when the user picked one; `auto` probes both dialects. */
  protocol?: DiscoveryProtocol;
  baseUrl: string;
  /** The key the user just typed. Used for this request only, never stored. */
  apiKey?: string;
}

export interface DiscoveryOptions {
  signal?: AbortSignal;
  /** Injectable for tests and for the host to share one fetch implementation. */
  fetchImpl?: typeof fetch;
  /** Per-request deadline; defaults to ten seconds. */
  timeoutMs?: number;
}

export interface DiscoveryResult {
  protocol: WireProtocol;
  models: string[];
}

interface Candidate {
  protocol: WireProtocol;
  models: string[];
}

/**
 * List the models a provider publishes, using the URL + key the user typed.
 *
 * The request goes straight from the host process to the provider: the key is
 * never persisted first, never echoed, and never handed back to the renderer.
 * OpenAI-style vendors answer `GET {baseUrl}/models` with `{ data: [{ id }] }`;
 * Anthropic answers the same path with `x-api-key` + a version header.
 */
export async function discoverModels(
  input: DiscoveryInput,
  options: DiscoveryOptions = {},
): Promise<DiscoveryResult> {
  const baseUrl = normaliseBaseUrl(input.baseUrl);
  const apiKey = (input.apiKey ?? '').trim();
  const loopback = isLoopbackUrl(baseUrl);
  if (!apiKey && !loopback) {
    throw new ModelError('no-credential', 'A key is required to fetch the model list.');
  }
  const protocol = input.protocol ?? 'auto';
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) throw new ModelError('cancelled', 'The model list request was cancelled.');
    options.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    if (protocol !== 'auto') {
      const candidate = await fetchListing(baseUrl, protocol, apiKey, controller.signal, options.fetchImpl);
      return { protocol, models: candidate.models };
    }
    // `auto`: try the OpenAI dialect first. Anthropic refuses a Bearer token
    // with 401, so only retry the other dialect when the answer was a refusal
    // rather than a transport failure. A listing answered by the wrong dialect
    // is still a real listing; prefer whichever one produced model ids.
    let openai: Candidate | null = null;
    let openaiError: unknown = null;
    try {
      openai = await fetchListing(baseUrl, 'openai-chat', apiKey, controller.signal, options.fetchImpl);
    } catch (error) {
      openaiError = error;
      if (!isCategoricalRefusal(error) || controller.signal.aborted) throw error;
    }
    if (openai) return { protocol: 'openai-chat', models: openai.models };
    try {
      const anthropic = await fetchListing(baseUrl, 'anthropic-messages', apiKey, controller.signal, options.fetchImpl);
      return { protocol: 'anthropic-messages', models: anthropic.models };
    } catch (error) {
      if (isCategoricalRefusal(error)) throw openaiError ?? error;
      throw error;
    }
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

/** A refusal means the URL answered but rejected that dialect's credentials. */
function isCategoricalRefusal(error: unknown): boolean {
  return error instanceof ModelError && (error.code === 'auth' || error.code === 'bad-response');
}

async function fetchListing(
  baseUrl: string,
  protocol: WireProtocol,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Candidate> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (protocol === 'anthropic-messages') {
    if (apiKey) headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  let target = `${baseUrl}/models`;
  let response: Response;
  for (let hop = 0; ; hop += 1) {
    try {
      // Manual redirects, so a key can never ride an Authorization header to a
      // host the user did not type. Same-origin hops are followed; anything
      // else has to be entered as the provider URL itself.
      response = await fetchImpl(target, { method: 'GET', headers, signal, redirect: 'manual' });
    } catch (error) {
      if (signal.aborted) throw new ModelError('timeout', 'The provider did not answer in time.');
      throw mapNetworkError(error);
    }
    if (!isRedirect(response.status)) break;
    const location = response.headers.get('location');
    if (!location) throw new ModelError('bad-response', 'The provider redirected without a destination.');
    if (hop >= MAX_REDIRECTS) throw new ModelError('bad-response', 'The provider redirected too many times.');
    let next: URL;
    try {
      next = new URL(location, target);
    } catch {
      throw new ModelError('bad-response', 'The provider redirected to an invalid URL.');
    }
    if (next.origin !== new URL(target).origin) {
      throw new ModelError('bad-response', 'The provider redirected to another host; enter that host as the provider URL.');
    }
    target = next.toString();
  }
  if (!response.ok) throw await mapResponseError(response);
  let payload: unknown;
  try {
    payload = JSON.parse(await readBodyText(response));
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError('bad-response', 'The provider returned a response that is not JSON.');
  }
  const models = parseModelIds(payload);
  if (models.length === 0) {
    throw new ModelError('bad-response', 'The provider answered without any model ids.');
  }
  return { protocol, models };
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** Reads a response body, refusing anything too large to be a model listing. */
async function readBodyText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new ModelError('bad-response', 'The provider response is too large to be a model list.');
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ModelError('bad-response', 'The provider response is too large to be a model list.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/**
 * Accept the shapes vendors actually use:
 *   `{ data: [{ id }] }` (OpenAI, Anthropic, most compatible routers),
 *   `{ models: [...] }` (Ollama without OpenAI compatibility),
 *   a bare array of ids or `{ id }` objects.
 */
export function parseModelIds(payload: unknown): string[] {
  const entries = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : isRecord(payload) && Array.isArray(payload.models)
        ? payload.models
        : null;
  if (!entries) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (ids.length >= MAX_MODELS) break;
    const raw =
      typeof entry === 'string'
        ? entry
        // `id` is the OpenAI/compatible field; `name` is what Ollama's native
        // `/api/tags` and a few gateways return. Both are callable ids.
        : isRecord(entry) && typeof entry.id === 'string'
          ? entry.id
          : isRecord(entry) && typeof entry.name === 'string'
            ? entry.name
            : null;
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || id.length > MAX_MODEL_ID_LENGTH || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Validates and canonicalises a provider URL. Shared with the draft connection
 * test so a URL that discovery refuses cannot be reached by another door.
 */
export function normaliseBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ModelError('configuration', 'Enter a valid http(s) URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ModelError('configuration', 'Only http(s) URLs are supported.');
  }
  const loopback = LOCAL_HOSTNAMES.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !loopback) {
    throw new ModelError('configuration', 'Non-loopback providers must use https.');
  }
  if (parsed.username || parsed.password) {
    throw new ModelError('configuration', 'Put credentials in the key field, not the URL.');
  }
  if (parsed.search || parsed.hash) {
    throw new ModelError('configuration', 'The provider URL cannot carry a query or fragment.');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

function isLoopbackUrl(raw: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(raw).hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function mapResponseError(response: Response): Promise<ModelError> {
  const status = response.status;
  const detail = await readErrorDetail(response);
  if (status === 401 || status === 403) {
    return new ModelError('auth', detail || 'The provider rejected the key.');
  }
  if (status === 404) {
    return new ModelError('bad-response', detail || 'The provider has no model list at this URL.');
  }
  if (status === 429) {
    return new ModelError('rate-limit', detail || 'The provider is rate limiting requests.');
  }
  if (status >= 500) {
    return new ModelError('network', detail || `The provider failed with HTTP ${status}.`);
  }
  return new ModelError('bad-response', detail || `The provider answered HTTP ${status}.`);
}

async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const text = await readBodyText(response);
    if (!text) return null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
        return parsed.error.message.slice(0, 300);
      }
      if (isRecord(parsed) && typeof parsed.message === 'string') return parsed.message.slice(0, 300);
    } catch {
      // Not JSON; fall through to a short plain-text snippet.
    }
    return text.slice(0, 300);
  } catch {
    return null;
  }
}

function mapNetworkError(error: unknown): ModelError {
  const message = error instanceof Error ? error.message : String(error);
  if (/abort/i.test(message)) return new ModelError('timeout', 'The provider did not answer in time.');
  return new ModelError('network', `Could not reach the provider: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
