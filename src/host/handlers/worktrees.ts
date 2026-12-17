// Per-agent git worktrees.
//
// Creating one shells out to git, so these handlers stay thin: validate the
// request, delegate to the manager, and let the domain error message surface.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { HostError, type AppHost } from '../app-host.ts';
import type { HandlerTable } from './registry.ts';

export const worktreesHandlers: HandlerTable = {
  [IPC_CHANNELS.worktreeList]: (host, payload) => {
    const h = host as AppHost;
    const request = payload as { agentId?: Identifier } | undefined;
    return h.worktrees.list(request?.agentId);
  },

  [IPC_CHANNELS.worktreeCreate]: async (host, payload) => {
    const h = host as AppHost;
    const request = payload as { agentId: Identifier; repoPath: string; baseRef?: string };
    if (!request?.agentId || !h.roster.get(request.agentId)) throw new HostError('Unknown agent');
    if (typeof request.repoPath !== 'string' || !request.repoPath.trim()) {
      throw new HostError('A repository path is required');
    }
    return h.worktrees.create({
      agentId: request.agentId,
      repoPath: request.repoPath.trim(),
      baseRef: request.baseRef,
    });
  },

  [IPC_CHANNELS.worktreeRemove]: async (host, payload) => {
    const h = host as AppHost;
    const request = payload as { worktreeId: Identifier };
    if (typeof request?.worktreeId !== 'string' || !request.worktreeId) {
      throw new HostError('A worktree id is required');
    }
    return { removed: await h.worktrees.remove(request.worktreeId) };
  },

  // Read-only. Separated from the mutating pair above on purpose: a person inspecting
  // what an agent did must not need the same permission as removing the worktree.
  [IPC_CHANNELS.worktreeStatus]: async (host, payload) => {
    const h = host as AppHost;
    const request = payload as { worktreeId: Identifier };
    if (typeof request?.worktreeId !== 'string' || !request.worktreeId) {
      throw new HostError('A worktree id is required');
    }
    return h.worktrees.status(request.worktreeId);
  },

  [IPC_CHANNELS.worktreeDiff]: async (host, payload) => {
    const h = host as AppHost;
    const request = payload as { worktreeId: Identifier; file?: string | null; staged?: boolean };
    if (typeof request?.worktreeId !== 'string' || !request.worktreeId) {
      throw new HostError('A worktree id is required');
    }
    return h.worktrees.diff(request.worktreeId, {
      ...(request.file === undefined ? {} : { file: request.file }),
      ...(request.staged === undefined ? {} : { staged: request.staged }),
    });
  },
};
