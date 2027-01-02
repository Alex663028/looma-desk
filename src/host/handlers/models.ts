// Model providers, models, credentials and agent bindings.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { ModelError, type WireProtocol } from '../../core/models/types.ts';
import { probeProvider } from '../../core/models/chat-client.ts';
import { discoverModels, normaliseBaseUrl, type DiscoveryProtocol } from '../../core/models/discovery.ts';
import { PROVIDER_PRESETS, isLoopback } from '../../core/models/registry.ts';
import type { ProviderConfig } from '../../core/models/types.ts';
import { ChannelPayloadError } from '../channel-policy.ts';
import { HostError, type AppHost } from '../app-host.ts';
import {
  fieldsOf, optionalBoolean, optionalNullableString, optionalString, requireString, requireText,
} from './fields.ts';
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

/**
 * Reads a (providerId, model) pair that names either a real target or nothing.
 *
 * Both fields are nullable on purpose: null/absent means "clear". One present and the
 * other absent is a caller mistake that used to reach `getModel(undefined, ...)`.
 */
function bindingTarget(p: Record<string, unknown>): { providerId: Identifier | null; model: string | null } {
  const providerId = optionalNullableString(p, 'providerId') ?? null;
  const model = optionalNullableString(p, 'model') ?? null;
  if ((providerId === null) !== (model === null)) {
    throw new ChannelPayloadError('"providerId" and "model" must both be set or both be null');
  }
  return { providerId, model };
}

/**
 * The only credential a draft test/discover may resolve by reference: a
 * pending draft ref (`provider-draft:…`) that no saved provider owns yet —
 * the key the person just typed into the add form and saved under a fresh
 * ref. A ref attached to a saved provider must never be paired with a
 * caller-chosen baseUrl: that turns the host into an oracle that decrypts a
 * stored key and sends it to an arbitrary endpoint. Saved providers are
 * tested/discovered by providerId, against their own stored URL only.
 */
function draftCredentialKey(host: AppHost, credentialRef: string | null): string | undefined {
  if (!credentialRef) return undefined;
  const attached = host.registry.listProviders().some((p) => p.credentialRef === credentialRef);
  if (attached || !credentialRef.startsWith('provider-draft:')) return undefined;
  return host.credentials.get(credentialRef) ?? undefined;
}

/** The agent a binding belongs to; an unknown id would be a row nobody can see. */
function requireAgent(host: AppHost, p: Record<string, unknown>): Identifier {
  const agentId = requireText(p, 'agentId');
  if (!host.roster.get(agentId)) throw new HostError('Unknown agent');
  return agentId;
}

