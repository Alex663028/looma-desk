// Narrow typed boundary. The renderer receives only typed requests/responses.
// No credentials, filesystem handles or raw remote endpoints cross this line.

import type {
  Identifier,
  Agent,
  Group,
  Message,
  Skill,
  SkillBinding,
  MemoryRecord,
  MemoryScope,
  InjectionLog,
  UsageEntry,
  AuditRecord,
  AgentWorktree,
  AgentModelBinding,
  AgentStatusLine,
  WorktreeDiffView,
  WorktreeStatusView,
  TaskDispatch,
  Trigger,
  WorkTask,
  PluginRecord,
  PluginBinding,
  McpServerView,
  ToolCallAuditRecord,
  ToolApprovalView,
  McpToolInfo,
  McpCallResult,
  McpProbeResult,
  RateWindow,
} from './domain.ts';

/**
 * Current version of the IPC contract.
 *
 * Bumped when an existing channel's request or response breaks compatibility or a
 * channel is removed. Adding a new channel or an optional response field does not
 * require a bump. Each channel records the version it was introduced in through
 * CHANNEL_REGISTRY, so deprecations and removals have a migration window.
 */
export const IPC_CONTRACT_VERSION = 1;

export const IPC_CHANNELS = {
  appInfo: 'looma:app.info',
  agentList: 'looma:agent.list',
  // Which agents are inside a provider call right now. A read-only view of live
  // work, kept separate from the roster's configured state: the same agent can be
  // configured idle and still be answering a turn.
  agentActivity: 'looma:agent.activity',
  // What each agent says it is doing, in one line, for its card. Distinct from the
  // live `agent.activity` badge: this is the agent's own report, and it survives the
  // turn it came from.
  agentStatus: 'looma:agent.status',
  agentCreate: 'looma:agent.create',
  agentUpdate: 'looma:agent.update',
  agentDuplicate: 'looma:agent.duplicate',
  agentArchive: 'looma:agent.archive',
  agentRemove: 'looma:agent.remove',
  agentExport: 'looma:agent.export',
  agentImport: 'looma:agent.import',
  agentTransition: 'looma:agent.transition',
  groupList: 'looma:group.list',
  groupCreate: 'looma:group.create',
  groupUpdate: 'looma:group.update',
  groupHistory: 'looma:group.history',
  groupSubmit: 'looma:group.submit',
  groupRunRound: 'looma:group.run-round',
  groupStop: 'looma:group.stop',
  groupUpdateBudget: 'looma:group.update-budget',
  // The answer text a model is producing right now. Polled only while a round is
  // running; read-only and scoped to one group.
  groupStream: 'looma:group.stream',
  skillList: 'looma:skill.list',
  skillInstall: 'looma:skill.install',
  skillBindings: 'looma:skill.bindings',
  skillBind: 'looma:skill.bind',
  skillUnbind: 'looma:skill.unbind',
  skillEnable: 'looma:skill.enable',
  skillRemove: 'looma:skill.remove',
  memoryList: 'looma:memory.list',
  memoryWrite: 'looma:memory.write',
  memoryForget: 'looma:memory.forget',
  memoryEdit: 'looma:memory.edit',
  memoryClear: 'looma:memory.clear',
  memoryExport: 'looma:memory.export',
  memoryInjections: 'looma:memory.injections',
  usageSummary: 'looma:usage.summary',
  remoteStatus: 'looma:remote.status',
  remotePair: 'looma:remote.pair',
  remoteRevoke: 'looma:remote.revoke',
  remoteAudit: 'looma:remote.audit',
  // The device list is local-only: it carries every paired public key, which a
  // paired phone has no business enumerating.
  remoteDevices: 'looma:remote.devices',
  // Grants a paired device a capability for a bounded time. This is the action the
  // "ask on the computer to grant sending" message refers to; without a channel for
  // it, the remote surface was read-only forever.
  remoteGrant: 'looma:remote.grant',
  remoteStart: 'looma:remote.start',
  remotePairingQr: 'looma:remote.pairing-qr',
  remoteStop: 'looma:remote.stop',
  providerList: 'looma:provider.list',
  providerAdd: 'looma:provider.add',
  providerRemove: 'looma:provider.remove',
  providerTest: 'looma:provider.test',
  modelList: 'looma:model.list',
  modelAdd: 'looma:model.add',
  modelRemove: 'looma:model.remove',
  // Pulls the model ids a provider publishes, over the URL + key the person typed.
  // A read-only probe: it stores nothing and returns only ids, never the key.
  modelDiscover: 'looma:model.discover',
  // Read-only: the windows a provider said it is still in. A turn that quietly took
  // the fallback has to be explicable, and the explanation is a time, not a guess.
  modelRateWindows: 'looma:model.rate-windows',
  credentialStatus: 'looma:credential.status',
  credentialSet: 'looma:credential.set',
  credentialClear: 'looma:credential.clear',
  agentBindModel: 'looma:agent.bind-model',
  // The second model tried when the primary fails for an operational reason.
  // Separate from bind-model so changing the primary cannot silently drop it.
  agentBindFallback: 'looma:agent.bind-fallback',
  agentBindings: 'looma:agent.bindings',
  // Work that outlives a turn: a task has an owner and a dispatch is one attempt.
  taskList: 'looma:task.list',
  taskCreate: 'looma:task.create',
  taskUpdate: 'looma:task.update',
  taskRemove: 'looma:task.remove',
  taskDispatch: 'looma:task.dispatch',
  // Runs one dispatch end to end: take it, answer it, finish (or escalate) it.
  taskRun: 'looma:task.run',
  taskComplete: 'looma:task.complete',
  taskBlock: 'looma:task.block',
  taskUnblock: 'looma:task.unblock',
  // The attempts recorded against one task, oldest first. Read-only history.
  taskDispatches: 'looma:task.dispatches',
  // Entry points that start a round without a person typing: a schedule, or a caller
  // holding a webhook secret. Listing is read-only; the rest change what will run.
  triggerList: 'looma:trigger.list',
  triggerCreate: 'looma:trigger.create',
  triggerUpdate: 'looma:trigger.update',
  triggerRemove: 'looma:trigger.remove',
  // Runs one trigger by hand, through the same path the scheduler uses, so what a
  // person sees when they press it is what will happen on its own.
  triggerRun: 'looma:trigger.run',
  modelPresets: 'looma:model.presets',
  // Per-agent git worktrees: an isolation primitive for file-editing agents.
  worktreeList: 'looma:worktree.list',
  worktreeCreate: 'looma:worktree.create',
  worktreeRemove: 'looma:worktree.remove',
  // Read-only: what an isolated worktree holds, and the text of one change.
  worktreeStatus: 'looma:worktree.status',
  worktreeDiff: 'looma:worktree.diff',
  // Adapter plugins: separate processes that answer a turn over a documented
  // protocol. Listing is read-only; the other four change who answers for an agent.
  pluginList: 'looma:plugin.list',
  pluginInstall: 'looma:plugin.install',
  pluginEnable: 'looma:plugin.enable',
  pluginSetSandbox: 'looma:plugin.set-sandbox',
  pluginRemove: 'looma:plugin.remove',
  // Points one agent at one plugin (or at nothing). A route, not an agent property:
  // the agent keeps its model binding and falls back to it when the plugin is off.
  pluginBind: 'looma:plugin.bind',
  // External tool servers over the Model Context Protocol. Listing is read-only;
  // install/enable/remove change what can be launched; tools/call runs one tool.
  mcpList: 'looma:mcp.list',
  mcpAudit: 'looma:mcp.audit',
  mcpApprovals: 'looma:mcp.approvals',
  mcpApprovalDecide: 'looma:mcp.approval-decide',
  mcpInstall: 'looma:mcp.install',
  mcpEnable: 'looma:mcp.enable',
  mcpSetSandbox: 'looma:mcp.set-sandbox',
  mcpRemove: 'looma:mcp.remove',
  mcpTools: 'looma:mcp.tools',
  mcpCall: 'looma:mcp.call',
  // Probes an endpoint from a manifest document without installing it (wizard test).
  mcpProbe: 'looma:mcp.probe',
  // The catalog of installable agent CLIs.
  agentCatalogList: 'looma:catalog.list',
  agentCatalogInstall: 'looma:catalog.install',
  agentCatalogUpdate: 'looma:catalog.update',
  agentCatalogRemove: 'looma:catalog.remove',
  agentCatalogPlan: 'looma:catalog.plan',
  agentCatalogPreflight: 'looma:catalog.preflight',
  runtimeStatus: 'looma:runtime.status',
  runtimeInstall: 'looma:runtime.install',
  runtimeRemove: 'looma:runtime.remove',
  // Where Node/npm live when PATH does not reach them.
  toolchainStatus: 'looma:toolchain.status',
  toolchainSetDirs: 'looma:toolchain.set-dirs',
  // Writes a plain-JSON archive of all local state. Read-only for the domain, and
  // deliberately not exposed to a paired phone: it is the whole dataset.
  backupExport: 'looma:backup.export',
  // In-client updates. Local-only by construction: these channels are absent from
  // the remote gateway capability table, so a paired phone can never check for,
  // download or install a replacement binary on this computer. Download and
  // install each require an explicit `{ confirm: true }` from the person.
  updateStatus: 'looma:update.status',
  updateCheck: 'looma:update.check',
  updateDownload: 'looma:update.download',
  updateInstall: 'looma:update.install',
  updateSetAutoCheck: 'looma:update.set-auto-check',
  // Window chrome for the app menu behind the rail's menu button: reload, zoom,
  // full screen, DevTools, minimize, close, quit. Local-only: the channel is absent
  // from the remote gateway capability table, so a paired phone can never reload,
  // close or quit this window. `quit` requires an explicit `{ confirm: true }`.
  desktopWindow: 'looma:desktop.window',
} as const;

