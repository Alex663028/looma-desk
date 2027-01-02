// Minimal external store. No state library: the renderer only needs
// subscribe/snapshot semantics, and React 19's useSyncExternalStore covers it.
//
// The store is composed from domain slices in `./slices/*` (actions) and the
// domain-grouped state in `./app-state.ts`; this module owns the transport, the
// subscription and the full refresh fan-out. Slices are attached to the prototype
// below so the public `AppStore` API stays flat for every panel and test.
import type {
  Agent, AgentWorktree, Group, Message, Skill, SkillBinding, MemoryRecord, TrustedDevice, Identifier,
  PluginRecord, PluginBinding, Trigger, RateWindow, McpServerView, ToolCallAuditRecord,
  WorkTask, InjectionLog,
} from '../../contracts/domain.ts';
import type { UsageSummary } from '../../contracts/ipc.ts';
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import { t } from '../view-model/i18n.ts';
import {
  INITIAL_STATE,
  type AppState,
  type Invoker,
  type ModelView,
  type PresetView,
  type ProviderView,
} from './app-state.ts';
import { catalogActions, type CatalogActions } from './slices/catalog-slice.ts';
import { modelsActions, type ModelsActions } from './slices/models-slice.ts';
import { agentsActions, type AgentsActions } from './slices/agents-slice.ts';
import { conversationActions, type ConversationActions } from './slices/conversation-slice.ts';
import { toolsActions, type ToolsActions } from './slices/tools-slice.ts';
import { triggersActions, type TriggersActions } from './slices/triggers-slice.ts';
import { tasksActions, type TasksActions } from './slices/tasks-slice.ts';
import { memoryActions, type MemoryActions } from './slices/memory-slice.ts';
import { remoteActions, type RemoteActions } from './slices/remote-slice.ts';
import { updateActions, type UpdateActions } from './slices/update-slice.ts';
import { desktopActions, type DesktopActions } from './slices/desktop-slice.ts';

export type {
  AppState,
  Invoker,
  ModelView,
  PresetView,
  ProviderView,
  RoundOutcome,
  WorktreePeek,
} from './app-state.ts';
export { INITIAL_STATE };

export interface AppStore extends
  CatalogActions,
  ModelsActions,
  AgentsActions,
  ConversationActions,
  ToolsActions,
  TriggersActions,
  TasksActions,
  MemoryActions,
  RemoteActions,
  UpdateActions,
  DesktopActions {}

// The renderer only ever talks to the host through a single Invoker. The desktop
// window and a browser tab both use the host's loopback HTTP endpoint; the host
// injects the per-launch token into the page.
export class AppStore {
  state: AppState = INITIAL_STATE;
  listeners = new Set<() => void>();
  invoke: Invoker;
  /** The fan-out currently in flight, if any. */
  private activeRefresh: Promise<void> | null = null;
  /** One trailing fan-out shared by every refresh() call that arrived mid-flight. */
  private queuedRefresh: Promise<void> | null = null;

