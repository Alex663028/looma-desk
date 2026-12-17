// Minimal external store. No state library: the renderer only needs
// subscribe/snapshot semantics, and React 19's useSyncExternalStore covers it.
import type {
  Agent, AgentWorktree, Group, GroupBudget, Message, Skill, MemoryRecord, AuditRecord, TrustedDevice,
  Identifier, UsageEntry, AgentModelBinding, WorktreeDiffView, WorktreeStatusView,
  PluginRecord, PluginBinding, Trigger, RateWindow, McpServerRecord, McpToolInfo, McpCallResult,
  WorkTask, TaskDispatch, MemoryScope, InjectionLog,
} from '../../contracts/domain.ts';
import type { IpcChannel, ToolchainStatus, UsageSummary } from '../../contracts/ipc.ts';
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { CatalogEntry, CatalogActionOutcome } from '../view-model/catalog-view.ts';
import { makeEventId } from '../view-model/composer.ts';
import { describeExport, type ExportView } from '../view-model/export-view.ts';
import { t } from '../view-model/i18n.ts';
import type { BudgetUpdateResult } from '../view-model/budget.ts';
import { errorMessage, failureDetail, type ActionResult } from '../view-model/action-feedback.ts';

/**
 * How often the UI asks the host who is mid-turn while a round runs.
 *
 * A round can take minutes, so a single read at start would never show the
 * second and third agent working. 750 ms is short enough to feel live and long
 * enough that the loopback read is negligible next to an inference call.
 */
const ACTIVITY_POLL_MS = 750;

/**
 * How often the UI asks for the answer text being streamed.
 *
 * Short enough for a model's tokens to appear as they arrive, long enough that the
 * loopback read is negligible next to the provider call it is observing.
 */
const STREAM_POLL_MS = 250;

export interface RoundOutcome {
  /** Stable stop-reason identifier, kept separate so translation still works. */
  reason: string;
  /** Adapter-specific explanation; never folded into the reason identifier. */
  detail: string | null;
  /** How many turns the configured fallback model answered for this round. */
  failovers: number;
  /** The model behind the latest committed reply, after any failover. */
  servedBy: { providerId: Identifier; model: string } | null;
}

export interface ProviderView {
  id: string;
  label: string;
  protocol: string;
  baseUrl: string;
  local: boolean;
  credentialRef: string | null;
  hasCredential: boolean;
}

export interface ModelView {
  providerId: string;
  model: string;
  label: string;
  priceLabel: string;
  contextWindow: number | null;
}

export interface PresetView {
  id: string;
  label: string;
  protocol: string;
  baseUrl: string;
  local: boolean;
  hint: string;
}

/**
 * An open look at one worktree.
 *
 * Kept in the store rather than in the panel's local state: the file list and the
 * diff arrive from two separate host calls, and a panel re-render in between must not
 * lose the file whose text is still on its way.
 */
export interface WorktreePeek {
  worktreeId: Identifier;
  status: WorktreeStatusView;
  /** the half of the change being shown: the index, or the working tree */
  selected: { file: string; staged: boolean } | null;
  diff: WorktreeDiffView | null;
}

