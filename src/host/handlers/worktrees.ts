// Per-agent git worktrees.
//
// Creating one shells out to git, so these handlers stay thin: validate the
// request, delegate to the manager, and let the domain error message surface.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import { HostError, type AppHost } from '../app-host.ts';
import { fieldsOf, optionalBoolean, optionalNullableString, optionalString, requireText } from './fields.ts';
import type { HandlerTable } from './registry.ts';

export const worktreesHandlers: HandlerTable = {
  [IPC_CHANNELS.worktreeList]: (host, payload) => {
    const h = host as AppHost;
    return h.worktrees.list(optionalString(fieldsOf(payload), 'agentId'));
  },

  [IPC_CHANNELS.worktreeCreate]: async (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const agentId = requireText(p, 'agentId');
    if (!h.roster.get(agentId)) throw new HostError('Unknown agent');
    const repoPath = requireText(p, 'repoPath').trim();
    const baseRef = optionalString(p, 'baseRef');
    return h.worktrees.create({
      agentId,
      repoPath,
      ...(baseRef !== undefined ? { baseRef } : {}),
    });
  },

  [IPC_CHANNELS.worktreeRemove]: async (host, payload) => {
    const h = host as AppHost;
    const worktreeId = requireText(fieldsOf(payload), 'worktreeId');
    return { removed: await h.worktrees.remove(worktreeId) };
  },

  // Read-only. Separated from the mutating pair above on purpose: a person inspecting
  // what an agent did must not need the same permission as removing the worktree.
  [IPC_CHANNELS.worktreeStatus]: async (host, payload) => {
    const h = host as AppHost;
    const worktreeId = requireText(fieldsOf(payload), 'worktreeId');
    return h.worktrees.status(worktreeId);
  },

  [IPC_CHANNELS.worktreeDiff]: async (host, payload) => {
    const h = host as AppHost;
    const p = fieldsOf(payload);
    const worktreeId = requireText(p, 'worktreeId');
    const file = optionalNullableString(p, 'file');
    const staged = optionalBoolean(p, 'staged');
    return h.worktrees.diff(worktreeId, {
      ...(file !== undefined ? { file } : {}),
      ...(staged !== undefined ? { staged } : {}),
    });
  },
};
