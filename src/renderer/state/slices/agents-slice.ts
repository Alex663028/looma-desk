// Agent roster, worktree and skill actions.
import type { AppStore } from '../app-store.ts';
import type { Identifier, ToolSet, WorktreeDiffView, WorktreeStatusView } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage, failureDetail, type ActionResult } from '../../view-model/action-feedback.ts';
import { actionFailure } from './helpers.ts';

export interface AgentsActions {
  createAgent(displayName: string, persona: string): Promise<void>;
  updateAgent(agentId: Identifier, patch: { displayName?: string; persona?: string; tools?: ToolSet }): Promise<ActionResult>;
  duplicateAgent(agentId: Identifier): Promise<ActionResult>;
  archiveAgent(agentId: Identifier): Promise<void>;
  removeAgent(agentId: Identifier): Promise<ActionResult>;
  exportRoster(): Promise<string | null>;
  importRoster(document: string): Promise<ActionResult>;
  createWorktree(agentId: Identifier, repoPath: string): Promise<void>;
  removeWorktree(worktreeId: Identifier): Promise<void>;
  /**
   * Reads what a worktree currently holds.
   *
   * Read-only: opening this view cannot change the agent's checkout, and closing it
   * forgets the diff rather than caching it, so a stale patch is never shown as if it
   * were current.
   */
  openWorktree(worktreeId: Identifier): Promise<void>;
  openWorktreeFile(worktreeId: Identifier, file: string, staged: boolean): Promise<void>;
  closeWorktree(): void;
  installSkill(document: string, source: string): Promise<ActionResult>;
  bindSkill(scope: 'global' | 'agent' | 'group', ownerId: string | null, skillId: Identifier): Promise<ActionResult>;
  unbindSkill(scope: 'global' | 'agent' | 'group', ownerId: string | null, skillId: Identifier): Promise<ActionResult>;
  setSkillEnabled(skillId: Identifier, enabled: boolean): Promise<ActionResult>;
  removeSkill(skillId: Identifier): Promise<ActionResult>;
}

export const agentsActions = {
  async createAgent(this: AppStore, displayName: string, persona: string): Promise<void> {
    this.set({ busy: true });
    try {
      await this.invoke(IPC_CHANNELS.agentCreate, { displayName, persona });
      await this.refresh();
      this.set({ notice: t('notice.agentCreated', { name: displayName }) });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.set({ busy: false });
    }
  },

  async updateAgent(
    this: AppStore,
    agentId: Identifier,
    patch: { displayName?: string; persona?: string; tools?: ToolSet },
  ): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.agentUpdate, { agentId, ...patch });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async duplicateAgent(this: AppStore, agentId: Identifier): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.agentDuplicate, { agentId });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async archiveAgent(this: AppStore, agentId: Identifier): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.agentArchive, { agentId });
      await this.refresh();
      this.set({ notice: t('agents.archived') });
    } catch (e) {
      this.set({ error: errorMessage(e) });
    }
  },

  async removeAgent(this: AppStore, agentId: Identifier): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.agentRemove, { agentId });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async exportRoster(this: AppStore): Promise<string | null> {
    try {
      const result = await this.invoke(IPC_CHANNELS.agentExport, undefined) as {
        kind: 'looma-desk-roster';
        version: 1;
        exportedAt: number;
        agents: unknown[];
      };
      return JSON.stringify(result, null, 2);
    } catch (e) {
      this.set({ error: errorMessage(e) });
      return null;
    }
  },

  async importRoster(this: AppStore, document: string): Promise<ActionResult> {
    try {
      const result = await this.invoke(IPC_CHANNELS.agentImport, { document }) as { imported?: number };
      await this.refresh();
      return { ok: true, detail: String(result.imported ?? 0) };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async createWorktree(this: AppStore, agentId: Identifier, repoPath: string): Promise<void> {
    this.set({ worktreeBusy: true, worktreeError: null });
    try {
      await this.invoke(IPC_CHANNELS.worktreeCreate, { agentId, repoPath });
      await this.refresh();
      this.set({ notice: t('worktrees.created') });
    } catch (e) {
      this.set({ worktreeError: errorMessage(e) });
    } finally {
      this.set({ worktreeBusy: false });
    }
  },

  async removeWorktree(this: AppStore, worktreeId: Identifier): Promise<void> {
    this.set({ worktreeBusy: true, worktreeError: null });
    try {
      await this.invoke(IPC_CHANNELS.worktreeRemove, { worktreeId });
      await this.refresh();
      this.set({ notice: t('worktrees.removed') });
    } catch (e) {
      this.set({ worktreeError: errorMessage(e) });
    } finally {
      this.set({ worktreeBusy: false });
    }
  },

  async openWorktree(this: AppStore, worktreeId: Identifier): Promise<void> {
    this.set({ worktreePeekBusy: true, worktreePeekError: null });
    try {
      const status = await this.invoke(IPC_CHANNELS.worktreeStatus, { worktreeId }) as WorktreeStatusView;
      this.set({ worktreePeek: { worktreeId, status, selected: null, diff: null } });
    } catch (e) {
      this.set({ worktreePeekError: errorMessage(e) });
    } finally {
      this.set({ worktreePeekBusy: false });
    }
  },

  async openWorktreeFile(
    this: AppStore,
    worktreeId: Identifier,
    file: string,
    staged: boolean,
  ): Promise<void> {
    this.set({ worktreePeekBusy: true, worktreePeekError: null });
    try {
      const diff = await this.invoke(IPC_CHANNELS.worktreeDiff, { worktreeId, file, staged }) as WorktreeDiffView;
      const peek = this.state.worktreePeek;
      // The person may have closed the view or opened another worktree while the diff
      // was in flight; showing it then would attach the text to the wrong record.
      if (!peek || peek.worktreeId !== worktreeId) return;
      this.set({ worktreePeek: { ...peek, selected: { file, staged }, diff } });
    } catch (e) {
      this.set({ worktreePeekError: errorMessage(e) });
    } finally {
      this.set({ worktreePeekBusy: false });
    }
  },

  closeWorktree(this: AppStore): void {
    this.set({ worktreePeek: null, worktreePeekError: null });
  },

  async installSkill(this: AppStore, document: string, source: string): Promise<ActionResult> {
    this.set({ error: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.skillInstall, { document, source }) as { ok?: boolean; detail?: string };
      const failure = failureDetail(result);
      if (failure) {
        this.set({ error: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async bindSkill(
    this: AppStore,
    scope: 'global' | 'agent' | 'group',
    ownerId: string | null,
    skillId: Identifier,
  ): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.skillBind, {
        scope,
        skillId,
        ...(scope === 'global' ? {} : { ownerId: ownerId ?? '' }),
      });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async unbindSkill(
    this: AppStore,
    scope: 'global' | 'agent' | 'group',
    ownerId: string | null,
    skillId: Identifier,
  ): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.skillUnbind, {
        scope,
        skillId,
        ...(scope === 'global' ? {} : { ownerId: ownerId ?? '' }),
      });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async setSkillEnabled(this: AppStore, skillId: Identifier, enabled: boolean): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.skillEnable, { skillId, enabled });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async removeSkill(this: AppStore, skillId: Identifier): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.skillRemove, { skillId });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },
} satisfies AgentsActions;
