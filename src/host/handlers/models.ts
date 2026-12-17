// Model providers, models, credentials and agent bindings.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { ModelError, type WireProtocol } from '../../core/models/types.ts';
import { probeProvider } from '../../core/models/chat-client.ts';
import { discoverModels, normaliseBaseUrl, type DiscoveryProtocol } from '../../core/models/discovery.ts';
import { PROVIDER_PRESETS, isLoopback } from '../../core/models/registry.ts';
import type { ProviderConfig } from '../../core/models/types.ts';
import { HostError, type AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

/**
 * Turns a discovery failure into one line a person can act on.
 *
 * The message itself is safe to show: it comes from `discovery.ts`, never from a
 * response body verbatim beyond a trimmed provider message, and never includes the
 * key. The leading code keeps the failure distinguishable ("auth" vs "timeout").
 */
function describeDiscoveryError(error: unknown): string {
  if (error instanceof ModelError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export const modelHandlers: HandlerTable = {
  [IPC_CHANNELS.providerList]: (host) => {
    const h = host as AppHost;
    return {
      providers: h.registry.listProviders().map((p) => ({
        id: p.id,
        label: p.label,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        local: p.local,
        credentialRef: p.credentialRef,
        // A provider with no credential ref is keyless by design (a local runtime);
        // one WITH a ref reports whether that ref actually resolves right now.
        hasCredential: p.credentialRef ? h.credentials.get(p.credentialRef) !== null : true,
      })),
    };
  },

  [IPC_CHANNELS.providerAdd]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as {
      label: string; protocol: string; baseUrl: string;
      credentialRef?: string | null; local?: boolean;
    };
    const created = h.registry.addProvider({
      label: p.label,
      protocol: p.protocol as WireProtocol,
      baseUrl: p.baseUrl,
      credentialRef: p.credentialRef ?? null,
      local: p.local,
    });
    return { providerId: created.id };
  },

  [IPC_CHANNELS.providerRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId: Identifier };
    // Read the ref before the row goes away: the credential outlives the provider
    // otherwise, and with a persistent store that leaves a live API key sealed on
    // disk for an endpoint nobody can see any more.
    const ref = h.registry.providers.get(p.providerId)?.credentialRef ?? null;
    for (const [agentId, b] of h.bindings) {
      if (b.providerId === p.providerId) {
        h.bindings.delete(agentId);
      } else if (b.fallback?.providerId === p.providerId) {
        // Keep the agent's primary; only the now-dangling second choice goes.
        h.bindings.set(agentId, { providerId: b.providerId, model: b.model });
      }
    }
    const removed = h.registry.removeProvider(p.providerId);
    const releasedRef = ref ? h.releaseCredentialIfUnused(ref) : null;
    return { removed, releasedCredentialRef: releasedRef };
  },

  [IPC_CHANNELS.providerTest]: async (host, payload) => {
    const h = host as AppHost;
    const p = payload as {
      providerId?: Identifier;
      model: string;
      baseUrl?: string;
      apiKey?: string;
      credentialRef?: string | null;
      protocol?: string;
    };
    const model = (p.model ?? '').trim();
    if (!model) {
      return { ok: false, detail: 'configuration: Model id is required.', latencyMs: 0, priceKnown: false };
    }
    // A saved provider tests through exactly the same path as a real turn: its
    // stored key is resolved by the client and never crosses the renderer again.
    if (p.providerId) {
      const provider = h.registry.getProvider(p.providerId);
      return probeProvider(h.chatClient, provider, model);
    }
    // Draft test: URL + key typed into the add form, nothing saved. The URL goes
    // through the same policy as discovery and registry writes, so the test can
    // never reach an endpoint that saving would refuse.
    let baseUrl: string;
    try {
      baseUrl = normaliseBaseUrl(p.baseUrl ?? '');
    } catch (error) {
      const detail = describeDiscoveryError(error);
      return { ok: false, detail, latencyMs: 0, priceKnown: false };
    }
    const local = isLoopback(baseUrl);
    let apiKey = (p.apiKey ?? '').trim() || undefined;
    if (!apiKey && p.credentialRef) apiKey = h.credentials.get(p.credentialRef) ?? undefined;
    if (!apiKey && !local) {
      return { ok: false, detail: 'no-credential: A key is required to test this provider.', latencyMs: 0, priceKnown: false };
    }
    const provider: ProviderConfig = {
      id: 'draft',
      label: new URL(baseUrl).hostname || 'draft',
      protocol: p.protocol === 'anthropic-messages' ? 'anthropic-messages' : 'openai-chat',
      baseUrl,
      credentialRef: null,
      headers: {},
      // A form test is interactive: answer within a few seconds rather than
      // holding a spinner for a provider's full turn timeout.
      timeoutMs: 20_000,
      local,
      createdAt: 0,
    };
    return probeProvider(h.chatClient, provider, model, undefined, apiKey);
  },

  [IPC_CHANNELS.modelList]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId?: Identifier } | undefined;
    return {
      models: h.registry.listModels(p?.providerId).map((m) => ({
        providerId: m.providerId,
        model: m.model,
        label: m.label,
        priceLabel: h.registry.describe(m),
        contextWindow: m.contextWindow,
      })),
    };
  },

  /**
   * The windows a provider said it is still in.
   *
   * Read-only, and deliberately its own channel rather than a field on the provider
   * list: a provider is configuration a person edits, a window is something that
   * happened a minute ago. Mixing the two would make the settings page a live view and
   * the save path a source of truth about the past.
   */
  [IPC_CHANNELS.modelRateWindows]: (host) => {
    const h = host as AppHost;
    const at = h.clock();
    return { windows: h.rateWindows.list(at), at };
  },

  [IPC_CHANNELS.modelAdd]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId: Identifier; model: string; label?: string };
    const info = h.registry.addModel({ providerId: p.providerId, model: p.model, label: p.label });
    return { providerId: info.providerId, model: info.model };
  },

  [IPC_CHANNELS.modelRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId: Identifier; model: string };
    const removed = h.registry.removeModel(p.providerId, p.model);
    if (removed) {
      // A binding that outlives its model looks configured but fails every turn.
      // Drop the primary binding, or just the fallback when that is the one gone.
      for (const [agentId, b] of h.bindings) {
        if (b.providerId === p.providerId && b.model === p.model) {
          h.bindings.delete(agentId);
        } else if (b.fallback && b.fallback.providerId === p.providerId && b.fallback.model === p.model) {
          h.bindings.set(agentId, { providerId: b.providerId, model: b.model });
        }
      }
    }
    return { removed };
  },

  [IPC_CHANNELS.modelDiscover]: async (host, payload) => {
    const h = host as AppHost;
    const p = payload as {
      baseUrl?: string; apiKey?: string; credentialRef?: string | null;
      providerId?: Identifier; protocol?: string;
    };
    // Discovering for an existing provider reuses its saved URL and key, so the
    // person can re-fetch a list later without retyping a secret we never show.
    const existing = p.providerId ? h.registry.getProvider(p.providerId) : null;
    let apiKey = p.apiKey;
    if (!apiKey && existing?.credentialRef) apiKey = h.credentials.get(existing.credentialRef) ?? undefined;
    if (!apiKey && p.credentialRef) apiKey = h.credentials.get(p.credentialRef) ?? undefined;
    const protocol = p.protocol === 'openai-chat' || p.protocol === 'anthropic-messages'
      ? (p.protocol as DiscoveryProtocol)
      : existing
        ? existing.protocol
        : 'auto';
    // The key travels in the request body over the loopback API, exactly the way
    // `credential.set` does. It is not persisted here: this handler only lists ids.
    //
    // Failures come back as values, not throws. The local API reduces any thrown
    // error to a fixed "request failed", so a wrong key would look identical to a
    // malformed request; the person needs to see which one it was.
    try {
      const result = await discoverModels(
        { baseUrl: p.baseUrl ?? existing?.baseUrl ?? '', apiKey, protocol },
        { fetchImpl: h.fetchImpl },
      );
      return { ok: true, models: result.models, protocol: result.protocol, detail: '' };
    } catch (error) {
      const detail = describeDiscoveryError(error);
      return { ok: false, models: [], protocol: '', detail };
    }
  },

  [IPC_CHANNELS.credentialStatus]: (host) => {
    const h = host as AppHost;
    return { refs: h.credentials.list(), persistent: h.credentials.persistent === true };
  },

  [IPC_CHANNELS.credentialSet]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { ref: string; secret: string };
    h.credentials.set(p.ref, p.secret);
    // Never echo the secret back, not even a prefix.
    return { ok: true, persistent: h.credentials.persistent === true };
  },

  [IPC_CHANNELS.credentialClear]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { ref: string };
    h.credentials.remove(p.ref);
    return { ok: true, persistent: h.credentials.persistent === true };
  },

  [IPC_CHANNELS.agentBindModel]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { agentId: Identifier; providerId: Identifier | null; model: string | null };
    if (p.providerId === null || p.model === null) {
      h.bindings.delete(p.agentId);
    } else {
      // Throws when the model is not registered, so a binding cannot point at nothing.
      h.registry.getModel(p.providerId, p.model);
      // Changing the primary keeps a distinct fallback: it is a separate choice,
      // not part of the primary. A fallback equal to the new primary is dropped.
      const existing = h.bindings.get(p.agentId);
      const fallback = existing?.fallback
        && !(existing.fallback.providerId === p.providerId && existing.fallback.model === p.model)
        ? existing.fallback
        : null;
      h.bindings.set(p.agentId, {
        providerId: p.providerId,
        model: p.model,
        ...(fallback ? { fallback } : {}),
      });
    }
    return { agentId: p.agentId, providerId: p.providerId, model: p.model };
  },

  [IPC_CHANNELS.agentBindFallback]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { agentId: Identifier; providerId: Identifier | null; model: string | null };
    const current = h.bindings.get(p.agentId);
    // A fallback without a primary has nothing to fall back from.
    if (!current) throw new HostError('bind a primary model before choosing a fallback');
    if (p.providerId === null || p.model === null) {
      h.bindings.set(p.agentId, { providerId: current.providerId, model: current.model });
    } else {
      h.registry.getModel(p.providerId, p.model);
      if (p.providerId === current.providerId && p.model === current.model) {
        throw new HostError('the fallback must be a different model from the primary');
      }
      h.bindings.set(p.agentId, {
        providerId: current.providerId,
        model: current.model,
        fallback: { providerId: p.providerId, model: p.model },
      });
    }
    return { agentId: p.agentId, providerId: p.providerId, model: p.model };
  },

  [IPC_CHANNELS.agentBindings]: (host) => {
    const h = host as AppHost;
    return { bindings: Object.fromEntries(h.bindings) };
  },

  [IPC_CHANNELS.modelPresets]: () => ({ presets: PROVIDER_PRESETS }),
};
