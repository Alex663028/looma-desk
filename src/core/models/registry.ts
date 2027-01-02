// Provider and model registry. Holds configuration only — never secrets.
import type { Identifier } from '../../contracts/domain.ts';
import type { ModelInfo, ProviderConfig, WireProtocol } from './types.ts';
import { ModelError } from './types.ts';
import { describePrice, fromInfo, lookupPrice, priceForModel } from './pricing.ts';

export interface NewProviderInput {
  label: string;
  protocol: WireProtocol;
  baseUrl: string;
  credentialRef?: string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  local?: boolean;
}

// Endpoint shapes users are most likely to want. Values are defaults, not policy.
export const PROVIDER_PRESETS: { id: string; label: string; protocol: WireProtocol; baseUrl: string; local: boolean; hint: string }[] = [
  { id: 'openai', label: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com/v1', local: false, hint: 'sk-…' },
  { id: 'anthropic', label: 'Anthropic', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1', local: false, hint: 'sk-ant-…' },
  { id: 'deepseek', label: 'DeepSeek', protocol: 'openai-chat', baseUrl: 'https://api.deepseek.com/v1', local: false, hint: 'sk-…' },
  { id: 'moonshot', label: 'Moonshot / Kimi', protocol: 'openai-chat', baseUrl: 'https://api.moonshot.cn/v1', local: false, hint: 'sk-…' },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', local: false, hint: 'sk-or-…' },
  { id: 'ollama', label: 'Ollama (local)', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', local: true, hint: 'not required' },
  { id: 'lmstudio', label: 'LM Studio (local)', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1234/v1', local: true, hint: 'not required' },
];

export class RegistryError extends Error {}

/**
 * Parses and canonicalises a provider base URL.
 *
 * The old check was a regex on the raw string and a pair of `.replace` calls. Two
 * spellings of the same endpoint (`HTTPS://API.example.com:443/v1/` and
 * `https://api.example.com/v1`) were stored as different providers, and the loopback
 * exception was decided on the unparsed text. Going through `URL` fixes both, trims
 * default ports, resolves `..` segments, rejects embedded credentials and refuses a
 * query/fragment that would be silently lost when `/chat/completions` is appended.
 */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RegistryError('Provider baseUrl must be an http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RegistryError('Provider baseUrl must be an http(s) URL');
  }
  if (url.username || url.password) {
    throw new RegistryError('Provider baseUrl must not contain credentials; store a key instead');
  }
  if (url.search || url.hash) {
    throw new RegistryError('Provider baseUrl must not contain a query or fragment');
  }
  if (!url.hostname) throw new RegistryError('Provider baseUrl must name a host');
  let pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (pathname === '/') pathname = '';
  return `${url.protocol}//${url.host}${pathname}`;
}

export class ModelRegistry {
  providers = new Map<Identifier, ProviderConfig>();
  models = new Map<Identifier, ModelInfo>();
  clock: () => number;
  /** Monotonic provider sequence. Derived from `providers.size`, a removal let a
   *  new provider reuse the id of the provider that survived it. */
  private providerSeq = 0;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  addProvider(input: NewProviderInput): ProviderConfig {
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label) throw new RegistryError('Provider label is required');
    if (input.protocol !== 'openai-chat' && input.protocol !== 'anthropic-messages') {
      throw new RegistryError(`Unsupported protocol: ${String(input.protocol)}`);
    }
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    // A bearer token over plain HTTP on a non-loopback host is readable by anything
    // on the path. Loopback is the documented exception (Ollama, LM Studio, vLLM).
    const loopback = isLoopback(baseUrl);
    if (!baseUrl.startsWith('https://') && !loopback) {
      throw new RegistryError('A remote provider must use https; http is only allowed for a loopback endpoint');
    }
    if (input.local === false && input.protocol === 'openai-chat' && !input.credentialRef) {
      // Allowed: some gateways authenticate by header instead. Not an error.
    }
    this.providerSeq += 1;
    const provider: ProviderConfig = {
      id: `prov-${this.clock().toString(36)}-${this.providerSeq}`,
      label,
      protocol: input.protocol,
      baseUrl,
      credentialRef: input.credentialRef ?? null,
      headers: input.headers ?? {},
      timeoutMs: input.timeoutMs ?? 60_000,
      local: input.local ?? loopback,
      createdAt: this.clock(),
    };
    this.providers.set(provider.id, provider);
    return provider;
  }

  getProvider(id: Identifier): ProviderConfig {
    const p = this.providers.get(id);
    if (!p) throw new RegistryError(`Unknown provider: ${id}`);
    return p;
  }

  /**
   * Moves a provider to a different credential reference.
   *
   * A provider's credential belongs to that endpoint. Sharing one reference between
   * two providers means whichever key was written last is sent to both, so the host
   * refuses that at admission and uses this method only for migrating legacy rows.
   */
  setCredentialRef(id: Identifier, credentialRef: string | null): ProviderConfig {
    const provider = this.getProvider(id);
    const next = { ...provider, credentialRef };
    this.providers.set(id, next);
    return next;
  }

  listProviders(): ProviderConfig[] {
    return [...this.providers.values()];
  }

  removeProvider(id: Identifier): boolean {
    for (const [mid, m] of this.models) if (m.providerId === id) this.models.delete(mid);
    return this.providers.delete(id);
  }

  addModel(input: {
    providerId: Identifier;
    model: string;
    label?: string;
    contextWindow?: number | null;
    maxOutputTokens?: number | null;
    overridePrice?: { input: number; output: number } | null;
  }): ModelInfo {
    this.getProvider(input.providerId);
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (!model) throw new RegistryError('Model id is required');
    const price = input.overridePrice ?? null;
    if (price) {
      const valid = Number.isFinite(price.input) && Number.isFinite(price.output)
        && price.input >= 0 && price.output >= 0;
      if (!valid) throw new RegistryError('overridePrice must have non-negative finite input and output rates');
    }
    const info: ModelInfo = {
      providerId: input.providerId,
      model,
      label: input.label?.trim() || model,
      contextWindow: input.contextWindow ?? null,
      maxOutputTokens: input.maxOutputTokens ?? null,
      inputPricePerMTok: price ? price.input : (lookupPrice(model)?.input ?? null),
      outputPricePerMTok: price ? price.output : (lookupPrice(model)?.output ?? null),
    };
    this.models.set(this.modelKey(input.providerId, model), info);
    return info;
  }

  getModel(providerId: Identifier, model: string): ModelInfo {
    const m = this.models.get(this.modelKey(providerId, model));
    if (!m) throw new RegistryError(`Unknown model ${model} on provider ${providerId}`);
    return m;
  }

  findModel(providerId: Identifier, model: string): ModelInfo | null {
    return this.models.get(this.modelKey(providerId, model)) ?? null;
  }

  listModels(providerId?: Identifier): ModelInfo[] {
    const all = [...this.models.values()];
    return providerId ? all.filter((m) => m.providerId === providerId) : all;
  }

  removeModel(providerId: Identifier, model: string): boolean {
    return this.models.delete(this.modelKey(providerId, model));
  }

  /** Human-readable summary used by the UI list. */
  describe(info: ModelInfo): string {
    const parts: string[] = [];
    const provider = this.providers.get(info.providerId);
    if (provider) parts.push(provider.label);
    if (info.contextWindow) parts.push(`${Math.round(info.contextWindow / 1000)}k ctx`);
    parts.push(describePrice(
      info.model,
      provider ? priceForModel(info.model, provider, info) : (fromInfo(info) ?? lookupPrice(info.model)),
    ));
    return parts.join(' · ');
  }

  export(): { providers: ProviderConfig[]; models: ModelInfo[] } {
    return { providers: this.listProviders(), models: this.listModels() };
  }

  restore(data: { providers?: ProviderConfig[]; models?: ModelInfo[] }): void {
    this.providers.clear();
    this.models.clear();
    for (const p of data.providers ?? []) this.providers.set(p.id, p);
    for (const m of data.models ?? []) this.models.set(this.modelKey(m.providerId, m.model), m);
    // Restored ids already carry sequence numbers. Re-seed the sequence from them:
    // without this, a fresh instance starts at 0 and the first provider added after
    // restore reuses the id of a provider that survived, silently replacing it.
    for (const p of data.providers ?? []) {
      const match = /^prov-.*-(\d+)$/.exec(String(p.id));
      if (match) this.providerSeq = Math.max(this.providerSeq, Number(match[1]));
    }
  }

  private modelKey(providerId: Identifier, model: string): string {
    return `${providerId}::${model}`;
  }
}

export function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    throw new ModelError('bad-response', `invalid URL: ${url}`);
  }
}
