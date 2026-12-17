// Schedules and webhook trigger actions.
import type { AppStore } from '../app-store.ts';
import type { Identifier, Trigger } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage } from '../../view-model/action-feedback.ts';

export interface TriggersActions {
  /**
   * Re-reads only the trigger list.
   *
   * A trigger fires on the host (a timer or an incoming webhook), not in reply to
   * anything clicked here, so nothing in this window knows the counters moved. The
   * full `refresh()` is too heavy for a focus or a poll; this reads the one list.
   */
  refreshTriggers(): Promise<void>;
  /**
   * Creates a trigger.
   *
   * The reply is returned rather than only stored: a webhook secret exists in the clear
   * exactly once, and the card has to show it in the same interaction that created it.
   */
  createTrigger(input: {
    groupId: Identifier; prompt: string; kind: 'interval' | 'webhook'; intervalMs?: number;
  }): Promise<{ ok: boolean; secret: string | null; hookPath: string; detail: string }>;
  setTriggerEnabled(triggerId: Identifier, enabled: boolean): Promise<void>;
  removeTrigger(triggerId: Identifier): Promise<void>;
  /**
   * Fires one trigger by hand.
   *
   * A round already running is reported as a wait, not as a failure: the host keeps the
   * trigger's slot and the scheduler will fire it as soon as the group is free.
   */
  runTrigger(triggerId: Identifier): Promise<void>;
}

export const triggersActions = {
  async refreshTriggers(this: AppStore): Promise<void> {
    try {
      const result = await this.invoke(IPC_CHANNELS.triggerList, undefined);
      if (Array.isArray(result)) this.set({ triggers: result as Trigger[] });
    } catch {
      // A transient read failure leaves the list already on screen in place.
    }
  },

  async createTrigger(
    this: AppStore,
    input: { groupId: Identifier; prompt: string; kind: 'interval' | 'webhook'; intervalMs?: number },
  ): Promise<{ ok: boolean; secret: string | null; hookPath: string; detail: string }> {
    this.set({ triggerBusy: true, triggerError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.triggerCreate, input) as
        { trigger: Trigger; secret: string | null; hookPath: string };
      await this.refresh();
      this.set({ notice: t('triggers.created') });
      return { ok: true, secret: result.secret, hookPath: result.hookPath, detail: '' };
    } catch (e) {
      const detail = errorMessage(e);
      this.set({ triggerError: detail });
      return { ok: false, secret: null, hookPath: '', detail };
    } finally {
      this.set({ triggerBusy: false });
    }
  },

  async setTriggerEnabled(this: AppStore, triggerId: Identifier, enabled: boolean): Promise<void> {
    this.set({ triggerBusy: true, triggerError: null });
    try {
      await this.invoke(IPC_CHANNELS.triggerUpdate, { triggerId, enabled });
      await this.refresh();
    } catch (e) {
      this.set({ triggerError: errorMessage(e) });
    } finally {
      this.set({ triggerBusy: false });
    }
  },

  async removeTrigger(this: AppStore, triggerId: Identifier): Promise<void> {
    this.set({ triggerBusy: true, triggerError: null });
    try {
      await this.invoke(IPC_CHANNELS.triggerRemove, { triggerId });
      await this.refresh();
      this.set({ notice: t('triggers.removed') });
    } catch (e) {
      this.set({ triggerError: errorMessage(e) });
    } finally {
      this.set({ triggerBusy: false });
    }
  },

  async runTrigger(this: AppStore, triggerId: Identifier): Promise<void> {
    this.set({ triggerBusy: true, triggerError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.triggerRun, { triggerId }) as {
        reason: string; detail: string | null; trigger: Trigger;
      };
      await this.refresh();
      if (result.reason === 'busy') this.set({ notice: t('triggers.deferred') });
      else if (result.reason === 'completed') this.set({ notice: t('triggers.ran') });
      else this.set({ triggerError: result.detail ?? result.reason });
    } catch (e) {
      this.set({ triggerError: errorMessage(e) });
    } finally {
      this.set({ triggerBusy: false });
    }
  },
} satisfies TriggersActions;