export interface AppState {
  ready: boolean;
  error: string | null;
  agents: Agent[];
  /**
   * Agents the host says are inside an adapter call right now.
   *
   * Separate from each agent's configured roster state: an agent can be
   * configured idle and still be answering a turn this second.
   */
  activeAgentIds: Identifier[];
  /**
   * The answer a model is producing right now, per running group.
   *
   * Cleared when the round settles: the committed message then carries the same
   * text, and keeping both would render the reply twice.
   */
  liveByGroup: Record<Identifier, { agentId: Identifier; text: string }>;
  groups: Group[];
  messagesByGroup: Record<Identifier, Message[]>;
  selectedGroupId: Identifier | null;
  skills: Skill[];
  memories: MemoryRecord[];
  remoteEnabled: boolean;
  devices: TrustedDevice[];
  audit: AuditRecord[];
  usage: UsageEntry;
  usageByAgent: Record<string, UsageEntry>;
  usageByGroup: Record<string, UsageEntry>;
  /** groups whose ledger hard stop survived a restart or an earlier round */
  hardStops: string[];
  /** the latest completed round for each conversation; switching groups cannot leak one */
  lastRoundByGroup: Record<string, RoundOutcome>;
  providers: ProviderView[];
  models: ModelView[];
  presets: PresetView[];
  bindings: Record<Identifier, AgentModelBinding>;
  /** per-agent git worktrees, as the host persisted them */
  worktrees: AgentWorktree[];
  /** the worktree form's last failure; kept off the page-wide banner */
  worktreeError: string | null;
  worktreeBusy: boolean;
  /** the worktree whose changes are open, if any */
  worktreePeek: WorktreePeek | null;
  worktreePeekBusy: boolean;
  worktreePeekError: string | null;
  /** installed adapter plugins, and which agent each one answers for */
  plugins: PluginRecord[];
  pluginBindings: PluginBinding[];
  pluginBusy: boolean;
  /** the plugin form's last failure; kept off the page-wide banner */
  pluginError: string | null;
  /** external tool servers installed through a manifest, and their cached tool lists */
  mcpServers: McpServerRecord[];
  mcpTools: Record<Identifier, McpToolInfo[]>;
  mcpCallResult: { serverId: Identifier; tool: string; text: string; isError: boolean } | null;
  mcpBusy: boolean;
  /** the MCP form's last failure; kept off the page-wide banner */
  mcpError: string | null;
  /** tasks and their loaded dispatch histories */
  tasks: WorkTask[];
  taskDispatches: Record<Identifier, TaskDispatch[]>;
  taskBusy: boolean;
  /** the task form's last failure; kept off the page-wide banner */
  taskError: string | null;
  /** what memory recall injected, newest first; loaded on demand */
  memoryInjections: InjectionLog[];
  memoryBusy: boolean;
  /** the memory form's last failure; kept off the page-wide banner */
  memoryError: string | null;
  /** schedules and webhooks that start a round on their own */
  triggers: Trigger[];
  /**
   * Providers currently in their own "not before" window, soonest first.
   *
   * Kept in the store, not derived from a provider: it is a fact about the last few
   * minutes, and the settings page has to be able to explain a turn that came back from
   * the fallback without the person guessing.
   */
  rateWindows: RateWindow[];
  /** the host's clock when `rateWindows` was read; 0 before the first read */
  rateWindowsAt: number;
  triggerBusy: boolean;
  /** the trigger form's last failure; kept off the page-wide banner */
  triggerError: string | null;
  /** installable agent CLIs and their local state; loaded on demand */
  catalog: CatalogEntry[];
  catalogError: string | null;
  /** id of the package whose install/update/remove is running, for a per-row spinner */
  catalogBusyId: string | null;
  /** the outcome of the last catalog action, shown in the panel */
  catalogResult: CatalogActionOutcome | null;
  /** the private Node.js runtime, when the platform supports one */
  runtime: { kind: string; version: string | null; path: string | null; detail: string; latestLts: string | null } | null;
  /** Runtime reads have their own error: a catalog failure must not mislabel them. */
  runtimeError: string | null;
  runtimeBusy: boolean;
  /** where node/npm were found when PATH does not reach them */
  toolchain: ToolchainStatus | null;
  /** Toolchain reads/writes fail independently of the catalog and private runtime. */
  toolchainError: string | null;
  /** the toolchain card's directory input, so an edit never silently drops saved dirs */
  dirsInput: string;
  toolchainBusy: boolean;
  /**
   * What the host actually does with secrets, or null while unknown.
   *
   * The renderer must not guess: "held in memory only" is a claim about where a key
   * lives, and a wrong one sends people looking for a bug that is not there. Null
   * covers both "not asked yet" and "the host could not be asked".
   */
  credentials: { refs: string[]; persistent: boolean } | null;
  modelTest: { ok: boolean; detail: string } | null;
  pairing: { svg: string | null; code: string | null; url?: string; fingerprint?: string } | null;
  remoteError: string | null;
  busy: boolean;
  notice: string | null;
}

export const INITIAL_STATE: AppState = {
  ready: false,
  error: null,
  agents: [],
  activeAgentIds: [],
  liveByGroup: {},
  groups: [],
  messagesByGroup: {},
  selectedGroupId: null,
  skills: [],
  memories: [],
  remoteEnabled: false,
  devices: [],
  audit: [],
  usage: { tokensIn: 0, tokensOut: 0, cost: 0 },
  usageByAgent: {},
  usageByGroup: {},
  hardStops: [],
  lastRoundByGroup: {},
  providers: [],
  models: [],
  presets: [],
  bindings: {},
  worktrees: [],
  worktreeError: null,
  worktreeBusy: false,
  worktreePeek: null,
  worktreePeekBusy: false,
  worktreePeekError: null,
  plugins: [],
  pluginBindings: [],
  pluginBusy: false,
  pluginError: null,
  mcpServers: [],
  mcpTools: {},
  mcpCallResult: null,
  mcpBusy: false,
  mcpError: null,
  tasks: [],
  taskDispatches: {},
  taskBusy: false,
  taskError: null,
  memoryInjections: [],
  memoryBusy: false,
  memoryError: null,
  triggers: [],
  rateWindows: [],
  rateWindowsAt: 0,
  triggerBusy: false,
  triggerError: null,
  catalog: [],
  catalogError: null,
  catalogBusyId: null,
  catalogResult: null,
  runtime: null,
  runtimeError: null,
  runtimeBusy: false,
  toolchain: null,
  toolchainError: null,
  dirsInput: '',
  toolchainBusy: false,
  credentials: null,
  modelTest: null,
  pairing: null,
  remoteError: null,
  busy: false,
  notice: null,
};

export type Invoker = <K extends IpcChannel>(channel: K, payload: unknown) => Promise<unknown>;

// The renderer only ever talks to the host through a single Invoker. The desktop
// window and a browser tab both use the host's loopback HTTP endpoint; the host
// injects the per-launch token into the page.
export class AppStore {
  state: AppState = INITIAL_STATE;
  listeners = new Set<() => void>();
  invoke: Invoker;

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

  /** Reads the catalog. Never runs an installer. */
  async loadCatalog(): Promise<void> {
    try {
      this.set({ busy: true, catalogError: null });
      const result = await this.invoke(IPC_CHANNELS.agentCatalogList, undefined) as { entries: CatalogEntry[] };
      this.set({ catalog: result.entries, busy: false });
    } catch (e) {
      this.set({ catalogError: e instanceof Error ? e.message : String(e), busy: false });
    }
  }

