// Triggers: entry points that start a round without a person typing.
//
// Thin by design, like the task handlers: the rules that decide when a trigger is due,
// how its secret is checked and when it pauses itself live in trigger-store.ts where
// they can be tested without a host. What belongs here is the check that the group a
// caller names actually exists, and the shape of the answer.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { HostError, type AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

function requireTrigger(host: AppHost, triggerId: unknown) {
  if (typeof triggerId !== 'string' || !triggerId) throw new HostError('A trigger id is required');
  const trigger = host.triggers.get(triggerId);
  if (!trigger) throw new HostError('Unknown trigger');
  return trigger;
}

export const triggersHandlers: HandlerTable = {
  [IPC_CHANNELS.triggerList]: (host, payload) => {
    const h = host as AppHost;
    return h.triggers.list((payload as { groupId?: Identifier } | undefined)?.groupId);
  },

  [IPC_CHANNELS.triggerCreate]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as {
      groupId: Identifier; prompt: string; kind: 'interval' | 'webhook'; intervalMs?: number;
    };
    if (!h.engine.groups.has(p.groupId)) throw new HostError('Unknown group');
    const created = h.triggers.create({
      groupId: p.groupId,
      prompt: p.prompt,
      kind: p.kind,
      ...(p.intervalMs !== undefined ? { intervalMs: p.intervalMs } : {}),
    });
    return {
      trigger: created.trigger,
      secret: created.secret,
      // The path a caller posts to. Built here so the interface never assembles an
      // endpoint out of parts, and so the route and the store cannot disagree about
      // where a webhook lives.
      hookPath: created.trigger.kind === 'webhook' ? `/api/hooks/${created.trigger.id}` : '',
    };
  },

  [IPC_CHANNELS.triggerUpdate]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { triggerId: Identifier; prompt?: string; intervalMs?: number; enabled?: boolean };
    requireTrigger(h, p.triggerId);
    return h.triggers.update(p.triggerId, {
      ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
      ...(p.intervalMs !== undefined ? { intervalMs: p.intervalMs } : {}),
      ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
    });
  },

  [IPC_CHANNELS.triggerRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { triggerId: Identifier };
    requireTrigger(h, p.triggerId);
    return { removed: h.triggers.remove(p.triggerId) };
  },

  [IPC_CHANNELS.triggerRun]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { triggerId: Identifier };
    requireTrigger(h, p.triggerId);
    return h.fireTrigger(p.triggerId);
  },
};
