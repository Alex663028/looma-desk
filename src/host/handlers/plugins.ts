// Adapter plugins.
//
// Thin by design: the admission rules live in manifest.ts and the routing rules in
// plugin-registry.ts, where they can be tested without a host. What belongs here is
// what only the host knows — that the agent a caller names actually exists.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { HostError, type AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

export const pluginsHandlers: HandlerTable = {
  [IPC_CHANNELS.pluginList]: (host) => {
    const h = host as AppHost;
    return { plugins: h.plugins.list(), bindings: h.plugins.exportBindings() };
  },

  [IPC_CHANNELS.pluginInstall]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { document: string };
    if (typeof p?.document !== 'string' || !p.document.trim()) {
      throw new HostError('A plugin manifest is required');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(p.document);
    } catch (e) {
      // The manifest is typed by hand, so the failure has to say that the text is not
      // JSON rather than surface a parser position nobody can act on.
      const detail = e instanceof Error ? e.message : String(e);
      throw new HostError(`That is not valid JSON: ${detail.slice(0, 160)}`);
    }
    return h.plugins.install(parsed);
  },

  [IPC_CHANNELS.pluginEnable]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { pluginId: Identifier; enabled: boolean };
    if (typeof p?.pluginId !== 'string' || !p.pluginId) throw new HostError('A plugin id is required');
    if (typeof p.enabled !== 'boolean') throw new HostError('enabled must be true or false');
    return h.plugins.setEnabled(p.pluginId, p.enabled);
  },

  [IPC_CHANNELS.pluginSetSandbox]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { pluginId: Identifier; sandboxed: boolean };
    if (typeof p?.pluginId !== 'string' || !p.pluginId) throw new HostError('A plugin id is required');
    if (typeof p.sandboxed !== 'boolean') throw new HostError('sandboxed must be true or false');
    return h.plugins.setSandboxed(p.pluginId, p.sandboxed);
  },

  [IPC_CHANNELS.pluginRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { pluginId: Identifier };
    if (typeof p?.pluginId !== 'string' || !p.pluginId) throw new HostError('A plugin id is required');
    return h.plugins.remove(p.pluginId);
  },

  [IPC_CHANNELS.pluginBind]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { agentId: Identifier; pluginId: Identifier | null };
    if (typeof p?.agentId !== 'string' || !p.agentId) throw new HostError('An agent id is required');
    // The binding is stored per agent id, so an agent that does not exist would be a
    // row nobody can see or unbind from the interface.
    if (!h.roster.get(p.agentId)) throw new HostError('Unknown agent');
    const pluginId = p.pluginId === null || p.pluginId === undefined ? null : p.pluginId;
    if (pluginId !== null && typeof pluginId !== 'string') throw new HostError('A plugin id must be a string or null');
    const binding = h.plugins.bind(p.agentId, pluginId);
    return { agentId: p.agentId, pluginId: binding ? binding.pluginId : null };
  },
};
