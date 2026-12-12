// Skills, memory and the usage ledger.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { UsageSummary } from '../../contracts/ipc.ts';
import type { Identifier, MemoryRecord, UsageEntry } from '../../contracts/domain.ts';
import { addUsage, emptyUsage } from '../../core/util.ts';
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
    // The ledger keys spend by group, so its `byAgent` view was always group data
    // under the wrong name. Per-agent totals are aggregated from the committed
    // messages, which carry both the author and the usage that was actually billed.
    const byAgent: Record<Identifier, UsageEntry> = {};
    for (const list of h.engine.timelines.values()) {
      for (const m of list) {
        if (m.author.kind !== 'agent' || m.usage === null) continue;
        const id = m.author.agentId;
        byAgent[id] = addUsage(byAgent[id] ?? emptyUsage(), m.usage);
      }
    }
    return {
      total: s.total,
      byAgent,
      byGroup: s.byAgent,
      hardStops: [...h.ledger.hardStopped],
    } satisfies UsageSummary;
  },
};
