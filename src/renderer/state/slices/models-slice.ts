// Provider, model, binding and credential actions.
import type { AppStore } from '../app-store.ts';
import type { Identifier } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage, failureDetail, type ActionResult } from '../../view-model/action-feedback.ts';
import { actionFailure } from './helpers.ts';

export interface ModelsActions {
  /**
   * Reads where secrets live, so the interface can say it truthfully.
   *
   * Deliberately separate from `refresh()`: the remote gateway does not expose this
   * channel to a paired phone, so a rejection here must not take the whole refresh
   * (and the screen) down with it. An unreadable answer stays `null` — unknown, not
   * "memory only".
   */
  loadCredentials(): Promise<void>;
  addProvider(input: {
    label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean;
  }): Promise<{ ok: boolean; providerId: string | null; detail: string }>;
  /**
   * Registers several models in one go. Used after discovery: the person picked
   * the ids, so the app adds the whole selection behind a single busy cycle.
   * Every id is attempted even if one fails, and the failures are named: a
   * partial success must not look like a total one either way.
   */
  addModels(providerId: Identifier, models: string[]): Promise<ActionResult>;
  removeProvider(providerId: Identifier): Promise<ActionResult>;
  addModel(providerId: Identifier, model: string): Promise<ActionResult>;
  removeModel(providerId: Identifier, model: string): Promise<ActionResult>;
  setKey(ref: string, secret: string): Promise<ActionResult>;
  clearKey(ref: string): Promise<void>;
  /**
   * Pulls the model ids a provider publishes for a URL + key the person typed.
   *
   * Deliberately does not set the global `busy` flag: discovery is a local form
   * action, and locking the whole app while a remote endpoint answers would make
   * every other pane feel frozen. The panel keeps its own spinner from the promise.
   */
  discoverModels(input: {
    baseUrl?: string; apiKey?: string; credentialRef?: string | null;
    providerId?: Identifier; protocol?: string;
  }): Promise<{ ok: boolean; models: string[]; protocol: string; detail: string }>;
  testProvider(providerId: Identifier, model: string): Promise<void>;
  /**
   * Tests the add-form draft (URL + key typed but not saved).
   *
   * Deliberately does not touch the global `busy` flag or `modelTest`: this is a
   * local form action with its own spinner, same as discovery. The returned value
   * is for the panel, not the global notice area.
   */
  testProviderDraft(input: {
    baseUrl: string; apiKey?: string; credentialRef?: string | null;
    protocol?: string; model: string;
  }): Promise<{ ok: boolean; detail: string }>;
  bindModel(agentId: Identifier, providerId: Identifier | null, model: string | null): Promise<void>;
  /** Sets or clears the second model an agent may be served by. */
  bindFallbackModel(agentId: Identifier, providerId: Identifier | null, model: string | null): Promise<void>;
}