/**
 * What `looma:desktop.window` may do to the desktop window. The list starts from
 * the File/View/Window items of the menu bar this channel replaces.
 */
export const DESKTOP_WINDOW_ACTIONS = [
  'reload',
  'force-reload',
  'zoom-in',
  'zoom-out',
  'zoom-reset',
  'toggle-fullscreen',
  'toggle-devtools',
  'minimize',
  'toggle-maximize',
  'close',
  'quit',
] as const;

export type DesktopWindowAction = (typeof DESKTOP_WINDOW_ACTIONS)[number];

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/** Metadata attached to a deprecation window for one channel. */
export interface ChannelDeprecation {
  /** Contract version in which callers should stop using the channel. */
  deprecatedSince: number;
  /** Replacement channel to migrate to, when one exists. */
  replacedBy?: IpcChannel;
  /** Contract version in which the channel stops answering. */
  removedIn?: number;
  /** Short migration note for consumers. */
  note?: string;
}

export interface ChannelDescriptor {
  /** Wire channel string (the value of IPC_CHANNELS). */
  readonly channel: IpcChannel;
  /** Contract version in which this channel first appeared. */
  readonly introducedIn: number;
  /** Contract version the channel was deprecated in, or null while active. */
  readonly deprecatedSince: number | null;
  /** Replacement channel to migrate to, or null when none is named. */
  readonly replacedBy: IpcChannel | null;
  /** Contract version in which a deprecated channel will be removed, or null. */
  readonly removedIn: number | null;
  /** Free-form migration hint, or null. */
  readonly note: string | null;
}

