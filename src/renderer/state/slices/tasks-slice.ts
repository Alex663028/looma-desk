// Task board actions.
import type { AppStore } from '../app-store.ts';
import type { Identifier, TaskDispatch, WorkTask } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage, failureDetail, type ActionResult } from '../../view-model/action-feedback.ts';

export interface TasksActions {
  /** Re-reads the task board; a failed read leaves the previous list standing. */
  refreshTasks(): Promise<void>;
  loadTaskDispatches(taskId: Identifier): Promise<ActionResult>;
  createTask(input: {
    groupId: Identifier;
    title: string;
    detail?: string;
    ownerAgentId?: Identifier | null;
    dependsOn?: Identifier[];
  }): Promise<ActionResult>;
  updateTask(
    taskId: Identifier,
    patch: { title?: string; detail?: string; ownerAgentId?: Identifier | null },
  ): Promise<ActionResult>;
  removeTask(taskId: Identifier): Promise<ActionResult>;
  dispatchTask(taskId: Identifier, agentId: Identifier): Promise<ActionResult>;
  runTask(taskId: Identifier): Promise<ActionResult>;
  completeTask(taskId: Identifier, dispatchId: Identifier, note?: string): Promise<ActionResult>;
  blockTask(taskId: Identifier, reason: string): Promise<ActionResult>;
  unblockTask(taskId: Identifier): Promise<ActionResult>;
}

function taskFailure(store: AppStore, error: unknown): ActionResult {
  const detail = errorMessage(error);
  store.set({ taskError: detail });
  return { ok: false, detail };
}

async function reloadDispatchesIfLoaded(store: AppStore, taskId: Identifier): Promise<void> {
  if (!(taskId in store.state.taskDispatches)) return;
  try {
    const result = await store.invoke(IPC_CHANNELS.taskDispatches, { taskId });
    if (Array.isArray(result)) {
      store.set({ taskDispatches: { ...store.state.taskDispatches, [taskId]: result as TaskDispatch[] } });
    }
  } catch {
    // keep the cached attempts; the next explicit load retries
  }
}

export const tasksActions = {
  async refreshTasks(this: AppStore): Promise<void> {
    try {
      const result = await this.invoke(IPC_CHANNELS.taskList, undefined);
      if (Array.isArray(result)) this.set({ tasks: result as WorkTask[] });
    } catch {
      // optional read; keep what is already shown
    }
  },

  async loadTaskDispatches(this: AppStore, taskId: Identifier): Promise<ActionResult> {
    try {
      const result = await this.invoke(IPC_CHANNELS.taskDispatches, { taskId });
      const list = Array.isArray(result) ? result as TaskDispatch[] : [];
      this.set({ taskDispatches: { ...this.state.taskDispatches, [taskId]: list } });
      return { ok: true, detail: '' };
    } catch (e) {
      const detail = errorMessage(e);
      this.set({ taskError: detail });
      return { ok: false, detail };
    }
  },

  async createTask(
    this: AppStore,
    input: {
      groupId: Identifier;
      title: string;
      detail?: string;
      ownerAgentId?: Identifier | null;
      dependsOn?: Identifier[];
    },
  ): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskCreate, input);
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      this.set({ notice: t('tasks.notice.created') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async updateTask(
    this: AppStore,
    taskId: Identifier,
    patch: { title?: string; detail?: string; ownerAgentId?: Identifier | null },
  ): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskUpdate, { taskId, ...patch });
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      this.set({ notice: t('tasks.notice.updated') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async removeTask(this: AppStore, taskId: Identifier): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskRemove, { taskId }) as { removed?: boolean };
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      const taskDispatches = { ...this.state.taskDispatches };
      delete taskDispatches[taskId];
      this.set({ taskDispatches });
      await this.refresh();
      this.set({ notice: t('tasks.notice.removed') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async dispatchTask(this: AppStore, taskId: Identifier, agentId: Identifier): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskDispatch, { taskId, agentId }) as TaskDispatch | undefined;
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      await reloadDispatchesIfLoaded(this, taskId);
      this.set({ notice: t('tasks.notice.dispatched') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async runTask(this: AppStore, taskId: Identifier): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskRun, { taskId }) as {
        task?: WorkTask;
        dispatch?: TaskDispatch;
        reason?: string;
        detail?: string | null;
      } | undefined;
      const reason = typeof result?.reason === 'string' ? result.reason : '';
      await this.refresh();
      await reloadDispatchesIfLoaded(this, taskId);
      if (reason === 'completed') {
        this.set({ notice: t('tasks.notice.completed') });
        return { ok: true, detail: '' };
      }
      const detail = result?.detail || reason || t('common.actionFailed');
      const message = t('tasks.notice.failed', { detail });
      this.set({ taskError: message });
      return { ok: false, detail: message };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async completeTask(
    this: AppStore,
    taskId: Identifier,
    dispatchId: Identifier,
    note?: string,
  ): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const trimmed = note?.trim() ?? '';
      const result = await this.invoke(IPC_CHANNELS.taskComplete, {
        taskId,
        dispatchId,
        ...(trimmed ? { note: trimmed } : {}),
      });
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      await reloadDispatchesIfLoaded(this, taskId);
      this.set({ notice: t('tasks.notice.completed') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async blockTask(this: AppStore, taskId: Identifier, reason: string): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskBlock, { taskId, reason: reason.trim() });
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      await reloadDispatchesIfLoaded(this, taskId);
      this.set({ notice: t('tasks.notice.blocked') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },

  async unblockTask(this: AppStore, taskId: Identifier): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskUnblock, { taskId });
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      this.set({ notice: t('tasks.notice.unblocked') });
      return { ok: true, detail: '' };
    } catch (e) {
      return taskFailure(this, e);
    } finally {
      this.set({ taskBusy: false });
    }
  },
} satisfies TasksActions;
