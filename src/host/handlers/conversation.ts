// Group conversation: creating groups, submitting turns, running rounds, budgets.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import type { AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

export const conversationHandlers: HandlerTable = {
  [IPC_CHANNELS.groupList]: (host) => [...(host as AppHost).engine.groups.values()],

  [IPC_CHANNELS.groupCreate]: (host, payload) => {
    const p = payload as { title: string; agentIds: Identifier[] };
    return (host as AppHost).engine.createGroup({ title: p.title, agentIds: p.agentIds });
  },

  [IPC_CHANNELS.groupHistory]: (host, payload) => {
    const p = payload as { groupId: Identifier };
    return (host as AppHost).engine.history(p.groupId);
  },

  [IPC_CHANNELS.groupSubmit]: (host, payload) => {
    const p = payload as { groupId: Identifier; eventId: Identifier; body: string; mentions?: Identifier[] };
    return (host as AppHost).engine.submit(p.groupId, {
      eventId: p.eventId, author: { kind: 'human' }, body: p.body, mentions: p.mentions ?? [],
    });
  },

  [IPC_CHANNELS.groupRunRound]: async (host, payload) => {
    const h = host as AppHost;
    const p = payload as { groupId: Identifier; eventId: Identifier; body: string; mentions?: Identifier[] };
    const r = await h.engine.runRound(p.groupId, {
      eventId: p.eventId, author: { kind: 'human' }, body: p.body, mentions: p.mentions ?? [],
    });
    return {
      messages: r.messages,
      reason: r.stopReason,
      detail: r.stopDetail ?? null,
      failovers: r.failovers ?? 0,
      servedBy: r.servedBy ?? null,
    };
  },

  [IPC_CHANNELS.groupStream]: (host, payload) => {
    const p = payload as { groupId: Identifier };
    return (host as AppHost).engine.liveFor(p.groupId);
  },

  [IPC_CHANNELS.groupStop]: (host, payload) => {
    const p = payload as { groupId: Identifier };
    (host as AppHost).engine.stop(p.groupId);
    return { stopped: true };
  },

  [IPC_CHANNELS.groupUpdateBudget]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as {
      groupId: Identifier;
      maxTokens?: number | null;
      maxCost?: number | null;
      maxTurns?: number | null;
      timeoutMs?: number | null;
    };
    const updated = h.engine.updateBudget(p.groupId, {
      ...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
      ...(p.maxCost !== undefined ? { maxCost: p.maxCost } : {}),
      ...(p.maxTurns !== undefined ? { maxTurns: p.maxTurns } : {}),
      ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
    });
    return {
      groupId: updated.id,
      maxTokens: updated.budget.maxTokens,
      maxCost: updated.budget.maxCost,
      maxTurns: updated.budget.maxTurns,
      timeoutMs: updated.budget.timeoutMs,
      blocked: h.engine.isBlockedByBudget(updated.id),
    };
  },
};
