// Skills, memory and the usage ledger.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { UsageSummary } from '../../contracts/ipc.ts';
import type { Identifier, MemoryRecord } from '../../contracts/domain.ts';
import type { AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

export const knowledgeHandlers: HandlerTable = {
  [IPC_CHANNELS.skillList]: (host) => (host as AppHost).skills.list(),

  [IPC_CHANNELS.skillInstall]: (host, payload) => {
    const p = payload as { document: string; source: string };
    return (host as AppHost).skills.install(p.document, p.source);
  },

  [IPC_CHANNELS.memoryList]: (host) => (host as AppHost).memory.list(),

  [IPC_CHANNELS.memoryWrite]: (host, payload) => {
    const p = payload as { text: string; scope: string };
    return (host as AppHost).memory.write({ text: p.text, scope: p.scope as MemoryRecord['scope'] });
  },

  [IPC_CHANNELS.memoryForget]: (host, payload) => {
    const p = payload as { recordId: Identifier };
    return { removed: (host as AppHost).memory.forget(p.recordId) };
  },

  [IPC_CHANNELS.usageSummary]: (host) => {
    const h = host as AppHost;
    const s = h.ledger.summary();
    return {
      total: s.total,
      byAgent: s.byAgent,
      // The ledger keys usage by group; `byGroup` is the same map under the name the
      // contract uses. Kept as-is rather than renamed so a stored snapshot still reads.
      byGroup: s.byAgent,
      hardStops: [...h.ledger.hardStopped],
    } satisfies UsageSummary;
  },
};
