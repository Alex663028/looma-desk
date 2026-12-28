// Conversation, round, budget and export actions.
import type { AppStore } from '../app-store.ts';
import type { RoundOutcome } from '../app-state.ts';
import type { Group, GroupBudget, Identifier } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { makeEventId } from '../../view-model/composer.ts';
import { describeExport, type ExportView } from '../../view-model/export-view.ts';
import { t } from '../../view-model/i18n.ts';
import type { BudgetUpdateResult } from '../../view-model/budget.ts';
import { ActivityPoller, StreamPoller } from '../polling.ts';

async function pollActivity(store: AppStore, isCurrent: () => boolean): Promise<void> {
  try {
    const r = (await store.invoke(IPC_CHANNELS.agentActivity, undefined)) as { active?: Identifier[] } | undefined;
    if (!isCurrent()) return;
    store.set({ activeAgentIds: r?.active ?? [] });
  } catch {
    // ignored by design
  }
}

async function pollStream(store: AppStore, groupId: Identifier, isCurrent: () => boolean): Promise<void> {
  try {
    const r = (await store.invoke(IPC_CHANNELS.groupStream, { groupId })) as
      { agentId: Identifier; text: string } | null;
    if (!isCurrent()) return;
    const current = store.state.liveByGroup[groupId];
    const next = r && r.text ? r : null;
    // The poll runs every 250 ms while a round is open. When the text has not
    // changed there is nothing to show, so skip the notification instead of
    // re-rendering every subscriber four times a second.
    if (next === null ? current === undefined : current?.agentId === next.agentId && current?.text === next.text) {
      return;
    }
    const liveByGroup = { ...store.state.liveByGroup };
    if (next) liveByGroup[groupId] = next;
    else delete liveByGroup[groupId];
    store.set({ liveByGroup });
  } catch {
    // ignored by design
  }
}

export interface ConversationActions {
  /**
   * Reads who the host has inside an adapter call.
   *
   * Best-effort: a failed poll must not surface an error banner over a round
   * that is still running, and the next tick will try again.
   */
  refreshActivity(): Promise<void>;
  /**
   * Reads the answer text currently being streamed for one group.
   *
   * Best-effort for the same reason as activity: a missed poll must not put an
   * error banner over a round that is still running.
   */
  refreshStream(groupId: Identifier): Promise<void>;
  selectGroup(groupId: Identifier): Promise<void>;
  /** The last round for the selected conversation, isolated from every other one. */
  lastRoundFor(groupId: Identifier | null): RoundOutcome | null;
  createGroup(title: string, agentIds: Identifier[]): Promise<void>;
  updateGroup(groupId: Identifier, patch: {
    title?: string;
    turnPolicy?: Partial<Group['turnPolicy']>;
    contextWindow?: Group['contextWindow'];
    recentLimit?: number;
  }): Promise<void>;
  runRound(groupId: Identifier, eventId: string, body: string): Promise<RoundOutcome>;
  /**
   * Changes a conversation's budget, then reloads.
   *
   * Without this the composer said "Budget exhausted. Raise it to continue." and
   * there was no way to raise it: the message was true and unactionable, and the
   * hard stop could only be cleared by editing the database.
   */
  updateBudget(groupId: Identifier, patch: Partial<GroupBudget>): Promise<BudgetUpdateResult>;
  /**
   * Asks the host to cancel the round that is running for this conversation.
   *
   * The flag is observed between turns: a turn already handed to a model finishes
   * and its reply is kept, so this never loses committed messages. `busy` stays set
   * until `runRound` returns, because the round is still unwinding.
   */
  stopRound(groupId: Identifier): Promise<void>;
  /**
   * Re-asks the question that produced a reply.
   *
   * A new event id is required: the host replays an id it has already seen without
   * running new inference, so reusing the original would silently do nothing and the
   * button would look broken again.
   */
  retryRound(groupId: Identifier, body: string): Promise<RoundOutcome>;
  /**
   * Writes a backup and reports where it went.
   *
   * The host decides the location when it has a data folder; a browser-only run gets
   * the document back and downloads it. Either way the outcome is stated in words —
   * an export that silently does nothing is what this replaces.
   */
  exportData(): Promise<ExportView>;
}

