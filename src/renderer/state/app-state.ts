// State shape of the renderer store, grouped by domain.
//
// The actions that mutate each domain live in `./slices/*`, the pure derivations in
// `./selectors.ts`, and `./app-store.ts` only supplies the transport, refresh and
// subscription plumbing. Every domain keeps its own state fields here so the public
// flat `AppState` shape stays unchanged for panels.
import type {
  Agent, AgentWorktree, Group, GroupBudget, Message, Skill, SkillBinding, MemoryRecord, AuditRecord, TrustedDevice,
  Identifier, UsageEntry, AgentModelBinding, WorktreeDiffView, WorktreeStatusView,
  PluginRecord, PluginBinding, Trigger, RateWindow, McpServerView, McpToolInfo, ToolApprovalView, ToolCallAuditRecord,
  WorkTask, TaskDispatch, MemoryScope, InjectionLog,
} from '../../contracts/domain.ts';
import type { IpcChannel, ToolchainStatus, UpdateStatusView } from '../../contracts/ipc.ts';
import type { CatalogEntry, CatalogActionOutcome } from '../view-model/catalog-view.ts';
import type { ExportView } from '../view-model/export-view.ts';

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

/** Shell-level flags shared by every domain. */
export interface ShellState {
  ready: boolean;
  error: string | null;
  busy: boolean;
  notice: string | null;
}

/** Store pane: agent catalog, private runtime and toolchain discovery. */
export interface CatalogState {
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
}

/** Agents, worktrees and skills. */
export interface AgentsState {
  agents: Agent[];
  /**
   * Agents the host says are inside an adapter call right now.
   *
   * Separate from each agent's configured roster state: an agent can be
   * configured idle and still be answering a turn this second.
   */
  activeAgentIds: Identifier[];
  skills: Skill[];
  /** global, agent and group bindings that decide which skills are injected. */
  skillBindings: SkillBinding[];
  /** per-agent git worktrees, as the host persisted them */
  worktrees: AgentWorktree[];
  /** the worktree form's last failure; kept off the page-wide banner */
  worktreeError: string | null;
  worktreeBusy: boolean;
  /** the worktree whose changes are open, if any */
  worktreePeek: WorktreePeek | null;
  worktreePeekBusy: boolean;
  worktreePeekError: string | null;
}

/** Providers, models, bindings, credentials and provider rate windows. */
export interface ModelsState {
  providers: ProviderView[];
  models: ModelView[];
  presets: PresetView[];
  bindings: Record<Identifier, AgentModelBinding>;
  /**
   * What the host actually does with secrets, or null while unknown.
   *
   * The renderer must not guess: "held in memory only" is a claim about where a key
   * lives, and a wrong one sends people looking for a bug that is not there. Null
   * covers both "not asked yet" and "the host could not be asked".
   */
  credentials: { refs: string[]; persistent: boolean } | null;
  modelTest: { ok: boolean; detail: string } | null;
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
}

/** Conversations, rounds and usage ledgers. */
export interface ConversationState {
  groups: Group[];
  messagesByGroup: Record<Identifier, Message[]>;
  /** True while a group round is streaming; unrelated forms stay usable. */
  roundBusy: boolean;
  selectedGroupId: Identifier | null;
  /**
   * The answer a model is producing right now, per running group.
   *
   * Cleared when the round settles: the committed message then carries the same
   * text, and keeping both would render the reply twice.
   */
  liveByGroup: Record<Identifier, { agentId: Identifier; text: string }>;
  usage: UsageEntry;
  usageByAgent: Record<string, UsageEntry>;
  usageByGroup: Record<string, UsageEntry>;
  /** groups whose ledger hard stop survived a restart or an earlier round */
  hardStops: string[];
  /** the latest completed round for each conversation; switching groups cannot leak one */
  lastRoundByGroup: Record<string, RoundOutcome>;
}

/** Plugins and MCP servers. */
export interface ToolsState {
  /** installed adapter plugins, and which agent each one answers for */
  plugins: PluginRecord[];
  pluginBindings: PluginBinding[];
  pluginBusy: boolean;
  /** the plugin form's last failure; kept off the page-wide banner */
  pluginError: string | null;
  /** external tool servers installed through a manifest, and their cached tool lists */
  mcpServers: McpServerView[];
  /** recent MCP tool call attempts, newest first */
  mcpAudit: ToolCallAuditRecord[];
  /** destructive tool calls waiting for the person's decision */
  mcpApprovals: ToolApprovalView[];
  mcpTools: Record<Identifier, McpToolInfo[]>;
  mcpCallResult: { serverId: Identifier; tool: string; text: string; isError: boolean } | null;
  mcpBusy: boolean;
  /** the MCP form's last failure; kept off the page-wide banner */
  mcpError: string | null;
}

