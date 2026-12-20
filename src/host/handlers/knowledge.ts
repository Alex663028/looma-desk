// Skills, memory and the usage ledger.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { UsageSummary } from '../../contracts/ipc.ts';
import type { Identifier, InjectionLog, MemoryRecord, MemoryScope, UsageEntry } from '../../contracts/domain.ts';
import { MemoryError } from '../../core/recall/memory-service.ts';
import { addUsage, emptyUsage } from '../../core/util.ts';
import type { AppHost } from '../app-host.ts';
import { ChannelPayloadError } from '../channel-policy.ts';
import { fieldsOf, optionalString, requireString } from './fields.ts';
import type { HandlerTable } from './registry.ts';

type SkillScope = 'global' | 'agent' | 'group';

function skillBinding(host: AppHost, payload: Record<string, unknown>): {
  scope: SkillScope; ownerId: string; skillId: string;
} {
  const scope = requireString(payload, 'scope');
  if (scope !== 'global' && scope !== 'agent' && scope !== 'group') {
    throw new ChannelPayloadError('"scope" must be global, agent or group');
  }
  const skillId = requireString(payload, 'skillId');
  if (!host.skills.get(skillId)) throw new ChannelPayloadError('Unknown skill');
  if (scope === 'global') return { scope, ownerId: '*', skillId };
  const ownerId = requireString(payload, 'ownerId');
  if (scope === 'agent' && !host.roster.get(ownerId)) throw new ChannelPayloadError('Unknown agent');
  if (scope === 'group' && !host.engine.groups.has(ownerId)) throw new ChannelPayloadError('Unknown group');
  return { scope, ownerId, skillId };
}

const MEMORY_INJECTION_PAGE_MAX = 500;
const MEMORY_INJECTION_PAGE_DEFAULT = 100;

export const knowledgeHandlers: HandlerTable = {
  [IPC_CHANNELS.skillList]: (host) => (host as AppHost).skills.list(),

  [IPC_CHANNELS.skillInstall]: (host, payload) => {
    const p = fieldsOf(payload);
    return (host as AppHost).skills.install(requireString(p, 'document'), optionalString(p, 'source') ?? '');
  },

  [IPC_CHANNELS.skillBindings]: (host) => (host as AppHost).skills.bindingList(),

  [IPC_CHANNELS.skillBind]: (host, payload) => {
    const h = host as AppHost;
    const b = skillBinding(h, fieldsOf(payload));
    return h.skills.bind(b.scope, b.ownerId, b.skillId);
  },

  [IPC_CHANNELS.skillUnbind]: (host, payload) => {
    const h = host as AppHost;
    const b = skillBinding(h, fieldsOf(payload));
    return h.skills.unbind(b.scope, b.ownerId, b.skillId);
  },

  [IPC_CHANNELS.skillEnable]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const skillId = requireString(p, 'skillId');
    if (typeof p.enabled !== 'boolean') throw new ChannelPayloadError('"enabled" must be a boolean');
    return h.skills.setEnabled(skillId, p.enabled);
  },

  [IPC_CHANNELS.skillRemove]: (host, payload) => {
    const h = host as AppHost;
    const skillId = requireString(fieldsOf(payload), 'skillId');
    return { removed: h.skills.uninstall(skillId) };
  },

  [IPC_CHANNELS.memoryList]: (host) => (host as AppHost).memory.list(),

  [IPC_CHANNELS.memoryWrite]: (host, payload) => {
    const p = fieldsOf(payload);
    return (host as AppHost).memory.write({
      text: requireString(p, 'text'),
      scope: requireString(p, 'scope') as MemoryRecord['scope'],
    });
  },

  [IPC_CHANNELS.memoryForget]: (host, payload) => {
    const p = payload as { recordId: Identifier };
    if (!p || typeof p.recordId !== 'string' || !p.recordId.trim()) {
      throw new MemoryError('A memory id is required');
    }
    return { removed: (host as AppHost).memory.forget(p.recordId) };
  },

  [IPC_CHANNELS.memoryEdit]: (host, payload) => {
    const p = payload as {
      recordId?: unknown;
      text?: unknown;
      keywords?: unknown;
      importance?: unknown;
      expiresAt?: unknown;
    };
    if (!p || typeof p.recordId !== 'string' || !p.recordId.trim()) {
      throw new MemoryError('A memory id is required');
    }
    const h = host as AppHost;
    const patch: {
      text?: string;
      keywords?: string[];
      importance?: number;
      expiresAt?: number | null;
    } = {};
    if (p.text !== undefined) patch.text = p.text as string;
    if (p.keywords !== undefined) patch.keywords = p.keywords as string[];
    if (p.importance !== undefined) patch.importance = p.importance as number;
    if (p.expiresAt !== undefined) patch.expiresAt = p.expiresAt as number | null;
    return h.memory.edit(p.recordId, patch);
  },

  [IPC_CHANNELS.memoryClear]: (host, payload) => {
    const p = fieldsOf(payload);
    const scope = optionalString(p, 'scope');
    const ownerId = optionalString(p, 'ownerId');
    const groupId = optionalString(p, 'groupId');
    const filter: { scope?: MemoryScope; ownerId?: Identifier; groupId?: Identifier } = {};
    if (scope !== undefined) filter.scope = scope as MemoryScope;
    if (ownerId !== undefined) filter.ownerId = ownerId;
    if (groupId !== undefined) filter.groupId = groupId;
    return { removed: (host as AppHost).memory.clear(filter) };
  },

  [IPC_CHANNELS.memoryExport]: (host) => {
    const h = host as AppHost;
    const snap = h.memory.export();
    return {
      kind: 'looma-desk-memory' as const,
      version: 1 as const,
      exportedAt: Date.now(),
      records: snap.records,
      injections: snap.injections,
    };
  },

  [IPC_CHANNELS.memoryInjections]: (host, payload) => {
    const p = fieldsOf(payload);
    let limit = MEMORY_INJECTION_PAGE_DEFAULT;
    const requested = p['limit'];
    if (typeof requested === 'number' && Number.isFinite(requested)) {
      limit = Math.min(MEMORY_INJECTION_PAGE_MAX, Math.max(1, Math.floor(requested)));
    }
    const indexed = (host as AppHost).memory.injections.map((log: InjectionLog, index: number) => ({ log, index }));
    indexed.sort((a, b) => b.log.at - a.log.at || b.index - a.index);
    return indexed.slice(0, limit).map((entry) => entry.log);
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