  /** The exact command an install/uninstall would run, for showing first. */
  async catalogPlan(id: string): Promise<{ install: string; uninstall: string; check: string; needsConfirmation: boolean }> {
    return this.invoke(IPC_CHANNELS.agentCatalogPlan, { id }) as Promise<{
      install: string; uninstall: string; check: string; needsConfirmation: boolean;
    }>;
  }

  async catalogInstall(id: string): Promise<void> {
    await this.runCatalogAction(IPC_CHANNELS.agentCatalogInstall, id, 'store.notice.installed');
  }

  async catalogUpdate(id: string): Promise<void> {
    await this.runCatalogAction(IPC_CHANNELS.agentCatalogUpdate, id, 'store.notice.updated');
  }

  async catalogRemove(id: string): Promise<void> {
    await this.runCatalogAction(IPC_CHANNELS.agentCatalogRemove, id, 'store.notice.removed');
  }

  private async runCatalogAction(
    channel:
      | typeof IPC_CHANNELS.agentCatalogInstall
      | typeof IPC_CHANNELS.agentCatalogUpdate
      | typeof IPC_CHANNELS.agentCatalogRemove,
    id: string,
    successKey: string,
  ): Promise<void> {
    // The previous result is cleared first so a stale message cannot be mistaken for
    // the outcome of this attempt.
    this.set({ busy: true, catalogBusyId: id, catalogError: null, catalogResult: null, notice: null });
    try {
      // The interface already asked the person to confirm, and shows the exact
      // command; the host cannot see that dialog. Sending the confirmation token is
      // what makes the gate real for a caller that skipped the dialog.
      const result = await this.invoke(channel, { id, confirm: true }) as {
        ok: boolean; detail: string; command: string;
      };
      const outcome = {
        id,
        ok: result.ok,
        detail: result.detail,
        command: result.command,
      };
      // Re-read first: loadCatalog() clears catalogError on success, so setting the
      // failure message before it would erase the very thing being reported.
      await this.loadCatalog();
      this.set({
        busy: false,
        catalogBusyId: null,
        catalogResult: outcome,
        // A false host result is still a failure. Never let it produce a success
        // toast merely because the command returned normally.
        notice: result.ok ? `${t(successKey)}：${result.detail}` : null,
        catalogError: result.ok ? this.state.catalogError : result.detail,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.set({
        busy: false,
        catalogBusyId: null,
        catalogError: message,
        catalogResult: { id, ok: false, detail: message, command: '' },
      });
    }
  }

  /** Reloads every independent data source shown by the Store pane. */
  async loadStore(): Promise<void> {
    await Promise.all([this.loadRuntime(), this.loadCatalog(), this.loadToolchain()]);
  }

  /** Reads the private runtime's state. */
  async loadRuntime(): Promise<void> {
    try {
      const runtime = await this.invoke(IPC_CHANNELS.runtimeStatus, undefined) as AppState['runtime'];
      this.set({ runtime, runtimeError: null });
    } catch (e) {
      this.set({ runtimeError: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Downloads the private runtime and refreshes everything that depends on it. */
  async installRuntime(): Promise<void> {
    this.set({ runtimeBusy: true, catalogResult: null, runtimeError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.runtimeInstall, {}) as {
        ok: boolean; detail: string; version: string | null;
      };
      this.set({
        runtimeBusy: false,
        catalogResult: { id: 'runtime', ok: result.ok, detail: result.detail, command: 'nodejs.org' },
      });
      await this.loadRuntime();
      await this.loadCatalog();
      // A successful status read must not erase the install failure the person just
      // needs to see. Reapply it only after the follow-up reads have settled.
      if (!result.ok) this.set({ runtimeError: result.detail });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.set({
        runtimeBusy: false,
        runtimeError: message,
        catalogResult: { id: 'runtime', ok: false, detail: message, command: '' },
      });
    }
  }

  /** Writes the toolchain card's directory input. */
  setDirsInput(value: string): void {
    this.set({ dirsInput: value });
  }

  /** Reads where node/npm were found, so a "missing npm" message is actionable. */
  async loadToolchain(): Promise<void> {
    try {
      const toolchain = (await this.invoke(IPC_CHANNELS.toolchainStatus, undefined)) as AppState['toolchain'] | null;
      this.set({ toolchain, toolchainError: null, dirsInput: toolchain ? toolchain.dirs.join(';') : '' });
    } catch (e) {
      this.set({ toolchainError: errorMessage(e) });
    }
  }

  /**
   * Remembers directories to search for node/npm, then re-reads the state.
   * An empty list clears them, so the app goes back to searching PATH only.
   */
  async setToolchainDirs(dirs: string[]): Promise<void> {
    this.set({ toolchainBusy: true, toolchainError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.toolchainSetDirs, { dirs }) as ToolchainStatus & { ok: boolean };
      // Report the state the host answered with, so the person sees the effect
      // without waiting for the follow-up reads. A failed read must not erase it.
      const { ok: writeOk, ...toolchain } = result;
      this.set({ toolchainBusy: false, toolchain, dirsInput: toolchain.dirs.join(';') });
      await this.loadToolchain();
      await this.loadCatalog();
      this.set({
        catalogResult: {
          id: 'toolchain',
          ok: writeOk,
          detail: writeOk
            ? (result.node && result.npm ? t('store.toolchainFound') : t('store.toolchainMissing'))
            : t('store.toolchainNotSaved'),
          command: '',
        },
        // Host refusals are failures too, even if a later read succeeds.
        toolchainError: writeOk ? this.state.toolchainError : t('store.toolchainNotSaved'),
      });
    } catch (e) {
      const message = errorMessage(e);
      this.set({
        toolchainBusy: false,
        toolchainError: message,
        catalogResult: { id: 'toolchain', ok: false, detail: t('store.toolchainNotSaved'), command: '' },
      });
    }
  }

  /**
   * Reads where secrets live, so the interface can say it truthfully.
   *
   * Deliberately separate from `refresh()`: the remote gateway does not expose this
   * channel to a paired phone, so a rejection here must not take the whole refresh
   * (and the screen) down with it. An unreadable answer stays `null` — unknown, not
   * "memory only".
   */
  async loadCredentials(): Promise<void> {
    try {
      const status = await this.invoke(IPC_CHANNELS.credentialStatus, undefined) as {
        refs: string[]; persistent: boolean;
      };
      this.set({ credentials: { refs: status.refs, persistent: status.persistent === true } });
    } catch {
      this.set({ credentials: null });
    }
  }

  /**
   * Reads who the host has inside an adapter call.
   *
   * Best-effort: a failed poll must not surface an error banner over a round
   * that is still running, and the next tick will try again.
   */
  async refreshActivity(): Promise<void> {
    try {
      const r = (await this.invoke(IPC_CHANNELS.agentActivity, undefined)) as { active?: Identifier[] } | undefined;
      this.set({ activeAgentIds: r?.active ?? [] });
    } catch {
      // ignored by design
    }
  }

  /**
   * Reads the answer text currently being streamed for one group.
   *
   * Best-effort for the same reason as activity: a missed poll must not put an
   * error banner over a round that is still running.
   */
  /**
   * Re-reads only the trigger list.
   *
   * A trigger fires on the host (a timer or an incoming webhook), not in reply to
   * anything clicked here, so nothing in this window knows the counters moved. The
   * full `refresh()` is too heavy for a focus or a poll; this reads the one list.
   */
  async refreshTriggers(): Promise<void> {
    try {
      const result = await this.invoke(IPC_CHANNELS.triggerList, undefined);
      if (Array.isArray(result)) this.set({ triggers: result as Trigger[] });
    } catch {
      // A transient read failure leaves the list already on screen in place.
    }
  }

  async refreshStream(groupId: Identifier): Promise<void> {
    try {
      const r = (await this.invoke(IPC_CHANNELS.groupStream, { groupId })) as
        { agentId: Identifier; text: string } | null;
      const current = this.state.liveByGroup[groupId];
      const next = r && r.text ? r : null;
      // The poll runs every 250 ms while a round is open. When the text has not
      // changed there is nothing to show, so skip the notification instead of
      // re-rendering every subscriber four times a second.
      if (next === null ? current === undefined : current?.agentId === next.agentId && current?.text === next.text) {
        return;
      }
      const liveByGroup = { ...this.state.liveByGroup };
      if (next) liveByGroup[groupId] = next;
      else delete liveByGroup[groupId];
      this.set({ liveByGroup });
    } catch {
      // ignored by design
    }
  }

  async refresh(): Promise<void> {
    try {
      const [agents, groups, skills, memories, usage, remote, providers, models, presets, devices, worktrees, plugins, triggers, rateWindows, mcpServers, taskRows, injectionRows] = await Promise.all([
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
          .then((r) => (r as { devices?: TrustedDevice[] } | undefined) ?? { devices: [] })
          .catch(() => ({ devices: [] })),
        this.invoke(IPC_CHANNELS.worktreeList, undefined),
        this.invoke(IPC_CHANNELS.pluginList, undefined),
        this.invoke(IPC_CHANNELS.triggerList, undefined),
        // A host that cannot answer this leaves the rest of the page standing: a missing
        // window list is not a reason to blank the interface. Read-only either way.
        this.invoke(IPC_CHANNELS.modelRateWindows, undefined)
          .then((r) => (r as { windows?: RateWindow[] } | undefined) ?? { windows: [] })
          .catch(() => ({ windows: [] as RateWindow[] })),
        // An optional list, degraded the same way: a host without the MCP channel
        // must not blank a page that has nothing to do with it.
        this.invoke(IPC_CHANNELS.mcpList, undefined)
          .then((r) => (Array.isArray(r) ? r as McpServerRecord[] : [] as McpServerRecord[]))
          .catch(() => [] as McpServerRecord[]),
        // Task board and injection history are optional reads too: older hosts and
        // minimal test invokers answer nothing, and the rest of the page must stand.
        this.invoke(IPC_CHANNELS.taskList, undefined)
          .then((r) => (Array.isArray(r) ? r as WorkTask[] : [] as WorkTask[]))
          .catch(() => [] as WorkTask[]),
        this.invoke(IPC_CHANNELS.memoryInjections, { limit: 100 })
          .then((r) => (Array.isArray(r) ? r as InjectionLog[] : [] as InjectionLog[]))
          .catch(() => [] as InjectionLog[]),
      ]);
      const groupList = groups as Group[];
      const selected = this.state.selectedGroupId ?? groupList[0]?.id ?? null;
      // Read every timeline at once. Awaiting one group at a time made the refresh
      // cost one round trip per group in series, which is why a workspace with a few
      // conversations took visible time to redraw.
      const histories = await Promise.all(
        groupList.map(async (g) => [g.id, (await this.invoke(IPC_CHANNELS.groupHistory, { groupId: g.id })) as Message[]] as const),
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
        error: null,
        agents: agents as Agent[],
        groups: groupList,
        messagesByGroup,
        skills: skills as Skill[],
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
        bindings: (await this.invoke(IPC_CHANNELS.agentBindings, undefined) as { bindings: AppState['bindings'] }).bindings,
        worktrees: worktrees as AgentWorktree[],
        plugins: pluginPayload.plugins ?? [],
        pluginBindings: pluginPayload.bindings ?? [],
        triggers: triggerPayload,
        mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
        tasks: taskRows,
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

  async addProvider(input: { label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean }): Promise<{ ok: boolean; providerId: string | null; detail: string }> {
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
  }

  /**
   * Registers several models in one go. Used after discovery: the person picked
   * the ids, so the app adds the whole selection behind a single busy cycle.
   * Every id is attempted even if one fails, and the failures are named: a
   * partial success must not look like a total one either way.
   */
  async addModels(providerId: Identifier, models: string[]): Promise<ActionResult> {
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
      return this.actionFailure(e);
    } finally {
      this.set({ busy: false });
    }
  }

  async removeProvider(providerId: Identifier): Promise<ActionResult> {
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
      return this.actionFailure(e);
    }
  }

  async addModel(providerId: Identifier, model: string): Promise<ActionResult> {
    this.set({ busy: true, error: null });
    try {
      await this.invoke(IPC_CHANNELS.modelAdd, { providerId, model });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return this.actionFailure(e);
    } finally {
      this.set({ busy: false });
    }
  }

  async removeModel(providerId: Identifier, model: string): Promise<ActionResult> {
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
      return this.actionFailure(e);
    }
  }

  async setKey(ref: string, secret: string): Promise<ActionResult> {
    this.set({ error: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.credentialSet, { ref, secret }) as { persistent: boolean };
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
      return this.actionFailure(e);
    }
  }

  async clearKey(ref: string): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.credentialClear, { ref });
      await this.loadCredentials();
      await this.refresh();
      this.set({ notice: t('models.keyCleared') });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Pulls the model ids a provider publishes for a URL + key the person typed.
   *
   * Deliberately does not set the global `busy` flag: discovery is a local form
   * action, and locking the whole app while a remote endpoint answers would make
   * every other pane feel frozen. The panel keeps its own spinner from the promise.
   */
  async discoverModels(input: {
    baseUrl?: string; apiKey?: string; credentialRef?: string | null;
    providerId?: Identifier; protocol?: string;
  }): Promise<{ ok: boolean; models: string[]; protocol: string; detail: string }> {
    try {
      const r = await this.invoke(IPC_CHANNELS.modelDiscover, input) as {
        ok: boolean; models: string[]; protocol: string; detail: string;
      };
      return { ok: r.ok, models: r.models, protocol: r.protocol, detail: r.detail };
    } catch (e) {
      return { ok: false, models: [], protocol: '', detail: errorMessage(e) };
    }
  }

  async testProvider(providerId: Identifier, model: string): Promise<void> {
    this.set({ busy: true, modelTest: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.providerTest, { providerId, model }) as { ok: boolean; detail: string; latencyMs: number };
      this.set({ modelTest: { ok: r.ok, detail: `${r.detail} (${r.latencyMs}ms)` } });
    } catch (e) {
      this.set({ modelTest: { ok: false, detail: e instanceof Error ? e.message : String(e) } });
    } finally {
      this.set({ busy: false });
    }
  }

  /**
   * Tests the add-form draft (URL + key typed but not saved).
   *
   * Deliberately does not touch the global `busy` flag or `modelTest`: this is a
   * local form action with its own spinner, same as discovery. The returned value
   * is for the panel, not the global notice area.
   */
  async testProviderDraft(input: {
    baseUrl: string; apiKey?: string; credentialRef?: string | null;
    protocol?: string; model: string;
  }): Promise<{ ok: boolean; detail: string }> {
    try {
      const r = await this.invoke(IPC_CHANNELS.providerTest, input) as { ok: boolean; detail: string; latencyMs: number };
      return { ok: r.ok, detail: `${r.detail} (${r.latencyMs}ms)` };
    } catch (e) {
      return { ok: false, detail: errorMessage(e) };
    }
  }

  async bindModel(agentId: Identifier, providerId: Identifier | null, model: string | null): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.agentBindModel, { agentId, providerId, model });
      await this.refresh();
      this.set({
        notice: providerId ? t('models.boundNotice', { model: model ?? '' }) : t('models.offlineNotice'),
      });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Sets or clears the second model an agent may be served by. */
  async bindFallbackModel(agentId: Identifier, providerId: Identifier | null, model: string | null): Promise<void> {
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
  }

  async selectGroup(groupId: Identifier): Promise<void> {
    this.set({ selectedGroupId: groupId });
  }

  /** The last round for the selected conversation, isolated from every other one. */
  lastRoundFor(groupId: Identifier | null): RoundOutcome | null {
    return groupId === null ? null : this.state.lastRoundByGroup[groupId] ?? null;
  }

  /**
   * Installs a plugin from the manifest text the person pasted.
   *
   * The document goes over the wire as text rather than as an object: the host parses
   * it, so a missing comma is reported as "not valid JSON" instead of arriving as a
   * shape that fails a type check somewhere further in.
   */
  async installPlugin(document: string): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginInstall, { document });
      await this.refresh();
      this.set({ notice: t('plugins.installed') });
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  }

  async setPluginEnabled(pluginId: Identifier, enabled: boolean): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginEnable, { pluginId, enabled });
      await this.refresh();
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  }