/**
 * Channels with a live deprecation window. Keep this empty until a real
 * deprecation is scheduled: every entry must name a newer version and, when the
 * channel is replaced, the replacement must be a registered channel.
 */
export const CHANNEL_DEPRECATIONS: Readonly<Partial<Record<IpcChannel, ChannelDeprecation>>> = Object.freeze({});

/**
 * Builds a complete registry from IPC_CHANNELS and a deprecation table. Throws on
 * an override that names an unknown channel or violates the version ordering, so
 * a bad deprecation fails at import time instead of shipping a broken window.
 */
export function createChannelRegistry(
  deprecations: Readonly<Partial<Record<IpcChannel, ChannelDeprecation>>> = CHANNEL_DEPRECATIONS,
): Readonly<Record<IpcChannel, ChannelDescriptor>> {
  const channels = Object.values(IPC_CHANNELS) as IpcChannel[];
  const known = new Set<string>(channels);
  for (const [channel, deprecation] of Object.entries(deprecations) as [IpcChannel, ChannelDeprecation][]) {
    if (!known.has(channel)) throw new Error(`deprecation for unknown channel: ${channel}`);
    if (!Number.isInteger(deprecation.deprecatedSince) || deprecation.deprecatedSince < 1) {
      throw new Error(`invalid deprecatedSince for ${channel}`);
    }
    if (deprecation.deprecatedSince > IPC_CONTRACT_VERSION) {
      throw new Error(`deprecatedSince for ${channel} is in the future`);
    }
    if (deprecation.removedIn !== undefined && deprecation.removedIn <= deprecation.deprecatedSince) {
      throw new Error(`removedIn for ${channel} must be later than deprecatedSince`);
    }
    if (deprecation.replacedBy !== undefined && !known.has(deprecation.replacedBy)) {
      throw new Error(`replacement for ${channel} is not a registered channel`);
    }
  }
  const entries = channels.map((channel) => {
    const deprecation = deprecations[channel];
    const descriptor: ChannelDescriptor = Object.freeze({
      channel,
      introducedIn: 1,
      deprecatedSince: deprecation?.deprecatedSince ?? null,
      replacedBy: deprecation?.replacedBy ?? null,
      removedIn: deprecation?.removedIn ?? null,
      note: deprecation?.note ?? null,
    });
    return [channel, descriptor] as const;
  });
  return Object.freeze(Object.fromEntries(entries) as Record<IpcChannel, ChannelDescriptor>);
}

/** Per-channel contract metadata: introduction version and deprecation window. */
export const CHANNEL_REGISTRY: Readonly<Record<IpcChannel, ChannelDescriptor>> = createChannelRegistry();

/** Descriptor for a wire channel string, or null when it is not part of the contract. */
export function channelDescriptor(channel: string): ChannelDescriptor | null {
  if (!Object.prototype.hasOwnProperty.call(CHANNEL_REGISTRY, channel)) return null;
  return CHANNEL_REGISTRY[channel as IpcChannel];
}

/**
 * Fragment key carrying the per-launch local API token.
 *
 * Shared by the host (which builds the window URL), the renderer (which reads it) and
 * the logging helper (which redacts it). It lives in the contract because two
 * independent copies of a string that must agree is exactly the kind of drift a
 * contract exists to prevent.
 */
