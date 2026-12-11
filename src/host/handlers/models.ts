// Model providers, models, credentials and agent bindings.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import type { WireProtocol } from '../../core/models/types.ts';
import { probeProvider } from '../../core/models/chat-client.ts';
import { PROVIDER_PRESETS } from '../../core/models/registry.ts';
import type { AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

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
    for (const [agentId, b] of h.bindings) if (b.providerId === p.providerId) h.bindings.delete(agentId);
    const removed = h.registry.removeProvider(p.providerId);
    const releasedRef = ref ? h.releaseCredentialIfUnused(ref) : null;
    return { removed, releasedCredentialRef: releasedRef };
  },

  [IPC_CHANNELS.providerTest]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId: Identifier; model: string };
    const provider = h.registry.getProvider(p.providerId);
    return probeProvider(h.chatClient, provider, p.model);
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

  [IPC_CHANNELS.modelAdd]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId: Identifier; model: string; label?: string };
    const info = h.registry.addModel({ providerId: p.providerId, model: p.model, label: p.label });
    return { providerId: info.providerId, model: info.model };
  },

  [IPC_CHANNELS.modelRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { providerId: Identifier; model: string };
    return { removed: h.registry.removeModel(p.providerId, p.model) };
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
      h.bindings.set(p.agentId, { providerId: p.providerId, model: p.model });
    }
    return { agentId: p.agentId, providerId: p.providerId, model: p.model };
  },

  [IPC_CHANNELS.agentBindings]: (host) => {
    const h = host as AppHost;
    return { bindings: Object.fromEntries(h.bindings) };
  },

  [IPC_CHANNELS.modelPresets]: () => ({ presets: PROVIDER_PRESETS }),
};
