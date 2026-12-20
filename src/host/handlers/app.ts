// App metadata and the agent roster.
import type { AppInfo } from '../../contracts/ipc.ts';
import { IPC_CHANNELS, IPC_CONTRACT_VERSION } from '../../contracts/ipc.ts';
import type { Agent } from '../../contracts/domain.ts';
import type { AppHost } from '../app-host.ts';
import { fieldsOf, optionalString, requireString, requireText } from './fields.ts';
import type { HandlerTable } from './registry.ts';

const DEFAULT_MODEL = { provider: 'local', model: 'bundled-runtime', parameters: {} };

export const appHandlers: HandlerTable = {
  [IPC_CHANNELS.appInfo]: (host) => {
    const h = host as AppHost;
    return {
      name: h.appName,
      version: h.appVersion,
      localOnly: true,
      remoteEnabled: h.remote.enabled,
      contractVersion: IPC_CONTRACT_VERSION,
    } satisfies AppInfo;
  },

  [IPC_CHANNELS.agentList]: (host) => (host as AppHost).roster.list(),

  [IPC_CHANNELS.agentActivity]: (host) => ({ active: (host as AppHost).activeAgentIds() }),

  [IPC_CHANNELS.agentCreate]: (host, payload) => {
    const p = fieldsOf(payload);
    return (host as AppHost).roster.create({
      displayName: requireText(p, 'displayName'),
      persona: optionalString(p, 'persona') ?? '',
      model: DEFAULT_MODEL,
    });
  },

  [IPC_CHANNELS.agentTransition]: (host, payload) => {
    const p = fieldsOf(payload);
    const agentId = requireText(p, 'agentId');
    const to = requireString(p, 'to');
    return (host as AppHost).roster.transition(agentId, to as Agent['state']);
  },
};