export const conversationActions = {
  async refreshActivity(this: AppStore): Promise<void> {
    await pollActivity(this, () => true);
  },

  async refreshStream(this: AppStore, groupId: Identifier): Promise<void> {
    await pollStream(this, groupId, () => true);
  },

  async selectGroup(this: AppStore, groupId: Identifier): Promise<void> {
    this.set({ selectedGroupId: groupId });
  },

  lastRoundFor(this: AppStore, groupId: Identifier | null): RoundOutcome | null {
    return groupId === null ? null : this.state.lastRoundByGroup[groupId] ?? null;
  },

  async createGroup(this: AppStore, title: string, agentIds: Identifier[]): Promise<void> {
    this.set({ busy: true });
    try {
      const g = (await this.invoke(IPC_CHANNELS.groupCreate, { title, agentIds })) as Group;
      await this.refresh();
      this.set({ selectedGroupId: g.id, notice: t('notice.groupCreated', { name: title }) });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.set({ busy: false });
    }
  },

  async updateGroup(
    this: AppStore,
    groupId: Identifier,
    patch: {
      title?: string;
      turnPolicy?: Partial<Group['turnPolicy']>;
      contextWindow?: Group['contextWindow'];
      recentLimit?: number;
    },
  ): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.groupUpdate, { groupId, ...patch });
      await this.refresh();
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  },

  async runRound(this: AppStore, groupId: Identifier, eventId: string, body: string): Promise<RoundOutcome> {
    this.set({ roundBusy: true, error: null });
    // `busy` is conversation-wide and stays true across turns, between speakers
    // and while a stop unwinds. Only the host knows which agent is mid-call, so
    // poll that view for the duration of the round.
    const activityPoller = new ActivityPoller((isCurrent) => pollActivity(this, isCurrent));
    const streamPoller = new StreamPoller((isCurrent) => pollStream(this, groupId, isCurrent));
    activityPoller.start();
    streamPoller.start();
    try {
      const r = (await this.invoke(IPC_CHANNELS.groupRunRound, { groupId, eventId, body })) as {
        reason: string; detail?: string | null;
        failovers?: number;
        servedBy?: { providerId: Identifier; model: string } | null;
      };
      // The detail says *why* an adapter blocked — a bad key, a dead URL, no key at
      // all. Keep it separate: `formatStopReason` must still receive a stable reason
      // identifier it can translate, not a concatenated reason-and-detail string.
      const outcome: RoundOutcome = {
        reason: r.reason,
        detail: r.detail ?? null,
        failovers: r.failovers ?? 0,
        servedBy: r.servedBy ?? null,
      };
      await this.refresh();
      this.set({
        lastRoundByGroup: { ...this.state.lastRoundByGroup, [groupId]: outcome },
      });
      return outcome;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.set({ error: msg });
      throw e;
    } finally {
      activityPoller.stop();
      streamPoller.stop();
      // The committed reply carries the same text the preview showed; keeping the
      // preview would render that answer twice.
      const liveByGroup = { ...this.state.liveByGroup };
      delete liveByGroup[groupId];
      this.set({ roundBusy: false, activeAgentIds: [], liveByGroup });
    }
  },

  async updateBudget(
    this: AppStore,
    groupId: Identifier,
    patch: Partial<GroupBudget>,
  ): Promise<BudgetUpdateResult> {
    this.set({ busy: true, error: null });
    try {
      const r = (await this.invoke(IPC_CHANNELS.groupUpdateBudget, { groupId, ...patch })) as BudgetUpdateResult;
      await this.refresh();
      // A successful raise also resolves the outcome that blocked the composer.
      // Keeping that stale `reason: budget` would leave both send and retry disabled
      // even though the host has released the hard stop.
      const lastRoundByGroup = { ...this.state.lastRoundByGroup };
      if (!r.blocked) delete lastRoundByGroup[groupId];
      this.set({
        lastRoundByGroup,
        notice: r.blocked ? t('groups.budgetStillStopped') : t('groups.budgetUpdated'),
      });
      return r;
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      this.set({ busy: false });
    }
  },

  async stopRound(this: AppStore, groupId: Identifier): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.groupStop, { groupId });
      this.set({ notice: t('groups.stopped'), error: null });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  },

  async retryRound(this: AppStore, groupId: Identifier, body: string): Promise<RoundOutcome> {
    const eventId = makeEventId('retry');
    return this.runRound(groupId, eventId, body);
  },

  async exportData(this: AppStore): Promise<ExportView> {
    try {
      const r = await this.invoke(IPC_CHANNELS.backupExport, { confirm: true }) as {
        ok: boolean; reason: string | null; document: string | null;
        filename: string; path: string | null;
        counts: Record<string, number>; redactions: string[];
      };
      const view: ExportView = {
        ok: r.ok,
        reason: r.reason,
        filename: r.filename,
        path: r.path,
        document: r.document,
        counts: r.counts,
        redactions: r.redactions,
      };
      this.set({ notice: describeExport(view) });
      return view;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.set({ error: message });
      return { ok: false, reason: message, filename: '', path: null, document: null, counts: {}, redactions: [] };
    }
  },
} satisfies ConversationActions;