export const TOKEN_FRAGMENT_KEY = 'looma-token';

export interface AppInfo {
  name: string;
  version: string;
  localOnly: boolean;
  remoteEnabled: boolean;
  /** Contract version the running host speaks; compare with IPC_CONTRACT_VERSION. */
  contractVersion: number;
}

/** Where the toolchain was found, so a "missing npm" message is actionable. */
export interface ToolchainStatus {
  /** directories the person asked us to search, in order */
  dirs: string[];
  /** the package manager that answered, e.g. npm, pnpm or yarn */
  managerId: string | null;
  /** display label of that manager */
  managerLabel: string | null;
  /** absolute path of the node executable, or null when not found */
  node: string | null;
  /** version reported by `node --version`, or null when not found */
  nodeVersion: string | null;
  /** absolute path of the package manager, or null when not found */
  npm: string | null;
  /** version reported by the manager's own probe, or null when not found */
  npmVersion: string | null;
  /** why the search failed, when it did */
  reason: string | null;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error';

/**
 * Why an update check/download failed, classified by the host so the
 * interface can give network advice in the person's language instead of
 * echoing a raw `fetch failed`. `other` covers non-network failures
 * (checksum, trust, platform) whose message already says what happened.
 */
export type UpdateErrorKind =
  | 'dns'
  | 'refused'
  | 'timeout'
  | 'tls'
  | 'reset'
  | 'network'
  | 'other';

/**
 * The update state the renderer renders. It carries no download URL and no
 * filesystem path: where the installer came from and where it landed are host
 * facts the interface never needs.
 */
export interface UpdateStatusView {
  phase: UpdatePhase;
  currentVersion: string;
  /** Whether the client checks for a newer release once after launch. */
  autoCheck: boolean;
  latest: {
    version: string;
    /** Release-notes summary, already truncated by the host. */
    notes: string;
    assetName: string | null;
    assetSize: number | null;
  } | null;
  progress: { downloaded: number; total: number } | null;
  /**
   * How the release's `SHA256SUMS.txt` was authenticated:
   * - `'signed'`: its detached Ed25519 signature verified against the key
   *   pinned in the app (only claimed after verification, during download);
   * - `'unsigned'`: the release publishes no signature, so the installer is
   *   checked against a same-origin checksum only — the interface says so
   *   (未签名校验和) instead of implying the stronger guarantee;
   * - `null`: no release is being offered, or its signature has not been
   *   checked yet.
   */
  checksumTrust: 'signed' | 'unsigned' | null;
  error: string | null;
  /** Classified cause of `error`, for localised network advice; null when no error. */
  errorKind: UpdateErrorKind | null;
  /** Trusted GitHub page for manual download when the in-client path fails. */
  releasePageUrl: string;
  /** Host clock of the last successful check, or null before the first one. */
  checkedAt: number | null;
}

export interface UsageSummary {
  total: UsageEntry;
  /** per-agent totals, aggregated from committed messages */
  byAgent: Record<Identifier, UsageEntry>;
  /** per-group totals from the budget ledger */
  byGroup: Record<Identifier, UsageEntry>;
  hardStops: Identifier[];
}

/**
 * Request payloads per channel.
 *
 * A `confirm: true` field marks a sensitive channel (see
 * LOCAL_API_CONFIRM_CHANNELS in src/host/web-server.ts): over the local HTTP
 * API — the renderer's only path to the host — the request is refused
 * without it, so the effect can only follow a deliberate press. It is not
 * authentication; the local token is.
 */
export interface IpcRequestMap {
  'looma:app.info': undefined;
  'looma:agent.list': undefined;
  'looma:agent.activity': undefined;
  'looma:agent.status': undefined;
  'looma:agent.create': { displayName: string; persona: string };
  'looma:agent.update': {
    agentId: Identifier;
    displayName?: string;
    persona?: string;
    avatarRef?: string | null;
    tools?: { allowed: string[]; denied: string[] };
    memoryScope?: string;
    budgetLimit?: number | null;
  };
  'looma:agent.duplicate': { agentId: Identifier };
  'looma:agent.archive': { agentId: Identifier };
  'looma:agent.remove': { agentId: Identifier };
  'looma:agent.export': undefined;
  'looma:agent.import': { document: string; replace?: boolean };
  'looma:agent.transition': { agentId: Identifier; to: string };
  'looma:group.list': undefined;
  'looma:group.create': {
    title: string;
    agentIds: Identifier[];
    turnPolicy?: {
      kind?: string;
      hostAgentId?: Identifier | null;
      maxTurnsPerRound?: number;
      maxRelayDepth?: number;
    };
    budget?: {
      maxTokens?: number | null;
      maxCost?: number | null;
      maxTurns?: number | null;
      timeoutMs?: number | null;
    };
    contextWindow?: string;
    recentLimit?: number;
  };
  'looma:group.update': {
    groupId: Identifier;
    title?: string;
    turnPolicy?: {
      kind?: string;
      hostAgentId?: Identifier | null;
      maxTurnsPerRound?: number;
      maxRelayDepth?: number;
    };
    contextWindow?: string;
    recentLimit?: number;
  };
  'looma:group.history': { groupId: Identifier };
  'looma:group.submit': { groupId: Identifier; eventId: Identifier; body: string; mentions?: Identifier[] };
  'looma:group.run-round': { groupId: Identifier; eventId: Identifier; body: string; mentions?: Identifier[] };
  'looma:group.stop': { groupId: Identifier };
  'looma:group.update-budget': {
    groupId: Identifier;
    maxTokens?: number | null;
    maxCost?: number | null;
    maxTurns?: number | null;
    timeoutMs?: number | null;
  };
  'looma:group.stream': { groupId: Identifier };
  'looma:skill.list': undefined;
  'looma:skill.install': { document: string; source: string };
  'looma:skill.bindings': undefined;
  'looma:skill.bind': { scope: 'global' | 'agent' | 'group'; ownerId?: Identifier; skillId: Identifier };
  'looma:skill.unbind': { scope: 'global' | 'agent' | 'group'; ownerId?: Identifier; skillId: Identifier };
  'looma:skill.enable': { skillId: Identifier; enabled: boolean };
  'looma:skill.remove': { skillId: Identifier };
  'looma:memory.list': undefined;
  'looma:memory.write': { text: string; scope: string };
  'looma:memory.forget': { recordId: Identifier };
  'looma:memory.edit': {
    recordId: Identifier;
    text?: string;
    keywords?: string[];
    importance?: number;
    expiresAt?: number | null;
  };
  'looma:memory.clear': { scope?: MemoryScope; ownerId?: Identifier; groupId?: Identifier } | undefined;
  'looma:memory.export': undefined;
  'looma:memory.injections': { limit?: number } | undefined;
  'looma:usage.summary': undefined;
  'looma:remote.status': undefined;
  'looma:remote.pair': { code: string; label: string; publicKey: string };
  'looma:remote.revoke': { deviceId: Identifier };
  'looma:remote.audit': undefined;
  'looma:remote.devices': undefined;
  'looma:remote.grant': { deviceId: Identifier; capability: string; ttlMs?: number; confirm: true };
  'looma:remote.start': { confirm: true };
  'looma:remote.pairing-qr': { confirm: true };
  'looma:remote.stop': undefined;
  'looma:provider.list': undefined;
  'looma:provider.add': {
    label: string;
    protocol: string;
    baseUrl: string;
    credentialRef?: string | null;
    local?: boolean;
  };
  'looma:provider.remove': { providerId: Identifier };
  'looma:provider.test': {
    /** saved-provider form; omit for a draft test with baseUrl/apiKey */
    providerId?: Identifier;
    model: string;
    baseUrl?: string;
    apiKey?: string;
    protocol?: string;
    credentialRef?: string | null;
  };
  'looma:model.list': { providerId?: Identifier } | undefined;
  'looma:model.add': { providerId: Identifier; model: string; label?: string };
  'looma:model.remove': { providerId: Identifier; model: string };
  'looma:model.rate-windows': undefined;
  'looma:model.discover': {
    /** The base URL the person typed; the same value that would be saved. */
    baseUrl?: string;
    /** The key to test with. Used for this request only and never stored. */
    apiKey?: string;
    /** A saved credential to use when no `apiKey` was typed. */
    credentialRef?: string | null;
    /** An existing provider: reuse its base URL, dialect and stored key. */
    providerId?: Identifier;
    /** Which wire dialect to speak; omit to try both. */
    protocol?: string;
  };
  'looma:credential.status': undefined;
  'looma:credential.set': { ref: string; secret: string; confirm: true };
  'looma:credential.clear': { ref: string; confirm: true };
  'looma:agent.bind-model': { agentId: Identifier; providerId: Identifier | null; model: string | null };
  'looma:agent.bind-fallback': { agentId: Identifier; providerId: Identifier | null; model: string | null };
  'looma:agent.bindings': undefined;
  'looma:task.list': { groupId?: Identifier } | undefined;
  'looma:task.create': {
    groupId: Identifier;
    title: string;
    detail?: string;
    ownerAgentId?: Identifier | null;
    dependsOn?: Identifier[];
  };
  'looma:task.update': { taskId: Identifier; title?: string; detail?: string; ownerAgentId?: Identifier | null };
  'looma:task.remove': { taskId: Identifier };
  'looma:task.dispatch': { taskId: Identifier; agentId: Identifier };
  'looma:task.run': { taskId: Identifier };
  'looma:task.complete': { taskId: Identifier; dispatchId: Identifier; note?: string };
  'looma:task.block': { taskId: Identifier; reason: string };
  'looma:task.unblock': { taskId: Identifier };
  'looma:task.dispatches': { taskId: Identifier };
  'looma:trigger.list': { groupId?: Identifier } | undefined;
  'looma:trigger.create': {
    groupId: Identifier;
    prompt: string;
    kind: 'interval' | 'webhook';
    /** interval triggers only; whole milliseconds */
    intervalMs?: number;
  };
  'looma:trigger.update': {
    triggerId: Identifier;
    prompt?: string;
    intervalMs?: number;
    enabled?: boolean;
  };
  'looma:trigger.remove': { triggerId: Identifier };
  'looma:trigger.run': { triggerId: Identifier };
  'looma:model.presets': undefined;
  'looma:worktree.list': { agentId?: Identifier } | undefined;
  'looma:worktree.create': { agentId: Identifier; repoPath: string; baseRef?: string };
  'looma:worktree.remove': { worktreeId: Identifier };
  'looma:worktree.status': { worktreeId: Identifier };
  'looma:worktree.diff': { worktreeId: Identifier; file?: string | null; staged?: boolean };
  'looma:plugin.list': undefined;
  // The manifest as text, the same way a skill document is installed: the host parses
  // it, so a malformed paste is reported as a problem with a line rather than a crash.
  'looma:plugin.install': { document: string; confirm: true };
  'looma:plugin.enable': { pluginId: Identifier; enabled: boolean };
  'looma:plugin.set-sandbox': { pluginId: Identifier; sandboxed: boolean };
  'looma:plugin.remove': { pluginId: Identifier };
  'looma:plugin.bind': { agentId: Identifier; pluginId: Identifier | null };
  // The server manifest as JSON text; the host parses and validates it.
  'looma:mcp.list': undefined;
  'looma:mcp.audit': undefined;
  'looma:mcp.approvals': undefined;
  'looma:mcp.approval-decide': { id: string; decision: 'once' | 'session' | 'deny'; confirm: true };
  'looma:mcp.install': { document: string; confirm: true };
  'looma:mcp.enable': { serverId: Identifier; enabled: boolean };
  'looma:mcp.set-sandbox': { serverId: Identifier; sandboxed: boolean };
  'looma:mcp.remove': { serverId: Identifier };
  'looma:mcp.tools': { serverId: Identifier };
  'looma:mcp.call': { serverId: Identifier; tool: string; args?: Record<string, unknown>; confirm: true };
  'looma:mcp.probe': { document: string };
  'looma:catalog.list': undefined;
  'looma:catalog.install': { id: string; confirm: true };
  'looma:catalog.update': { id: string; confirm: true };
  'looma:catalog.remove': { id: string; confirm: true };
  'looma:catalog.plan': { id: string };
  'looma:catalog.preflight': undefined;
  'looma:runtime.status': undefined;
  'looma:runtime.install': { version?: string; confirm: true };
  'looma:runtime.remove': { version: string };
  'looma:toolchain.status': undefined;
  'looma:toolchain.set-dirs': { dirs: string[]; confirm: true };
  'looma:backup.export': { confirm: true };
  'looma:update.status': undefined;
  /** `manual` distinguishes a button press (failures are shown) from the silent
   *  launch check (failures are swallowed). */
  'looma:update.check': { manual?: boolean } | undefined;
  'looma:update.download': { confirm: true };
  'looma:update.install': { confirm: true };
  'looma:update.set-auto-check': { enabled: boolean };
  /** `confirm` is read for `quit` only; the other actions need nothing but their name. */
  'looma:desktop.window': { action: DesktopWindowAction; confirm?: boolean };
}

export interface IpcResponseMap {
  'looma:app.info': AppInfo;
  'looma:agent.list': Agent[];
  /** agents currently waiting on an adapter; empty when no round is running */
  'looma:agent.activity': { active: Identifier[] };
  'looma:agent.status': AgentStatusLine[];
  'looma:agent.create': Agent;
  'looma:agent.update': Agent;
  'looma:agent.duplicate': Agent;
  'looma:agent.archive': Agent;
  'looma:agent.remove': { removed: boolean };
  'looma:agent.export': { kind: 'looma-desk-roster'; version: 1; exportedAt: number; agents: Agent[] };
  'looma:agent.import': { imported: number };
  'looma:agent.transition': Agent;
  'looma:group.list': Group[];
  'looma:group.create': Group;
  'looma:group.update': Group;
  'looma:group.history': Message[];
  'looma:group.submit': Message;
  'looma:group.run-round': {
    messages: Message[];
    reason: string;
    detail: string | null;
    /** Turns answered by the configured fallback model; 0 when none was needed. */
    failovers: number;
    /** The model behind the latest committed reply, after any failover. */
    servedBy: { providerId: Identifier; model: string } | null;
    /** True when this call replayed an already committed event without inference. */
    replayed?: boolean;
  };
  'looma:group.stop': { stopped: boolean };
  'looma:group.update-budget': {
    groupId: Identifier; maxTokens: number | null; maxCost: number | null;
    maxTurns: number | null; timeoutMs: number | null; blocked: boolean;
  };
  'looma:group.stream': { agentId: Identifier; text: string } | null;
  'looma:skill.list': Skill[];
  'looma:skill.install': Skill;
  'looma:skill.bindings': SkillBinding[];
  'looma:skill.bind': SkillBinding;
  'looma:skill.unbind': SkillBinding;
  'looma:skill.enable': Skill;
  'looma:skill.remove': { removed: boolean };
  'looma:memory.list': MemoryRecord[];
  'looma:memory.write': MemoryRecord;
  'looma:memory.forget': { removed: boolean };
  'looma:memory.edit': MemoryRecord;
  'looma:memory.clear': { removed: number };
  'looma:memory.export': {
    kind: 'looma-desk-memory';
    version: 1;
    exportedAt: number;
    records: MemoryRecord[];
    injections: InjectionLog[];
  };
  'looma:memory.injections': InjectionLog[];
  'looma:usage.summary': UsageSummary;
  'looma:remote.status': { enabled: boolean; devices: number };
  'looma:remote.pair': { deviceId: Identifier };
  'looma:remote.revoke': { revoked: boolean };
  'looma:remote.audit': AuditRecord[];
  'looma:remote.devices': {
    devices: {
      id: Identifier; label: string; publicKey: string; pairedAt: number;
      lastSeenAt: number; revoked: boolean; grants: string[];
    }[];
  };
  'looma:remote.grant': {
    granted: boolean;
    /** fixed words, safe to show: never an internal error message */
    reason: string;
    /** when the grant lapses, or null when nothing was granted */
    expiresAt: number | null;
  };
  'looma:remote.start': { ok: boolean; reason?: string; url?: string; fingerprint?: string; certFingerprint?: string };
  'looma:remote.pairing-qr': { svg: string | null; code: string | null; url?: string; fingerprint?: string };
  'looma:remote.stop': { ok: boolean };
  'looma:provider.list': {
    providers: { id: string; label: string; protocol: string; baseUrl: string; local: boolean; credentialRef: string | null; hasCredential: boolean }[];
  };
  'looma:provider.add': { providerId: Identifier };
  /** `releasedCredentialRef` is set when removing the provider also dropped its key. */
  'looma:provider.remove': { removed: boolean; releasedCredentialRef?: string | null };
  'looma:provider.test': { ok: boolean; detail: string; latencyMs: number; priceKnown: boolean };
  'looma:model.list': {
    models: { providerId: string; model: string; label: string; priceLabel: string; contextWindow: number | null }[];
  };
  'looma:model.add': { providerId: Identifier; model: string };
  'looma:model.remove': { removed: boolean };
  'looma:model.discover': {
    /** Whether the URL + key answered. Failures are values here, not throws: the
     *  local API turns a thrown error into one fixed string, and "wrong key" must
     *  not be indistinguishable from a broken request. */
    ok: boolean;
    models: string[];
    /** The dialect the listing actually answered in; empty on failure. */
    protocol: string;
    /** A short reason for `ok: false`; empty on success. */
    detail: string;
  };
  // `at` is the host's clock, so the renderer can render "still cooling for 20s"
  // against the same instant the list was filtered by.
  'looma:model.rate-windows': { windows: RateWindow[]; at: number };
  'looma:credential.status': { refs: string[]; persistent: boolean };
  'looma:credential.set': { ok: boolean; persistent: boolean };
  'looma:credential.clear': { ok: boolean; persistent: boolean };
  'looma:agent.bind-model': { agentId: Identifier; providerId: Identifier | null; model: string | null };
  'looma:agent.bind-fallback': { agentId: Identifier; providerId: Identifier | null; model: string | null };
  'looma:agent.bindings': { bindings: Record<Identifier, AgentModelBinding> };
  'looma:task.list': WorkTask[];
  'looma:task.create': WorkTask;
  'looma:task.update': WorkTask;
  'looma:task.remove': { removed: boolean };
  'looma:task.dispatch': TaskDispatch;
  'looma:task.run': {
    task: WorkTask;
    dispatch: TaskDispatch;
    reason: string;
    detail: string | null;
    messages: Message[];
  };
  'looma:task.complete': WorkTask;
  'looma:task.block': WorkTask;
  'looma:task.unblock': WorkTask;
  'looma:task.dispatches': TaskDispatch[];
  'looma:trigger.list': Trigger[];
  // `secret` is the webhook secret, in the clear, and only ever in this reply: the
  // host keeps a digest, so this answer cannot be repeated and cannot be recovered.
  'looma:trigger.create': { trigger: Trigger; secret: string | null; hookPath: string };
  'looma:trigger.update': Trigger;
  'looma:trigger.remove': { removed: boolean };
  'looma:trigger.run': {
    trigger: Trigger;
    /** `completed`, the engine's own stop reason, or `busy` when a round was running */
    reason: string;
    detail: string | null;
    messages: Message[];
  };
  'looma:worktree.list': AgentWorktree[];
  'looma:worktree.create': AgentWorktree;
  'looma:worktree.remove': { removed: boolean };
  'looma:worktree.status': WorktreeStatusView;
  'looma:worktree.diff': WorktreeDiffView;
  // Both halves in one answer: the panel asks "what is installed and who is routed to
  // it" in one question, and two calls could disagree in between.
  'looma:plugin.list': { plugins: PluginRecord[]; bindings: PluginBinding[] };
  'looma:plugin.install': PluginRecord;
  'looma:plugin.enable': PluginRecord;
  'looma:plugin.set-sandbox': PluginRecord;
  /** `unbound` counts the agents that were pointing at it and no longer are. */
  'looma:plugin.remove': { removed: boolean; unbound: number };
  'looma:plugin.bind': { agentId: Identifier; pluginId: Identifier | null };
  'looma:mcp.list': McpServerView[];
  'looma:mcp.audit': ToolCallAuditRecord[];
  'looma:mcp.approvals': ToolApprovalView[];
  'looma:mcp.approval-decide': { decided: boolean };
  'looma:mcp.install': McpServerView;
  'looma:mcp.enable': McpServerView;
  'looma:mcp.set-sandbox': McpServerView;
  'looma:mcp.remove': { removed: boolean };
  'looma:mcp.tools': McpToolInfo[];
  'looma:mcp.call': McpCallResult;
  'looma:mcp.probe': McpProbeResult;
  'looma:catalog.list': {
    entries: {
      id: string; name: string; publisher: string; description: string;
      kind: string; binary: string; license: string; homepage: string | null;
      /** the package's declared Node.js floor, when it declares one */
      minimumNodeVersion?: string | null;
      verified: boolean; state: string; installedVersion: string | null;
      latestVersion: string | null; detail: string; warning: string | null;
    }[];
  };
  'looma:catalog.install': { ok: boolean; command: string; detail: string; version: string | null };
  'looma:catalog.update': { ok: boolean; command: string; detail: string; version: string | null };
  'looma:catalog.remove': { ok: boolean; command: string; detail: string; version: string | null };
  'looma:runtime.status': {
    kind: string; version: string | null; path: string | null; detail: string;
    latestLts: string | null;
  };
  'looma:runtime.install': { ok: boolean; detail: string; version: string | null; path: string | null };
  'looma:runtime.remove': { ok: boolean; detail: string };
  'looma:toolchain.status': ToolchainStatus;
  // The answer is the new state plus whether the write succeeded, so the renderer
  // can show the effect without waiting for a follow-up read. It reuses
  // ToolchainStatus rather than re-listing the fields: an ad-hoc list is how the
  // renderer ended up reading a `npmPath` the host never sends.
  'looma:toolchain.set-dirs': ToolchainStatus & { ok: boolean };
  'looma:catalog.preflight': {
    checks: { id: string; outcome: string; title: string; detail: string }[];
    canProceed: boolean;
    summary: string;
  };
  'looma:catalog.plan': {
    install: string; uninstall: string; check: string; needsConfirmation: boolean;
  };
  'looma:model.presets': {
    presets: { id: string; label: string; protocol: string; baseUrl: string; local: boolean; hint: string }[];
  };
  /**
   * The archive itself, as text, plus where it landed.
   *
   * The renderer receives the document rather than a filesystem handle: it is a plain
   * string the person can inspect, and the host keeps control of the path. `path` is
   * null in a browser-only run, where the renderer downloads the same text instead.
   */
  'looma:backup.export': {
    ok: boolean;
    /** why nothing was written, when `ok` is false */
    reason: string | null;
    /** the archive as pretty-printed JSON, or null when nothing was written */
    document: string | null;
    filename: string;
    /** absolute path the host wrote, or null when it did not write one */
    path: string | null;
    /** row counts for the confirmation message */
    counts: Record<string, number>;
    /** what was deliberately left out */
    redactions: string[];
  };
  'looma:update.status': UpdateStatusView;
  'looma:update.check': UpdateStatusView;
  'looma:update.download': UpdateStatusView;
  /** `ok` is true only when the installer process was actually spawned. */
  'looma:update.install': UpdateStatusView & { ok: boolean };
  'looma:update.set-auto-check': UpdateStatusView;
  /**
   * `ok` is false when no desktop shell owns the window (a browser tab or the
   * headless server) or when it could not perform the action; `reason` is fixed
   * text that is safe to show.
   */
  'looma:desktop.window': DesktopWindowReply;
}

export interface DesktopWindowReply {
  ok: boolean;
  reason: string;
}

export interface IpcEnvelope<K extends keyof IpcRequestMap> {
  channel: K;
  requestId: Identifier;
  payload: IpcRequestMap[K];
}