export const modelHandlers: HandlerTable = {
  [IPC_CHANNELS.providerList]: (host) => {
    const h = host;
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
    const h = host;
    const p = fieldsOf(payload);
    const label = requireString(p, 'label');
    const protocol = requireString(p, 'protocol');
    const baseUrl = requireString(p, 'baseUrl');
    const credentialRef = optionalNullableString(p, 'credentialRef');
    // One saved secret may belong to one provider only. The old renderer wrote every
    // provider to the same `default` reference; a second provider then reused the
    // first provider's key. Reject that at the host boundary, where every caller goes.
    if (credentialRef && h.registry.listProviders().some((provider) => provider.credentialRef === credentialRef)) {
      throw new ChannelPayloadError(
        'That credential is already attached to another provider; save a separate key for this provider',
      );
    }
    const local = optionalBoolean(p, 'local');
    const created = h.registry.addProvider({
      label,
      protocol: protocol as WireProtocol,
      baseUrl,
      ...(credentialRef !== undefined ? { credentialRef } : {}),
      ...(local !== undefined ? { local } : {}),
    });
    return { providerId: created.id };
  },

  [IPC_CHANNELS.providerRemove]: (host, payload) => {
    const h = host;
    const providerId = requireText(fieldsOf(payload), 'providerId');
    // Read the ref before the row goes away: the credential outlives the provider
    // otherwise, and with a persistent store that leaves a live API key sealed on
    // disk for an endpoint nobody can see any more.
    const ref = h.registry.providers.get(providerId)?.credentialRef ?? null;
    for (const [agentId, b] of h.bindings) {
      if (b.providerId === providerId) {
        h.bindings.delete(agentId);
      } else if (b.fallback?.providerId === providerId) {
        // Keep the agent's primary; only the now-dangling second choice goes.
        h.bindings.set(agentId, { providerId: b.providerId, model: b.model });
      }
    }
    const removed = h.registry.removeProvider(providerId);
    const releasedRef = ref ? h.releaseCredentialIfUnused(ref) : null;
    return { removed, releasedCredentialRef: releasedRef };
  },

  [IPC_CHANNELS.providerTest]: async (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const providerId = optionalString(p, 'providerId');
    const model = (optionalString(p, 'model') ?? '').trim();
    if (!model) {
      return { ok: false, detail: 'configuration: Model id is required.', latencyMs: 0, priceKnown: false };
    }
    // A saved provider tests through exactly the same path as a real turn: its
    // stored key is resolved by the client and never crosses the renderer again.
    if (providerId) {
      const provider = h.registry.getProvider(providerId);
      return probeProvider(h.chatClient, provider, model);
    }
    // Draft test: URL + key typed into the add form, nothing saved. The URL goes
    // through the same policy as discovery and registry writes, so the test can
    // never reach an endpoint that saving would refuse.
    let baseUrl: string;
    try {
      baseUrl = normaliseBaseUrl(optionalString(p, 'baseUrl') ?? '');
    } catch (error) {
      const detail = describeDiscoveryError(error);
      return { ok: false, detail, latencyMs: 0, priceKnown: false };
    }
    const local = isLoopback(baseUrl);
    const credentialRef = optionalNullableString(p, 'credentialRef') ?? null;
    let apiKey = (optionalString(p, 'apiKey') ?? '').trim() || undefined;
    if (!apiKey) apiKey = draftCredentialKey(h, credentialRef);
    if (!apiKey && !local) {
      return { ok: false, detail: 'no-credential: A key is required to test this provider.', latencyMs: 0, priceKnown: false };
    }
    const protocol = optionalString(p, 'protocol');
    const provider: ProviderConfig = {
      id: 'draft',
      label: new URL(baseUrl).hostname || 'draft',
      protocol: protocol === 'anthropic-messages' ? 'anthropic-messages' : 'openai-chat',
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
    const h = host;
    const providerId = optionalString(fieldsOf(payload), 'providerId');
    return {
      models: h.registry.listModels(providerId).map((m) => ({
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
    const h = host;
    const at = h.clock();
    return { windows: h.rateWindows.list(at), at };
  },

  [IPC_CHANNELS.modelAdd]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const providerId = requireText(p, 'providerId');
    const model = requireString(p, 'model');
    const label = optionalString(p, 'label');
    const info = h.registry.addModel({
      providerId,
      model,
      ...(label !== undefined ? { label } : {}),
    });
    // Configuring an API model is the intent to use it: bind every agent that
    // has no model yet (e.g. the seeded Hermes) instead of silently leaving
    // them on the offline mock until a second, easily missed binding step.
    const autoBound: Identifier[] = [];
    for (const agent of h.roster.list()) {
      if (!h.bindings.has(agent.id) && !h.plugins.adapterFor(agent.id)) {
        h.bindings.set(agent.id, { providerId: info.providerId, model: info.model });
        autoBound.push(agent.id);
      }
    }
    return { providerId: info.providerId, model: info.model, autoBound };
  },

  [IPC_CHANNELS.modelRemove]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const providerId = requireText(p, 'providerId');
    const model = requireString(p, 'model');
    const removed = h.registry.removeModel(providerId, model);
    if (removed) {
      // A binding that outlives its model looks configured but fails every turn.
      // Drop the primary binding, or just the fallback when that is the one gone.
      for (const [agentId, b] of h.bindings) {
        if (b.providerId === providerId && b.model === model) {
          h.bindings.delete(agentId);
        } else if (b.fallback && b.fallback.providerId === providerId && b.fallback.model === model) {
          h.bindings.set(agentId, { providerId: b.providerId, model: b.model });
        }
      }
    }
    return { removed };
  },

  [IPC_CHANNELS.modelDiscover]: async (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const providerId = optionalString(p, 'providerId');
    // Discovering for an existing provider reuses its saved URL and key, so the
    // person can re-fetch a list later without retyping a secret we never show.
    const existing = providerId ? h.registry.getProvider(providerId) : null;
    // A saved provider discovers against its own stored URL with its own key.
    // A caller-supplied baseUrl/credentialRef alongside providerId would pair
    // the stored key with an arbitrary endpoint, so both are refused rather
    // than silently ignored — the caller should know its request was not run.
    if (existing && (optionalString(p, 'baseUrl') || optionalNullableString(p, 'credentialRef'))) {
      return {
        ok: false, models: [], protocol: '',
        detail: 'configuration: a saved provider discovers against its stored URL; baseUrl/credentialRef overrides are refused',
      };
    }
    let apiKey = optionalString(p, 'apiKey');
    if (!apiKey && existing?.credentialRef) apiKey = h.credentials.get(existing.credentialRef) ?? undefined;
    const credentialRef = optionalNullableString(p, 'credentialRef') ?? null;
    if (!apiKey && !existing) apiKey = draftCredentialKey(h, credentialRef);
    const protocolInput = optionalString(p, 'protocol');
    const protocol = protocolInput === 'openai-chat' || protocolInput === 'anthropic-messages'
      ? (protocolInput as DiscoveryProtocol)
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
        { baseUrl: optionalString(p, 'baseUrl') ?? existing?.baseUrl ?? '', apiKey, protocol },
        { fetchImpl: h.fetchImpl },
      );
      return { ok: true, models: result.models, protocol: result.protocol, detail: '' };
    } catch (error) {
      const detail = describeDiscoveryError(error);
      return { ok: false, models: [], protocol: '', detail };
    }
  },

  [IPC_CHANNELS.credentialStatus]: (host) => {
    const h = host;
    return { refs: h.credentials.list(), persistent: h.credentials.persistent === true };
  },

  [IPC_CHANNELS.credentialSet]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const ref = requireText(p, 'ref');
    const secret = requireString(p, 'secret');
    h.credentials.set(ref, secret);
    // Never echo the secret back, not even a prefix.
    return { ok: true, persistent: h.credentials.persistent === true };
  },

  [IPC_CHANNELS.credentialClear]: (host, payload) => {
    const h = host;
    const ref = requireText(fieldsOf(payload), 'ref');
    h.credentials.remove(ref);
    return { ok: true, persistent: h.credentials.persistent === true };
  },

  [IPC_CHANNELS.agentBindModel]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const agentId = requireAgent(h, p);
    const { providerId, model } = bindingTarget(p);
    if (providerId === null || model === null) {
      h.bindings.delete(agentId);
    } else {
      // Throws when the model is not registered, so a binding cannot point at nothing.
      h.registry.getModel(providerId, model);
      // Changing the primary keeps a distinct fallback: it is a separate choice,
      // not part of the primary. A fallback equal to the new primary is dropped.
      const existing = h.bindings.get(agentId);
      const fallback = existing?.fallback
        && !(existing.fallback.providerId === providerId && existing.fallback.model === model)
        ? existing.fallback
        : null;
      h.bindings.set(agentId, {
        providerId,
        model,
        ...(fallback ? { fallback } : {}),
      });
    }
    return { agentId, providerId, model };
  },

  [IPC_CHANNELS.agentBindFallback]: (host, payload) => {
    const h = host;
    const p = fieldsOf(payload);
    const agentId = requireAgent(h, p);
    const { providerId, model } = bindingTarget(p);
    const current = h.bindings.get(agentId);
    // A fallback without a primary has nothing to fall back from.
    if (!current) throw new HostError('bind a primary model before choosing a fallback');
    if (providerId === null || model === null) {
      h.bindings.set(agentId, { providerId: current.providerId, model: current.model });
    } else {
      h.registry.getModel(providerId, model);
      if (providerId === current.providerId && model === current.model) {
        throw new HostError('the fallback must be a different model from the primary');
      }
      h.bindings.set(agentId, {
        providerId: current.providerId,
        model: current.model,
        fallback: { providerId, model },
      });
    }
    return { agentId, providerId, model };
  },

  [IPC_CHANNELS.agentBindings]: (host) => {
    const h = host;
    return { bindings: Object.fromEntries(h.bindings) };
  },

  [IPC_CHANNELS.modelPresets]: () => ({ presets: PROVIDER_PRESETS }),
};
