// Memory record and injection history actions.
import type { AppStore } from '../app-store.ts';
import type { Identifier, InjectionLog, MemoryRecord, MemoryScope } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage, failureDetail, type ActionResult } from '../../view-model/action-feedback.ts';
import { actionFailure } from './helpers.ts';

export interface MemoryActions {
  writeMemory(text: string, scope: string): Promise<ActionResult>;
  forgetMemory(recordId: Identifier): Promise<ActionResult>;
  editMemory(
    recordId: Identifier,
    patch: { text?: string; keywords?: string[]; importance?: number; expiresAt?: number | null },
  ): Promise<ActionResult>;
  clearMemories(filter?: { scope?: MemoryScope; ownerId?: Identifier; groupId?: Identifier }): Promise<ActionResult>;
  exportMemories(): Promise<{ ok: boolean; filename: string; document: string | null; detail: string }>;
}

export const memoryActions = {
  async writeMemory(this: AppStore, text: string, scope: string): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.memoryWrite, { text, scope });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async forgetMemory(this: AppStore, recordId: Identifier): Promise<ActionResult> {
    try {
      const result = await this.invoke(IPC_CHANNELS.memoryForget, { recordId }) as { removed?: boolean };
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

  async editMemory(
    this: AppStore,
    recordId: Identifier,
    patch: { text?: string; keywords?: string[]; importance?: number; expiresAt?: number | null },
  ): Promise<ActionResult> {
    this.set({ memoryBusy: true, memoryError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.memoryEdit, { recordId, ...patch });
      const failure = failureDetail(result);
      if (failure) {
        this.set({ memoryError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      this.set({ notice: t('memory.edited') });
      return { ok: true, detail: '' };
    } catch (e) {
      const detail = errorMessage(e);
      this.set({ memoryError: detail });
      return { ok: false, detail };
    } finally {
      this.set({ memoryBusy: false });
    }
  },

  async clearMemories(
    this: AppStore,
    filter?: { scope?: MemoryScope; ownerId?: Identifier; groupId?: Identifier },
  ): Promise<ActionResult> {
    this.set({ memoryBusy: true, memoryError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.memoryClear, filter) as { removed?: number } | undefined;
      const failure = failureDetail(result);
      if (failure) {
        this.set({ memoryError: failure });
        return { ok: false, detail: failure };
      }
      const removed = typeof result?.removed === 'number' ? result.removed : 0;
      await this.refresh();
      this.set({ notice: t('memory.cleared', { n: removed }) });
      return { ok: true, detail: '' };
    } catch (e) {
      const detail = errorMessage(e);
      this.set({ memoryError: detail });
      return { ok: false, detail };
    } finally {
      this.set({ memoryBusy: false });
    }
  },

  async exportMemories(
    this: AppStore,
  ): Promise<{ ok: boolean; filename: string; document: string | null; detail: string }> {
    this.set({ memoryBusy: true, memoryError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.memoryExport, undefined) as {
        kind?: string;
        version?: number;
        exportedAt?: number;
        records?: MemoryRecord[];
        injections?: InjectionLog[];
      } | undefined;
      if (!result || !Array.isArray(result.records)) throw new Error(t('common.actionFailed'));
      const at = typeof result.exportedAt === 'number' ? result.exportedAt : Date.now();
      const date = new Date(at).toISOString().slice(0, 10);
      const filename = `looma-memory-${date}.json`;
      const document = JSON.stringify(result, null, 2);
      this.set({ notice: t('memory.exported') });
      return { ok: true, filename, document, detail: '' };
    } catch (e) {
      const detail = errorMessage(e);
      this.set({ memoryError: t('memory.exportFailed', { reason: detail }) });
      return { ok: false, filename: '', document: null, detail };
    } finally {
      this.set({ memoryBusy: false });
    }
  },
} satisfies MemoryActions;
