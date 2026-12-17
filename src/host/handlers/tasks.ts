// Tasks and dispatches.
//
// Thin by design: the rules that matter (a dispatch owns its task, a blocked task
// needs a person) live in task-board.ts where they can be tested without a host.
// What belongs here is the check that the ids a caller names actually exist.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { TaskError } from '../../core/tasks/task-board.ts';
import { HostError, type AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

/** A payload that is not an object cannot name any field; treat it as empty. */
function payloadOf(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
}

/** Rejects an owner field that is neither absent, null, nor a string id. */
function checkOwner(ownerAgentId: unknown): void {
  if (ownerAgentId !== undefined && ownerAgentId !== null && typeof ownerAgentId !== 'string') {
    throw new TaskError('A task owner must be an agent id');
  }
}

function requireTask(host: AppHost, taskId: unknown) {
  if (typeof taskId !== 'string' || !taskId) throw new HostError('A task id is required');
  const task = host.tasks.get(taskId);
  if (!task) throw new HostError('Unknown task');
  return task;
}

export const tasksHandlers: HandlerTable = {
  [IPC_CHANNELS.taskList]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const groupId = typeof p['groupId'] === 'string' ? p['groupId'] : undefined;
    return h.tasks.list(groupId);
  },

  [IPC_CHANNELS.taskCreate]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const groupId = typeof p['groupId'] === 'string' ? p['groupId'].trim() : '';
    if (!groupId) throw new TaskError('A task belongs to a group');
    if (!h.engine.groups.has(groupId)) throw new HostError('Unknown group');
    const ownerAgentId = p['ownerAgentId'];
    checkOwner(ownerAgentId);
    if (typeof ownerAgentId === 'string' && ownerAgentId) {
      const group = h.engine.groups.get(groupId);
      if (!h.roster.get(ownerAgentId)) throw new HostError('Unknown agent');
      // A task owned by someone outside the group could never be dispatched to it.
      if (group && !group.members.some((m) => m.agentId === ownerAgentId)) {
        throw new HostError('The owner is not a member of this group');
      }
    }
    return h.tasks.create({
      groupId,
      title: p['title'] as string,
      ...(p['detail'] !== undefined ? { detail: p['detail'] as string } : {}),
      ownerAgentId: (ownerAgentId ?? null) as Identifier | null,
      ...(p['dependsOn'] !== undefined ? { dependsOn: p['dependsOn'] as Identifier[] } : {}),
    });
  },

  [IPC_CHANNELS.taskUpdate]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    const ownerAgentId = p['ownerAgentId'];
    checkOwner(ownerAgentId);
    if (typeof ownerAgentId === 'string' && ownerAgentId) {
      const task = h.tasks.require(taskId as Identifier);
      const group = h.engine.groups.get(task.groupId);
      if (!h.roster.get(ownerAgentId)) throw new HostError('Unknown agent');
      if (group && !group.members.some((m) => m.agentId === ownerAgentId)) {
        throw new HostError('The owner is not a member of this group');
      }
    }
    return h.tasks.update(taskId as Identifier, {
      ...(p['title'] !== undefined ? { title: p['title'] as string } : {}),
      ...(p['detail'] !== undefined ? { detail: p['detail'] as string } : {}),
      ...(ownerAgentId !== undefined ? { ownerAgentId: ownerAgentId as Identifier | null } : {}),
    });
  },

  [IPC_CHANNELS.taskRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    return { removed: h.tasks.remove(taskId as Identifier) };
  },

  [IPC_CHANNELS.taskDispatch]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    const agentId = p['agentId'];
    const task = requireTask(h, taskId);
    if (typeof agentId !== 'string' || !agentId.trim()) {
      throw new TaskError('A dispatch names the agent that will do the work');
    }
    if (!h.roster.get(agentId)) throw new HostError('Unknown agent');
    const group = h.engine.groups.get(task.groupId);
    if (!group || !group.members.some((m) => m.agentId === agentId)) {
      throw new HostError('That agent is not a member of this task\'s group');
    }
    return h.tasks.dispatch(taskId as Identifier, agentId);
  },

  [IPC_CHANNELS.taskRun]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    return h.runTask(taskId as Identifier);
  },

  [IPC_CHANNELS.taskComplete]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    const dispatchId = p['dispatchId'];
    if (typeof dispatchId !== 'string' || !dispatchId) throw new HostError('A dispatch id is required');
    return h.tasks.complete(taskId as Identifier, {
      dispatchId,
      ...(p['note'] !== undefined ? { note: p['note'] as string } : {}),
    });
  },

  [IPC_CHANNELS.taskBlock]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    return h.tasks.block(taskId as Identifier, (p['reason'] ?? '') as string);
  },

  [IPC_CHANNELS.taskUnblock]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    return h.tasks.unblock(taskId as Identifier);
  },

  [IPC_CHANNELS.taskDispatches]: (host, payload) => {
    const h = host as AppHost;
    const p = payloadOf(payload);
    const taskId = p['taskId'];
    requireTask(h, taskId);
    return h.tasks.listDispatches(taskId as Identifier);
  },
};