  constructor(invoke: Invoker) {
    this.invoke = invoke;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  getSnapshot = (): AppState => this.state;

  set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /**
   * Reloads the whole snapshot, serialised and coalesced.
   *
   * A refresh already in flight is never overlapped (an older response must not
   * overwrite a newer one), but a burst of actions — creating several agents, a
   * round settling while a task update lands — used to queue one full fan-out per
   * call. Every call made while a refresh is running now shares a single trailing
   * run, which starts after the current one finishes and therefore observes every
   * mutation that happened before the call.
   */
  refresh(): Promise<void> {
    if (this.queuedRefresh) return this.queuedRefresh;
    if (this.activeRefresh) {
      const previous = this.activeRefresh;
      const trailing = previous.then(() => this.refreshOnce(), () => this.refreshOnce());
      this.queuedRefresh = trailing;
      void trailing.finally(() => {
        if (this.queuedRefresh === trailing) this.queuedRefresh = null;
      });
      return trailing;
    }
    const run = this.refreshOnce();
    this.activeRefresh = run;
    void run.finally(() => {
      if (this.activeRefresh === run) this.activeRefresh = null;
    });
    return run;
  }

  private async refreshOnce(): Promise<void> {
    let optionalFailed = false;
    try {
      const [
        agents, groups, skills, memories, usage, remote, providers, models, presets,
        devices, worktrees, plugins, triggers, rateWindows, mcpServers, taskRows, injectionRows,
        skillBindingRows, mcpAuditRows, bindings,
      ] = await Promise.all([
        this.invoke(IPC_CHANNELS.agentList, undefined),
        this.invoke(IPC_CHANNELS.groupList, undefined),
        this.invoke(IPC_CHANNELS.skillList, undefined),
        this.invoke(IPC_CHANNELS.memoryList, undefined),
        this.invoke(IPC_CHANNELS.usageSummary, undefined),
        this.invoke(IPC_CHANNELS.remoteStatus, undefined),
        this.invoke(IPC_CHANNELS.providerList, undefined),
        this.invoke(IPC_CHANNELS.modelList, undefined),
        this.invoke(IPC_CHANNELS.modelPresets, undefined),
        // The device list is its own channel: it carries public keys, so it stays
        // off the remote surface. Without it the Remote pane could never show a
        // paired device, and revoking one was impossible from the interface.
        this.invoke(IPC_CHANNELS.remoteDevices, undefined)
          .then((r) => (r as { devices?: TrustedDevice[] } | undefined) ?? { devices: this.state.devices })
          .catch(() => { optionalFailed = true; return { devices: this.state.devices }; }),
        this.invoke(IPC_CHANNELS.worktreeList, undefined),
        this.invoke(IPC_CHANNELS.pluginList, undefined),
        this.invoke(IPC_CHANNELS.triggerList, undefined),
        // A host that cannot answer this leaves the rest of the page standing: a missing
        // window list is not a reason to blank the interface. Read-only either way.
        this.invoke(IPC_CHANNELS.modelRateWindows, undefined)
          .then((r) => (r as { windows?: RateWindow[]; at?: number } | undefined)
            ?? { windows: this.state.rateWindows, at: this.state.rateWindowsAt })
          .catch(() => {
            optionalFailed = true;
            return { windows: this.state.rateWindows, at: this.state.rateWindowsAt };
          }),
        // An optional list, degraded the same way: a host without the MCP channel
        // must not blank a page that has nothing to do with it.
        this.invoke(IPC_CHANNELS.mcpList, undefined)
          .then((r) => (Array.isArray(r) ? r as McpServerView[] : this.state.mcpServers))
          .catch(() => { optionalFailed = true; return this.state.mcpServers; }),
        // Task board and injection history are optional reads too: older hosts and
        // minimal test invokers answer nothing, and the rest of the page must stand.
        this.invoke(IPC_CHANNELS.taskList, undefined)
          .then((r) => (Array.isArray(r) ? r as WorkTask[] : this.state.tasks))
          .catch(() => { optionalFailed = true; return this.state.tasks; }),
        this.invoke(IPC_CHANNELS.memoryInjections, { limit: 100 })
          .then((r) => (Array.isArray(r) ? r as InjectionLog[] : this.state.memoryInjections))
          .catch(() => { optionalFailed = true; return this.state.memoryInjections; }),
        this.invoke(IPC_CHANNELS.skillBindings, undefined)
          .then((r) => (Array.isArray(r) ? r as SkillBinding[] : this.state.skillBindings))
          .catch(() => { optionalFailed = true; return this.state.skillBindings; }),
        this.invoke(IPC_CHANNELS.mcpAudit, undefined)
          .then((r) => (Array.isArray(r) ? r as ToolCallAuditRecord[] : this.state.mcpAudit))
          .catch(() => { optionalFailed = true; return this.state.mcpAudit; }),
        // The per-agent model bindings are a degraded list like the others: a
        // host that cannot answer them (or one slow reply) must not discard the
        // whole snapshot. It used to be awaited inside the set() literal, so a
        // rejection there landed in the outer catch and lost every other row.
        this.invoke(IPC_CHANNELS.agentBindings, undefined)
          .then((r) => (r as { bindings?: AppState['bindings'] } | undefined)?.bindings ?? this.state.bindings)
          .catch(() => { optionalFailed = true; return this.state.bindings; }),
      ]);
      const groupList = groups as Group[];
      const selected = this.state.selectedGroupId ?? groupList[0]?.id ?? null;
      // Read every timeline at once. Awaiting one group at a time made the refresh
      // cost one round trip per group in series, which is why a workspace with a few
      // conversations took visible time to redraw. A single failed history keeps the
      // previously shown messages for that group instead of rejecting the batch and
      // dropping the whole freshly fetched snapshot.
      const histories = await Promise.all(
        groupList.map(async (g) => {
          try {
            return [g.id, (await this.invoke(IPC_CHANNELS.groupHistory, { groupId: g.id })) as Message[]] as const;
          } catch {
            optionalFailed = true;
            return [g.id, this.state.messagesByGroup[g.id] ?? []] as const;
          }
        }),
      );
      const messagesByGroup: Record<Identifier, Message[]> = {};
      for (const [gid, list] of histories) messagesByGroup[gid] = list;
      // `byGroup` is the ledger's conversation view; `byAgent` is aggregated from
      // committed messages. They are different questions and must not be mixed.
      const usageSummary = usage as UsageSummary & {
        byGroup?: AppState['usageByGroup'];
        hardStops?: string[];
      };
      const providerPayload = providers as { providers: ProviderView[] };
      const modelPayload = models as { models: ModelView[] };
      // Optional feature, optional payload: a host that does not answer the plugin
      // channel must leave the rest of the page standing. Throwing here was caught
      // one level up, so the whole store landed empty and `ready` still said true.
      const pluginPayload = (plugins ?? {}) as { plugins?: PluginRecord[]; bindings?: PluginBinding[] };
      // A host that does not answer the trigger channel must leave the rest of the page
      // standing, for the same reason the plugin payload degrades: one missing list is
      // not a reason to blank the interface and still call it ready.
      const triggerPayload = Array.isArray(triggers) ? triggers as Trigger[] : [];
      this.set({
        ready: true,
        error: optionalFailed ? t('common.partialRefresh') : null,
        agents: agents as Agent[],
        groups: groupList,
        messagesByGroup,
        skills: skills as Skill[],
        skillBindings: skillBindingRows,
        memories: memories as MemoryRecord[],
        usage: usageSummary.total,
        usageByAgent: usageSummary.byAgent,
        usageByGroup: usageSummary.byGroup ?? {},
        hardStops: Array.isArray(usageSummary.hardStops) ? usageSummary.hardStops : [],
        remoteEnabled: (remote as { enabled: boolean }).enabled,
        devices: ((devices as { devices?: TrustedDevice[] }).devices ?? []),
        selectedGroupId: selected,
        providers: providerPayload.providers,
        models: modelPayload.models,
        presets: (presets as { presets: PresetView[] }).presets,
        bindings: bindings,
        worktrees: worktrees as AgentWorktree[],
        plugins: pluginPayload.plugins ?? [],
        pluginBindings: pluginPayload.bindings ?? [],
        triggers: triggerPayload,
        mcpServers: Array.isArray(mcpServers) ? mcpServers : this.state.mcpServers,
        mcpAudit: Array.isArray(mcpAuditRows) ? mcpAuditRows : this.state.mcpAudit,
        tasks: Array.isArray(taskRows) ? taskRows : this.state.tasks,
        memoryInjections: injectionRows,
        rateWindows: Array.isArray((rateWindows as { windows?: RateWindow[] }).windows)
          ? (rateWindows as { windows: RateWindow[] }).windows
          : [],
        rateWindowsAt: Number((rateWindows as { at?: number }).at) || 0,
      });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e), ready: true });
    }
  }
}

// Attach the domain actions once on the shared prototype. `Object.assign` keeps each
// slice a plain object with `this: AppStore` methods, so tests can still instantiate
// `new AppStore(invoke)` with the exact flat API they always used.
Object.assign(
  AppStore.prototype,
  catalogActions,
  modelsActions,
  agentsActions,
  conversationActions,
  toolsActions,
  triggersActions,
  tasksActions,
  memoryActions,
  remoteActions,
  updateActions,
  desktopActions,
);
