// Tasks and dispatches.
//
// Thin by design: the rules that matter (a dispatch owns its task, a blocked task
// needs a person) live in task-board.ts where they can be tested without a host.
// What belongs here is the check that the ids a caller names actually exist.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { HostError, type AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

function requireTask(host: AppHost, taskId: unknown) {
  if (typeof taskId !== 'string' || !taskId) throw new HostError('A task id is required');
  const task = host.tasks.get(taskId);
  if (!task) throw new HostError('Unknown task');
  return task;
}

export const tasksHandlers: HandlerTable = {
  [IPC_CHANNELS.taskList]: (host, payload) => {
    const h = host as AppHost;
    return h.tasks.list((payload as { groupId?: Identifier } | undefined)?.groupId);
  },

  [IPC_CHANNELS.taskCreate]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as {
      groupId: Identifier; title: string; detail?: string;
      ownerAgentId?: Identifier | null; dependsOn?: Identifier[];
    };
    if (!h.engine.groups.has(p.groupId)) throw new HostError('Unknown group');
    if (p.ownerAgentId) {
      const group = h.engine.groups.get(p.groupId);
      if (!h.roster.get(p.ownerAgentId)) throw new HostError('Unknown agent');
      // A task owned by someone outside the group could never be dispatched to it.
      if (group && !group.members.some((m) => m.agentId === p.ownerAgentId)) {
        throw new HostError('The owner is not a member of this group');
      }
    }
    return h.tasks.create({
      groupId: p.groupId,
      title: p.title,
      ...(p.detail !== undefined ? { detail: p.detail } : {}),
      ownerAgentId: p.ownerAgentId ?? null,
      ...(p.dependsOn ? { dependsOn: p.dependsOn } : {}),
    });
  },

  [IPC_CHANNELS.taskUpdate]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier; title?: string; detail?: string; ownerAgentId?: Identifier | null };
    requireTask(h, p.taskId);
    if (p.ownerAgentId) {
      const task = h.tasks.require(p.taskId);
      const group = h.engine.groups.get(task.groupId);
      if (!h.roster.get(p.ownerAgentId)) throw new HostError('Unknown agent');
      if (group && !group.members.some((m) => m.agentId === p.ownerAgentId)) {
        throw new HostError('The owner is not a member of this group');
      }
    }
    return h.tasks.update(p.taskId, {
      ...(p.title !== undefined ? { title: p.title } : {}),
      ...(p.detail !== undefined ? { detail: p.detail } : {}),
      ...(p.ownerAgentId !== undefined ? { ownerAgentId: p.ownerAgentId } : {}),
    });
  },

  [IPC_CHANNELS.taskRemove]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier };
    requireTask(h, p.taskId);
    return { removed: h.tasks.remove(p.taskId) };
  },

  [IPC_CHANNELS.taskDispatch]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier; agentId: Identifier };
    const task = requireTask(h, p.taskId);
    if (!h.roster.get(p.agentId)) throw new HostError('Unknown agent');
    const group = h.engine.groups.get(task.groupId);
    if (!group || !group.members.some((m) => m.agentId === p.agentId)) {
      throw new HostError('That agent is not a member of this task\'s group');
    }
    return h.tasks.dispatch(p.taskId, p.agentId);
  },

  [IPC_CHANNELS.taskRun]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier };
    requireTask(h, p.taskId);
    return h.runTask(p.taskId);
  },

  [IPC_CHANNELS.taskComplete]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier; dispatchId: Identifier; note?: string };
    requireTask(h, p.taskId);
    if (typeof p.dispatchId !== 'string' || !p.dispatchId) throw new HostError('A dispatch id is required');
    return h.tasks.complete(p.taskId, { dispatchId: p.dispatchId, ...(p.note !== undefined ? { note: p.note } : {}) });
  },

  [IPC_CHANNELS.taskBlock]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier; reason: string };
    requireTask(h, p.taskId);
    return h.tasks.block(p.taskId, p.reason ?? '');
  },

  [IPC_CHANNELS.taskUnblock]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier };
    requireTask(h, p.taskId);
    return h.tasks.unblock(p.taskId);
  },

  [IPC_CHANNELS.taskDispatches]: (host, payload) => {
    const h = host as AppHost;
    const p = payload as { taskId: Identifier };
    requireTask(h, p.taskId);
    return h.tasks.listDispatches(p.taskId);
  },
};