export const modelsActions = {
  async loadCredentials(this: AppStore): Promise<void> {
    try {
      const status = await this.invoke(IPC_CHANNELS.credentialStatus, undefined) as {
        refs: string[]; persistent: boolean;
      };
      this.set({ credentials: { refs: status.refs, persistent: status.persistent === true } });
    } catch {
      this.set({ credentials: null });
    }
  },

  async addProvider(
    this: AppStore,
    input: { label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean },
  ): Promise<{ ok: boolean; providerId: string | null; detail: string }> {
    this.set({ busy: true, modelTest: null });
    try {
      const created = await this.invoke(IPC_CHANNELS.providerAdd, input) as { providerId: Identifier };
      await this.refresh();
      this.set({ notice: t('notice.providerAdded', { name: input.label }) });
      return { ok: true, providerId: created.providerId, detail: '' };
    } catch (e) {
      const message = errorMessage(e);
      this.set({ error: message });
      return { ok: false, providerId: null, detail: message };
    } finally {
      this.set({ busy: false });
    }
  },

  async addModels(this: AppStore, providerId: Identifier, models: string[]): Promise<ActionResult> {
    this.set({ busy: true, error: null });
    const failed: string[] = [];
    try {
      for (const model of models) {
        try {
          await this.invoke(IPC_CHANNELS.modelAdd, { providerId, model });
        } catch {
          failed.push(model);
        }
      }
      await this.refresh();
      if (failed.length === 0) return { ok: true, detail: '' };
      const detail = t('models.addModelsPartial', { failed: failed.join(', ') });
      this.set({ error: detail });
      return { ok: false, detail };
    } catch (e) {
      return actionFailure(this, e);
    } finally {
      this.set({ busy: false });
    }
  },

  async removeProvider(this: AppStore, providerId: Identifier): Promise<ActionResult> {
    try {
      const result = await this.invoke(IPC_CHANNELS.providerRemove, { providerId }) as { removed?: boolean };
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

  async addModel(this: AppStore, providerId: Identifier, model: string): Promise<ActionResult> {
    this.set({ busy: true, error: null });
    try {
      await this.invoke(IPC_CHANNELS.modelAdd, { providerId, model });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    } finally {
      this.set({ busy: false });
    }
  },

  async removeModel(this: AppStore, providerId: Identifier, model: string): Promise<ActionResult> {
    try {
      const result = await this.invoke(IPC_CHANNELS.modelRemove, { providerId, model }) as { removed?: boolean };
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

  async setKey(this: AppStore, ref: string, secret: string): Promise<ActionResult> {
    this.set({ error: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.credentialSet, { ref, secret, confirm: true }) as { persistent: boolean };
      await this.loadCredentials();
      await this.refresh();
      // Say what actually happened: with a persistent store the key is still there
      // after a restart, and telling the person otherwise sends them looking for a bug.
      this.set({
        notice: r.persistent
          ? t('models.keySavedPersistent')
          : t('models.keySavedSession'),
      });
      return { ok: true, detail: '' };
    } catch (e) {
      return actionFailure(this, e);
    }
  },

  async clearKey(this: AppStore, ref: string): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.credentialClear, { ref, confirm: true });
      await this.loadCredentials();
      await this.refresh();
      this.set({ notice: t('models.keyCleared') });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  },

  async discoverModels(
    this: AppStore,
    input: {
      baseUrl?: string; apiKey?: string; credentialRef?: string | null;
      providerId?: Identifier; protocol?: string;
    },
  ): Promise<{ ok: boolean; models: string[]; protocol: string; detail: string }> {
    try {
      const r = await this.invoke(IPC_CHANNELS.modelDiscover, input) as {
        ok: boolean; models: string[]; protocol: string; detail: string;
      };
      return { ok: r.ok, models: r.models, protocol: r.protocol, detail: r.detail };
    } catch (e) {
      return { ok: false, models: [], protocol: '', detail: errorMessage(e) };
    }
  },

  async testProvider(this: AppStore, providerId: Identifier, model: string): Promise<void> {
    this.set({ busy: true, modelTest: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.providerTest, { providerId, model }) as { ok: boolean; detail: string; latencyMs: number };
      this.set({ modelTest: { ok: r.ok, detail: `${r.detail} (${r.latencyMs}ms)` } });
    } catch (e) {
      this.set({ modelTest: { ok: false, detail: e instanceof Error ? e.message : String(e) } });
    } finally {
      this.set({ busy: false });
    }
  },

  async testProviderDraft(
    this: AppStore,
    input: {
      baseUrl: string; apiKey?: string; credentialRef?: string | null;
      protocol?: string; model: string;
    },
  ): Promise<{ ok: boolean; detail: string }> {
    try {
      const r = await this.invoke(IPC_CHANNELS.providerTest, input) as { ok: boolean; detail: string; latencyMs: number };
      return { ok: r.ok, detail: `${r.detail} (${r.latencyMs}ms)` };
    } catch (e) {
      return { ok: false, detail: errorMessage(e) };
    }
  },

  async bindModel(
    this: AppStore,
    agentId: Identifier,
    providerId: Identifier | null,
    model: string | null,
  ): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.agentBindModel, { agentId, providerId, model });
      await this.refresh();
      this.set({
        notice: providerId ? t('models.boundNotice', { model: model ?? '' }) : t('models.offlineNotice'),
      });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  },

  async bindFallbackModel(
    this: AppStore,
    agentId: Identifier,
    providerId: Identifier | null,
    model: string | null,
  ): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.agentBindFallback, { agentId, providerId, model });
      await this.refresh();
      this.set({
        notice: providerId
          ? t('models.fallbackNotice', { model: model ?? '' })
          : t('models.fallbackCleared'),
      });
    } catch (e) {
      this.set({ error: errorMessage(e) });
    }
  },
} satisfies ModelsActions;