/** Task board. */
export interface TasksState {
  /** tasks and their loaded dispatch histories */
  tasks: WorkTask[];
  taskDispatches: Record<Identifier, TaskDispatch[]>;
  taskBusy: boolean;
  /** the task form's last failure; kept off the page-wide banner */
  taskError: string | null;
}

/** Memories and injection history. */
export interface MemoryState {
  memories: MemoryRecord[];
  /** what memory recall injected, newest first; loaded on demand */
  memoryInjections: InjectionLog[];
  memoryBusy: boolean;
  /** the memory form's last failure; kept off the page-wide banner */
  memoryError: string | null;
}

/** Schedules and webhooks. */
export interface TriggersState {
  /** schedules and webhooks that start a round on their own */
  triggers: Trigger[];
  triggerBusy: boolean;
  /** the trigger form's last failure; kept off the page-wide banner */
  triggerError: string | null;
}

/** In-client update state, as last reported by the host; null before first read. */
export interface UpdateState {
  update: UpdateStatusView | null;
}

/** Remote gateway state. */
export interface RemoteState {
  remoteEnabled: boolean;
  devices: TrustedDevice[];
  audit: AuditRecord[];
  pairing: { svg: string | null; code: string | null; url?: string; fingerprint?: string } | null;
  remoteError: string | null;
}

export interface AppState extends
  ShellState,
  CatalogState,
  AgentsState,
  ModelsState,
  ConversationState,
  ToolsState,
  TasksState,
  MemoryState,
  TriggersState,
  RemoteState,
  UpdateState {}

export const INITIAL_SHELL_STATE: ShellState = {
  ready: false,
  error: null,
  busy: false,
  notice: null,
};

export const INITIAL_CATALOG_STATE: CatalogState = {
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
};

export const INITIAL_AGENTS_STATE: AgentsState = {
  agents: [],
  activeAgentIds: [],
  skills: [],
  skillBindings: [],
  worktrees: [],
  worktreeError: null,
  worktreeBusy: false,
  worktreePeek: null,
  worktreePeekBusy: false,
  worktreePeekError: null,
};

export const INITIAL_MODELS_STATE: ModelsState = {
  providers: [],
  models: [],
  presets: [],
  bindings: {},
  credentials: null,
  modelTest: null,
  rateWindows: [],
  rateWindowsAt: 0,
};

export const INITIAL_CONVERSATION_STATE: ConversationState = {
  groups: [],
  messagesByGroup: {},
  roundBusy: false,
  selectedGroupId: null,
  liveByGroup: {},
  usage: { tokensIn: 0, tokensOut: 0, cost: 0 },
  usageByAgent: {},
  usageByGroup: {},
  hardStops: [],
  lastRoundByGroup: {},
};

export const INITIAL_TOOLS_STATE: ToolsState = {
  plugins: [],
  pluginBindings: [],
  pluginBusy: false,
  pluginError: null,
  mcpServers: [],
  mcpAudit: [],
  mcpApprovals: [],
  mcpTools: {},
  mcpCallResult: null,
  mcpBusy: false,
  mcpError: null,
};

export const INITIAL_TASKS_STATE: TasksState = {
  tasks: [],
  taskDispatches: {},
  taskBusy: false,
  taskError: null,
};

export const INITIAL_MEMORY_STATE: MemoryState = {
  memories: [],
  memoryInjections: [],
  memoryBusy: false,
  memoryError: null,
};

export const INITIAL_TRIGGERS_STATE: TriggersState = {
  triggers: [],
  triggerBusy: false,
  triggerError: null,
};

export const INITIAL_UPDATE_STATE: UpdateState = {
  update: null,
};

export const INITIAL_REMOTE_STATE: RemoteState = {
  remoteEnabled: false,
  devices: [],
  audit: [],
  pairing: null,
  remoteError: null,
};

export const INITIAL_STATE: AppState = {
  ...INITIAL_SHELL_STATE,
  ...INITIAL_CATALOG_STATE,
  ...INITIAL_AGENTS_STATE,
  ...INITIAL_MODELS_STATE,
  ...INITIAL_CONVERSATION_STATE,
  ...INITIAL_TOOLS_STATE,
  ...INITIAL_TASKS_STATE,
  ...INITIAL_MEMORY_STATE,
  ...INITIAL_TRIGGERS_STATE,
  ...INITIAL_REMOTE_STATE,
  ...INITIAL_UPDATE_STATE,
};

export type Invoker = <K extends IpcChannel>(channel: K, payload: unknown) => Promise<unknown>;

// Kept here so slices and store utilities can share the narrow contract without a
// runtime import of the store class.
export interface StoreAccess {
  state: AppState;
  invoke: Invoker;
  set(patch: Partial<AppState>): void;
  refresh(): Promise<void>;
}

export type { ExportView, GroupBudget, MemoryScope };
