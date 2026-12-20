// Triggers: entry points that start a round without a person typing.
//
// Thin by design, like the task handlers: the rules that decide when a trigger is due,
// how its secret is checked and when it pauses itself live in trigger-store.ts where
// they can be tested without a host. What belongs here is the check that the group a
// caller names actually exists, and the shape of the answer.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import { ChannelPayloadError } from '../channel-policy.ts';
import { HostError, type AppHost } from '../app-host.ts';
import {
  fieldsOf, optionalBoolean, optionalNumber, optionalString, requireString, requireText,
} from './fields.ts';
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
    return h.triggers.list(optionalString(fieldsOf(payload), 'groupId'));
  },

  [IPC_CHANNELS.triggerCreate]: (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const groupId = requireText(p, 'groupId');
    const prompt = requireString(p, 'prompt');
    const kind = p['kind'];
    if (kind !== 'interval' && kind !== 'webhook') {
      throw new ChannelPayloadError('"kind" must be "interval" or "webhook"');
    }
    const intervalMs = optionalNumber(p, 'intervalMs');
    if (!h.engine.groups.has(groupId)) throw new HostError('Unknown group');
    const created = h.triggers.create({
      groupId,
      prompt,
      kind,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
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
    const p = fieldsOf(payload);
    const triggerId = requireText(p, 'triggerId');
    requireTrigger(h, triggerId);
    const prompt = optionalString(p, 'prompt');
    const intervalMs = optionalNumber(p, 'intervalMs');
    const enabled = optionalBoolean(p, 'enabled');
    return h.triggers.update(triggerId, {
      ...(prompt !== undefined ? { prompt } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });
  },

  [IPC_CHANNELS.triggerRemove]: (host, payload) => {
    const h = host as AppHost;
    const triggerId = requireText(fieldsOf(payload), 'triggerId');
    requireTrigger(h, triggerId);
    return { removed: h.triggers.remove(triggerId) };
  },

  [IPC_CHANNELS.triggerRun]: (host, payload) => {
    const h = host as AppHost;
    const triggerId = requireText(fieldsOf(payload), 'triggerId');
    requireTrigger(h, triggerId);
    return h.fireTrigger(triggerId);
  },
};
