// Group conversation: creating groups, submitting turns, running rounds, budgets.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { ContextWindow, GroupBudget, TurnPolicy } from '../../contracts/domain.ts';
import type { AppHost } from '../app-host.ts';
import {
  fieldsOf, optionalNullableNumber, optionalNumber, optionalObject, optionalString, optionalStringArray,
  requireString, requireText, stringArray,
} from './fields.ts';
import type { HandlerTable } from './registry.ts';

export const conversationHandlers: HandlerTable = {
  [IPC_CHANNELS.groupList]: (host) => [...(host as AppHost).engine.groups.values()],

  [IPC_CHANNELS.groupCreate]: (host, payload) => {
    const p = fieldsOf(payload);
    // The domain input accepts a policy, a budget and a context window; the handler
    // used to forward only title and members, so a caller asking for a host or relay
    // policy silently got round-robin. Forward them and let the engine validate.
    const turnPolicy = optionalObject(p, 'turnPolicy');
    const budget = optionalObject(p, 'budget');
    const contextWindow = optionalString(p, 'contextWindow');
    const recentLimit = optionalNumber(p, 'recentLimit');
    return (host as AppHost).engine.createGroup({
      title: requireText(p, 'title'),
      agentIds: stringArray(p, 'agentIds'),
      ...(turnPolicy !== undefined ? { turnPolicy: turnPolicy as Partial<TurnPolicy> } : {}),
      ...(budget !== undefined ? { budget: budget as Partial<GroupBudget> } : {}),
      ...(contextWindow !== undefined ? { contextWindow: contextWindow as ContextWindow } : {}),
      ...(recentLimit !== undefined ? { recentLimit } : {}),
    });
  },

  [IPC_CHANNELS.groupUpdate]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const title = optionalString(p, 'title');
    const turnPolicy = optionalObject(p, 'turnPolicy');
    const contextWindow = optionalString(p, 'contextWindow');
    const recentLimit = optionalNumber(p, 'recentLimit');
    return h.engine.updateGroup(requireText(p, 'groupId'), {
      ...(title !== undefined ? { title } : {}),
      ...(turnPolicy !== undefined ? { turnPolicy: turnPolicy as Partial<TurnPolicy> } : {}),
      ...(contextWindow !== undefined ? { contextWindow: contextWindow as ContextWindow } : {}),
      ...(recentLimit !== undefined ? { recentLimit } : {}),
    });
  },

  [IPC_CHANNELS.groupHistory]: (host, payload) => {
    const p = fieldsOf(payload);
    return (host as AppHost).engine.history(requireText(p, 'groupId'));
  },

  [IPC_CHANNELS.groupSubmit]: (host, payload) => {
    const p = fieldsOf(payload);
    const mentions = optionalStringArray(p, 'mentions');
    return (host as AppHost).engine.submit(requireText(p, 'groupId'), {
      eventId: requireText(p, 'eventId'),
      author: { kind: 'human' },
      body: requireString(p, 'body'),
      mentions: mentions ?? [],
    });
  },

  [IPC_CHANNELS.groupRunRound]: async (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const mentions = optionalStringArray(p, 'mentions');
    const r = await h.engine.runRound(requireText(p, 'groupId'), {
      eventId: requireText(p, 'eventId'),
      author: { kind: 'human' },
      body: requireString(p, 'body'),
      mentions: mentions ?? [],
    });
    return {
      messages: r.messages,
      reason: r.stopReason,
      detail: r.stopDetail ?? null,
      failovers: r.failovers ?? 0,
      servedBy: r.servedBy ?? null,
      ...(r.replayed ? { replayed: true } : {}),
    };
  },

  [IPC_CHANNELS.groupStream]: (host, payload) => {
    const p = fieldsOf(payload);
    return (host as AppHost).engine.liveFor(requireText(p, 'groupId'));
  },

  [IPC_CHANNELS.groupStop]: (host, payload) => {
    const p = fieldsOf(payload);
    (host as AppHost).engine.stop(requireText(p, 'groupId'));
    return { stopped: true };
  },

  [IPC_CHANNELS.groupUpdateBudget]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const maxTokens = optionalNullableNumber(p, 'maxTokens');
    const maxCost = optionalNullableNumber(p, 'maxCost');
    const maxTurns = optionalNullableNumber(p, 'maxTurns');
    const timeoutMs = optionalNullableNumber(p, 'timeoutMs');
    const updated = h.engine.updateBudget(requireText(p, 'groupId'), {
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(maxCost !== undefined ? { maxCost } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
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