  async removePlugin(pluginId: Identifier): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.pluginRemove, { pluginId }) as { removed: boolean; unbound: number };
      await this.refresh();
      this.set({ notice: t('plugins.removed') });
      // A removal that silently took an agent's route away is the one outcome a person
      // must be told about; the count comes from the host, not from the local list.
      if (result.unbound > 0) this.set({ notice: t('plugins.removedUnbound', { n: result.unbound }) });
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  }

  /** Points an agent at a plugin, or back at nothing. */
  async bindAgentPlugin(agentId: Identifier, pluginId: Identifier | null): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginBind, { agentId, pluginId });
      await this.refresh();
      const plugin = pluginId === null ? null : this.state.plugins.find((p) => p.pluginId === pluginId);
      this.set({
        notice: plugin ? t('plugins.bound', { name: plugin.name }) : t('plugins.unbound'),
      });
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  }

  /**
   * Installs an MCP server from the manifest text the person pasted.
   *
   * The document goes over the wire as text, so a missing brace is reported as
   * "not valid JSON" by the host rather than as a shape error locally.
   */
  async installMcpServer(document: string): Promise<boolean> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      await this.invoke(IPC_CHANNELS.mcpInstall, { document });
      await this.refresh();
      this.set({ notice: t('mcp.installed') });
      return true;
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
      return false;
    } finally {
      this.set({ mcpBusy: false });
    }
  }

  async setMcpEnabled(serverId: Identifier, enabled: boolean): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      await this.invoke(IPC_CHANNELS.mcpEnable, { serverId, enabled });
      const mcpTools = { ...this.state.mcpTools };
      const mcpCallResult = this.state.mcpCallResult?.serverId === serverId ? null : this.state.mcpCallResult;
      if (!enabled) delete mcpTools[serverId];
      this.set({ mcpTools, mcpCallResult });
      await this.refresh();
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  }

  async removeMcpServer(serverId: Identifier): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpRemove, { serverId }) as { removed?: boolean };
      const failure = failureDetail(result);
      if (failure) {
        this.set({ mcpError: failure });
        return;
      }
      const mcpTools = { ...this.state.mcpTools };
      delete mcpTools[serverId];
      const mcpCallResult = this.state.mcpCallResult?.serverId === serverId ? null : this.state.mcpCallResult;
      this.set({ mcpTools, mcpCallResult });
      await this.refresh();
      this.set({ notice: t('mcp.removed') });
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  }

  /** Asks a server for its tool list; cached per server until disabled or removed. */
  async loadMcpTools(serverId: Identifier): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpTools, { serverId });
      const list = Array.isArray(result) ? result as McpToolInfo[] : [];
      this.set({ mcpTools: { ...this.state.mcpTools, [serverId]: list } });
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  }

  /** Calls one tool and keeps the outcome, error text included, for the call card. */
  async callMcpTool(
    serverId: Identifier,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null, mcpCallResult: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpCall, { serverId, tool, args }) as McpCallResult | undefined;
      this.set({
        mcpCallResult: {
          serverId,
          tool,
          text: typeof result?.text === 'string' ? result.text : '',
          isError: result?.isError === true,
        },
      });
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  }

  /**
   * Creates a trigger.
   *
   * The reply is returned rather than only stored: a webhook secret exists in the clear
   * exactly once, and the card has to show it in the same interaction that created it.
   */
  async createTrigger(input: {
    groupId: Identifier; prompt: string; kind: 'interval' | 'webhook'; intervalMs?: number;
  }): Promise<{ ok: boolean; secret: string | null; hookPath: string; detail: string }> {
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
  }

  async setTriggerEnabled(triggerId: Identifier, enabled: boolean): Promise<void> {
    this.set({ triggerBusy: true, triggerError: null });
    try {
      await this.invoke(IPC_CHANNELS.triggerUpdate, { triggerId, enabled });
      await this.refresh();
    } catch (e) {
      this.set({ triggerError: errorMessage(e) });
    } finally {
      this.set({ triggerBusy: false });
    }
  }

  async removeTrigger(triggerId: Identifier): Promise<void> {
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
  }

  /**
   * Fires one trigger by hand.
   *
   * A round already running is reported as a wait, not as a failure: the host keeps the
   * trigger's slot and the scheduler will fire it as soon as the group is free.
   */
  async runTrigger(triggerId: Identifier): Promise<void> {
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
  }

  async createAgent(displayName: string, persona: string): Promise<void> {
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
  }

  async createWorktree(agentId: Identifier, repoPath: string): Promise<void> {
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
  }

  async removeWorktree(worktreeId: Identifier): Promise<void> {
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
  }

  /**
   * Reads what a worktree currently holds.
   *
   * Read-only: opening this view cannot change the agent's checkout, and closing it
   * forgets the diff rather than caching it, so a stale patch is never shown as if it
   * were current.
   */
  async openWorktree(worktreeId: Identifier): Promise<void> {
    this.set({ worktreePeekBusy: true, worktreePeekError: null });
    try {
      const status = await this.invoke(IPC_CHANNELS.worktreeStatus, { worktreeId }) as WorktreeStatusView;
      this.set({ worktreePeek: { worktreeId, status, selected: null, diff: null } });
    } catch (e) {
      this.set({ worktreePeekError: errorMessage(e) });
    } finally {
      this.set({ worktreePeekBusy: false });
    }
  }

  async openWorktreeFile(worktreeId: Identifier, file: string, staged: boolean): Promise<void> {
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
  }

  closeWorktree(): void {
    this.set({ worktreePeek: null, worktreePeekError: null });
  }

  async createGroup(title: string, agentIds: Identifier[]): Promise<void> {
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
  }

  async runRound(groupId: Identifier, eventId: string, body: string): Promise<RoundOutcome> {
    this.set({ busy: true, error: null });
    // `busy` is conversation-wide and stays true across turns, between speakers
    // and while a stop unwinds. Only the host knows which agent is mid-call, so
    // poll that view for the duration of the round.
    const timer = setInterval(() => { void this.refreshActivity(); }, ACTIVITY_POLL_MS);
    const streamTimer = setInterval(() => { void this.refreshStream(groupId); }, STREAM_POLL_MS);
    void this.refreshActivity();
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
      clearInterval(timer);
      clearInterval(streamTimer);
      // The committed reply carries the same text the preview showed; keeping the
      // preview would render that answer twice.
      const liveByGroup = { ...this.state.liveByGroup };
      delete liveByGroup[groupId];
      this.set({ busy: false, activeAgentIds: [], liveByGroup });
    }
  }

  /**
   * Changes a conversation's budget, then reloads.
   *
   * Without this the composer said "Budget exhausted. Raise it to continue." and
   * there was no way to raise it: the message was true and unactionable, and the
   * hard stop could only be cleared by editing the database.
   */
  async updateBudget(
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
  }

  /**
   * Asks the host to cancel the round that is running for this conversation.
   *
   * The flag is observed between turns: a turn already handed to a model finishes
   * and its reply is kept, so this never loses committed messages. `busy` stays set
   * until `runRound` returns, because the round is still unwinding.
   */
  async stopRound(groupId: Identifier): Promise<void> {
    try {
      await this.invoke(IPC_CHANNELS.groupStop, { groupId });
      this.set({ notice: t('groups.stopped'), error: null });
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Re-asks the question that produced a reply.
   *
   * A new event id is required: the host replays an id it has already seen without
   * running new inference, so reusing the original would silently do nothing and the
   * button would look broken again.
   */
  async retryRound(groupId: Identifier, body: string): Promise<RoundOutcome> {
    const eventId = makeEventId('retry');
    return this.runRound(groupId, eventId, body);
  }

  /**
   * Writes a backup and reports where it went.
   *
   * The host decides the location when it has a data folder; a browser-only run gets
   * the document back and downloads it. Either way the outcome is stated in words —
   * an export that silently does nothing is what this replaces.
   */
  async exportData(): Promise<ExportView> {
    try {
      const r = await this.invoke(IPC_CHANNELS.backupExport, undefined) as {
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
  }

  // ---- tasks ----------------------------------------------------------------

  /** Re-reads the task board; a failed read leaves the previous list standing. */
  async refreshTasks(): Promise<void> {
    try {
      const result = await this.invoke(IPC_CHANNELS.taskList, undefined);
      if (Array.isArray(result)) this.set({ tasks: result as WorkTask[] });
    } catch {
      // optional read; keep what is already shown
    }
  }

  async loadTaskDispatches(taskId: Identifier): Promise<ActionResult> {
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
  }

  async createTask(input: {
    groupId: Identifier;
    title: string;
    detail?: string;
    ownerAgentId?: Identifier | null;
    dependsOn?: Identifier[];
  }): Promise<ActionResult> {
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
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async updateTask(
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
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async removeTask(taskId: Identifier): Promise<ActionResult> {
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
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async dispatchTask(taskId: Identifier, agentId: Identifier): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskDispatch, { taskId, agentId }) as TaskDispatch | undefined;
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      await this.reloadDispatchesIfLoaded(taskId);
      this.set({ notice: t('tasks.notice.dispatched') });
      return { ok: true, detail: '' };
    } catch (e) {
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async runTask(taskId: Identifier): Promise<ActionResult> {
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
      await this.reloadDispatchesIfLoaded(taskId);
      if (reason === 'completed') {
        this.set({ notice: t('tasks.notice.completed') });
        return { ok: true, detail: '' };
      }
      const detail = result?.detail || reason || t('common.actionFailed');
      const message = t('tasks.notice.failed', { detail });
      this.set({ taskError: message });
      return { ok: false, detail: message };
    } catch (e) {
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async completeTask(taskId: Identifier, dispatchId: Identifier, note?: string): Promise<ActionResult> {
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
      await this.reloadDispatchesIfLoaded(taskId);
      this.set({ notice: t('tasks.notice.completed') });
      return { ok: true, detail: '' };
    } catch (e) {
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async blockTask(taskId: Identifier, reason: string): Promise<ActionResult> {
    this.set({ taskBusy: true, taskError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.taskBlock, { taskId, reason: reason.trim() });
      const failure = failureDetail(result);
      if (failure) {
        this.set({ taskError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      await this.reloadDispatchesIfLoaded(taskId);
      this.set({ notice: t('tasks.notice.blocked') });
      return { ok: true, detail: '' };
    } catch (e) {
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  async unblockTask(taskId: Identifier): Promise<ActionResult> {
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
      return this.taskFailure(e);
    } finally {
      this.set({ taskBusy: false });
    }
  }

  private taskFailure(error: unknown): ActionResult {
    const detail = errorMessage(error);
    this.set({ taskError: detail });
    return { ok: false, detail };
  }

  private async reloadDispatchesIfLoaded(taskId: Identifier): Promise<void> {
    if (!(taskId in this.state.taskDispatches)) return;
    try {
      const result = await this.invoke(IPC_CHANNELS.taskDispatches, { taskId });
      if (Array.isArray(result)) {
        this.set({ taskDispatches: { ...this.state.taskDispatches, [taskId]: result as TaskDispatch[] } });
      }
    } catch {
      // keep the cached attempts; the next explicit load retries
    }
  }

  // ---- memory ---------------------------------------------------------------

  async writeMemory(text: string, scope: string): Promise<ActionResult> {
    try {
      await this.invoke(IPC_CHANNELS.memoryWrite, { text, scope });
      await this.refresh();
      return { ok: true, detail: '' };
    } catch (e) {
      return this.actionFailure(e);
    }
  }

  async forgetMemory(recordId: Identifier): Promise<ActionResult> {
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
      return this.actionFailure(e);
    }
  }

  async editMemory(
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
  }

  async clearMemories(filter?: { scope?: MemoryScope; ownerId?: Identifier; groupId?: Identifier }): Promise<ActionResult> {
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
  }

  async exportMemories(): Promise<{ ok: boolean; filename: string; document: string | null; detail: string }> {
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
  }

  async startRemote(): Promise<void> {
    this.set({ remoteError: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.remoteStart, undefined) as { ok: boolean; reason?: string };
      if (!r.ok) {
        this.set({ remoteError: r.reason ?? t('remote.startFailed') });
        return;
      }
      await this.refresh();
      await this.showPairing();
    } catch (e) {
      this.set({ remoteError: e instanceof Error ? e.message : String(e) });
    }
  }

  async showPairing(): Promise<void> {
    try {
      const qr = await this.invoke(IPC_CHANNELS.remotePairingQr, undefined) as
        { svg: string | null; code: string | null; url?: string; fingerprint?: string };
      this.set({ pairing: qr });
    } catch (e) {
      this.set({ remoteError: e instanceof Error ? e.message : String(e) });
    }
  }

  async loadAudit(): Promise<ActionResult> {
    try {
      const audit = (await this.invoke(IPC_CHANNELS.remoteAudit, undefined)) as AuditRecord[];
      this.set({ audit, remoteError: null });
      return { ok: true, detail: '' };
    } catch (e) {
      return this.remoteFailure(e);
    }
  }

  async loadDevices(): Promise<ActionResult> {
    try {
      const r = (await this.invoke(IPC_CHANNELS.remoteDevices, undefined)) as { devices?: TrustedDevice[] };
      this.set({ devices: r.devices ?? [], remoteError: null });
      return { ok: true, detail: '' };
    } catch (e) {
      return this.remoteFailure(e);
    }
  }

  /**
   * Lets a paired phone send messages for a bounded time.
   *
   * This is the action the read-only phone is told to ask for. It was previously
   * unreachable: the permission gate had a grant method, but no channel, no handler
   * and no button called it, so "ask on the computer" pointed at nothing.
   */
  async grantSend(deviceId: Identifier, ttlMs = 15 * 60_000): Promise<void> {
    // Clear the previous outcome first: a failed grant or follow-up read must not
    // leave an older success toast presented as the result of this action.
    this.set({ notice: null, remoteError: null });
    try {
      const r = await this.invoke(IPC_CHANNELS.remoteGrant, {
        deviceId, capability: 'group.send', ttlMs,
      }) as { granted: boolean; reason: string };
      if (!r.granted) {
        this.set({ remoteError: r.reason });
        return;
      }
      const devices = await this.loadDevices();
      if (!devices.ok) return;
      const audit = await this.loadAudit();
      if (!audit.ok) return;
      this.set({ notice: t('remote.granted'), remoteError: null });
    } catch (e) {
      this.set({ remoteError: e instanceof Error ? e.message : String(e) });
    }
  }

  async revokeDevice(deviceId: Identifier): Promise<ActionResult> {
    this.set({ remoteError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.remoteRevoke, { deviceId }) as { revoked?: boolean };
      const failure = failureDetail(result);
      if (failure) {
        this.set({ remoteError: failure });
        return { ok: false, detail: failure };
      }
      await this.refresh();
      const audit = await this.loadAudit();
      if (!audit.ok) return audit;
      this.set({ notice: t('remote.revokedNotice') });
      return { ok: true, detail: '' };
    } catch (e) {
      return this.remoteFailure(e);
    }
  }

  async installSkill(document: string, source: string): Promise<ActionResult> {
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
      return this.actionFailure(e);
    }
  }

  /** Records a failed action and resolves, so `void store.*` cannot reject unobserved. */
  private actionFailure(error: unknown): ActionResult {
    const message = errorMessage(error);
    this.set({ error: message });
    return { ok: false, detail: message };
  }

  private remoteFailure(error: unknown): ActionResult {
    const message = errorMessage(error);
    this.set({ remoteError: message });
    return { ok: false, detail: message };
  }
}
