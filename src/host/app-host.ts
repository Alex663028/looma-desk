// Composition root. Owns every domain service, persists state locally, and
// exposes ONE typed dispatch used by the desktop renderer and the remote gateway.
// No Electron dependency: the same host runs headless and is fully testable.
import type {
  Message,
  Identifier,
  AgentModelBinding,
  AgentStatusLine,
  Trigger,
} from '../contracts/domain.ts';
import { APP_VERSION } from '../contracts/domain.ts';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IpcChannel, IpcRequestMap, IpcResponseMap, ToolchainStatus } from '../contracts/ipc.ts';
import { IPC_CHANNELS } from '../contracts/ipc.ts';
import { PersistenceError } from './persistence-error.ts';
import { AgentRoster } from '../core/roster/agent-roster.ts';
import { GroupEngine } from '../core/conversation/group-engine.ts';
import { SkillRegistry } from '../core/capabilities/skill-registry.ts';
import { MemoryService } from '../core/recall/memory-service.ts';
import { BudgetLedger } from '../core/ledger/budget-ledger.ts';
import { RemoteAccess } from '../core/remote/remote-access.ts';
import { AuditArchive } from '../core/remote/audit-archive.ts';
import type { PairingChallenge } from '../core/remote/pairing.ts';
import { MockAgentAdapter, type AgentAdapter } from '../core/adapters/agent-adapter.ts';
import { RoutingAgentAdapter } from '../core/adapters/routing-adapter.ts';
import { CollectingEventSink } from '../core/events.ts';
import { LocalDatabase } from '../core/storage/database.ts';
import { IncrementalWriter } from './persistence.ts';
import { HostPersistence } from './host-persistence.ts';
import { CHANNELS_REQUIRING_SAVE, validateChannelPayload } from './channel-policy.ts';
import { channelHandlers } from './handlers/index.ts';
import { AgentInstaller } from '../core/agents/agent-installer.ts';
import { RuntimeManager } from '../core/agents/runtime-manager.ts';
import { WorktreeManager, worktreeRootFor } from '../core/agents/worktree-manager.ts';
import { SessionRefStore } from '../core/conversation/session-refs.ts';
import { TaskBoard } from '../core/tasks/task-board.ts';
import { TriggerStore } from '../core/triggers/trigger-store.ts';
import { PluginRegistry } from '../core/plugins/plugin-registry.ts';
import { McpRegistry } from '../core/mcp/registry.ts';
import { ToolCallAuditLog } from '../core/mcp/tool-audit.ts';
import { ToolApprovalQueue } from '../core/mcp/tool-approvals.ts';
import { buildToolchainReport, persistToolchainDirsFile } from './toolchain.ts';
import { newId, now } from '../core/util.ts';
import { exportHostBackup } from './backup-export.ts';
import { TriggerScheduler } from './trigger-scheduler.ts';
import { UpdateService } from './update-service.ts';
import { ChatClient, type RateLimitEvent } from '../core/models/chat-client.ts';
import { RateWindowStore } from '../core/models/rate-windows.ts';
import { ModelRegistry } from '../core/models/registry.ts';
import { ModelAgentAdapter } from '../core/models/model-adapter.ts';
import type { ChatToolCall, ChatToolDefinition, CredentialStore } from '../core/models/types.ts';
import { HostError } from './host-error.ts';
import {
  buildCredentialsStore, ensureCatalogAgent, loadCatalog, loadToolchainDirs, seedDefaultAgent,
} from './host-bootstrap.ts';
import {
  attemptsForAgent, priceForAgent as priceForAgentWith,
} from './host-pricing.ts';
import { callAgentTool as callMcpTool, exposedToolName, toolsForAgent as listAgentTools } from './host-tools.ts';
import { builtinToolsForAgent, callBuiltinTool, isBuiltinTool } from './builtin-tools.ts';
import type { McpToolRoute } from './host-tools.ts';
import { runTask as runHostTask, type TaskRunResult } from './host-tasks.ts';
import type {
  HostConfig, HostPresentationConfig, HostServiceConfig, HostSnapshot, HostStorageConfig, RemoteController,
  DesktopController,
} from './host-config.ts';

// Re-exported so existing importers keep working after the type move.
export type {
  HostConfig, HostPresentationConfig, HostServiceConfig, HostSnapshot, HostStorageConfig, RemoteController,
  DesktopController,
};

// Re-exported so existing importers (`import { HostError } from '../app-host.ts'`)
// keep working; the class itself lives in `host-error.ts` to keep the error
// classifier free of a cycle through this module.
export { HostError };

// Channel classification lives in `channel-policy.ts`: every contract channel is
// listed as either `save` (persist the SQLite snapshot after success) or `none`,
// and the same table carries its payload shape. The compiler enforces coverage.

/** Oldest entries are dropped beyond this many host-level errors. */
export const MAX_HOST_ERRORS = 200;

export class AppHost {
  db: LocalDatabase;
  /** The fetch implementation for outbound provider calls (injectable in tests). */
  fetchImpl: typeof fetch;
  roster: AgentRoster;
  engine: GroupEngine;
  skills: SkillRegistry;
  memory: MemoryService;
  ledger: BudgetLedger;
  remote: RemoteAccess;
  sink: CollectingEventSink;
  adapter: AgentAdapter;
  registry: ModelRegistry;
  credentials: CredentialStore;
  chatClient: ChatClient;
  modelAdapter: ModelAgentAdapter;
  writer: IncrementalWriter;
  /** problems found while reading the user catalog, shown in the UI */
  catalogProblems: string[];
  /** diagnostic sink; a no-op unless the shell provides one */
  log: (step: string, detail?: string) => void;
  /** the private Node.js runtime, or null when the platform is unsupported */
  runtimeManager: RuntimeManager | null;
  /** installs, updates and removes agent CLIs; the runner is injectable for tests */
  agentInstaller: AgentInstaller;
  /** per-agent git worktrees; see worktree-manager.ts */
  worktrees: WorktreeManager;
  /** provider session handles, per group and agent; see session-refs.ts */
  sessionRefs: SessionRefStore;
  /** the last one-line report from each agent, for its card */
  statusLines = new Map<Identifier, AgentStatusLine>();
  /** tasks and their dispatches; see task-board.ts */
  tasks: TaskBoard;
  /**
   * The windows providers said they are still in; see models/rate-windows.ts.
   *
   * Owned here rather than inside the client so it can be persisted, shown, and read by
   * the failover decision — the same rows in all three places.
   */
  rateWindows: RateWindowStore;
  /** scheduled and webhook entry points; see triggers/trigger-store.ts */
  triggers: TriggerStore;
  /**
   * Fires due triggers and owns the schedule timer.
   *
   * Owned here rather than in the entry point so `close()` can always stop it: a tick
   * firing after the database closed writes into nothing and fails where nobody looks.
   */
  private triggerScheduler: TriggerScheduler;
  /** installed adapter plugins and the agents they answer for; see plugins/ */
  plugins: PluginRegistry;
  /** installed MCP tool servers; see mcp/ */
  mcp: McpRegistry;
  toolAudit: ToolCallAuditLog;
  toolApprovals: ToolApprovalQueue;
  /** directories searched for node/npm before PATH; persisted beside the database */
  toolchainDirs: string[];
  /** in-client updates: check/download/verify/install; see update-service.ts */
  updateService: UpdateService;
  /** path of the state database, used to locate the toolchain settings file */
  dbPath: string;
  /** JSONL archive for audit rows rotated out of the live table, or null for :memory: */
  auditArchive: AuditArchive | null;
  /** save/restore coordinator; kept separate to hold the cross-service table mapping */
  persistence: HostPersistence;
  bindings = new Map<Identifier, AgentModelBinding>();
  /** Exposed model tool name -> MCP server/tool pair. */
  private mcpToolRoutes = new Map<string, McpToolRoute>();
  /**
   * In-flight adapter calls per agent, refcounted rather than a set.
   * The same agent can be speaking in two groups at once; a set would let the
   * first group to finish clear the "working" badge while the second still waits.
   */
  private agentTurns = new Map<Identifier, number>();
  remoteController: RemoteController | null = null;
  /** the desktop window, or null in a browser tab or a headless run; see host-config.ts */
  desktopController: DesktopController | null = null;
  clock: () => number;
  appName: string;
  appVersion: string;
  startedAt: number;
  errors: string[] = [];

  /** Records a host-level error, keeping the diagnostic list bounded. */
  private recordError(message: string): void {
    this.errors.push(message);
    if (this.errors.length > MAX_HOST_ERRORS) {
      this.errors.splice(0, this.errors.length - MAX_HOST_ERRORS);
    }
  }

  constructor(config: HostConfig = {}) {
    this.clock = config.clock ?? now;
    this.appName = config.appName ?? 'Looma Desk';
    this.appVersion = config.appVersion ?? APP_VERSION;
    this.db = new LocalDatabase(config.dbPath ?? ':memory:', this.clock);
    this.db.open();
    this.dbPath = config.dbPath ?? ':memory:';
    // Audit rows that leave the live table are appended here instead of vanishing.
    // The archive is a file beside the database, like toolchain settings and backups.
    this.auditArchive = this.dbPath === ':memory:'
      ? null
      : new AuditArchive({ filePath: join(dirname(this.dbPath), 'audit-archive.jsonl') });
    this.writer = new IncrementalWriter(this.db);
    // Remember where Node lives when PATH does not reach it. Loaded before the
    // installer so the same list is used for probing and for executing.
    this.toolchainDirs = loadToolchainDirs(config, this.dbPath);
    this.agentInstaller = config.agentInstaller
      ?? new AgentInstaller({ extraDirs: this.toolchainDirs });
    // The host's diagnostic sink reaches the installer through this hook; without
    // it every "package manager: none found" line is dropped before it exists.
    this.agentInstaller.log = (step, detail) => this.log(step, detail ?? '');
    this.log = config.log ?? (() => {});
    // The same runner that installs agents also shells out for git, so a test that
    // injects a fake never spawns a process for worktree operations either.
    this.worktrees = new WorktreeManager({
      runner: config.worktreeRunner ?? this.agentInstaller.runner,
      root: config.worktreeRoot
        ?? (this.dbPath === ':memory:'
          ? join(tmpdir(), 'looma-desk-worktrees', String(process.pid))
          : worktreeRootFor(dirname(this.dbPath))),
      clock: this.clock,
    });
    this.runtimeManager = config.runtimeDir
      ? new RuntimeManager({ root: config.runtimeDir, log: (step, detail) => this.log(step, detail ?? '') })
      : null;
    // setRuntime() also re-points the search path: assigning `runtime` alone made
    // the runtime visible to detection (which probes an absolute path) but not to
    // the commands that actually install anything.
    if (this.runtimeManager) this.agentInstaller.setRuntime(this.runtimeManager);
    this.catalogProblems = loadCatalog(this.agentInstaller, config.catalogDocument, config.catalogPath);
    this.sink = new CollectingEventSink();
    this.registry = new ModelRegistry(this.clock);
    this.credentials = config.credentials ?? buildCredentialsStore(config, this.log);
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.rateWindows = new RateWindowStore({ clock: this.clock });
    this.chatClient = new ChatClient({
      credentials: this.credentials,
      fetchImpl: this.fetchImpl,
      clock: this.clock,
      // A 429 carries the only fact worth keeping about a rate limit: when not to
      // knock. Recording it here survives the restart that would otherwise forget it.
      onRateLimit: (event) => this.noteRateLimit(event),
    });
    // Real models when an agent is bound to one; deterministic mock otherwise so a
    // fresh install still works offline with no key.
    this.modelAdapter = new ModelAgentAdapter({
      registry: this.registry,
      client: this.chatClient,
      modelFor: (agentId) => this.bindings.get(agentId) ?? null,
      personaFor: (agentId) => this.roster.get(agentId)?.persona ?? '',
      outputTokensFor: (agentId) => {
        const binding = this.bindings.get(agentId);
        return binding ? this.registry.findModel(binding.providerId, binding.model)?.maxOutputTokens : undefined;
      },
      // Read at call time, not captured: a window recorded one turn ago must change the
      // next turn's route without rebuilding the adapter.
      coolingFor: (target) => this.rateWindows.coolingAt(target.providerId, target.model, this.clock()),
      toolsFor: (agentId, _groupId, signal) => this.toolsForAgent(agentId, signal),
      callTool: (agentId, call, signal) => this.callAgentTool(agentId, call, signal),
    });
    this.plugins = new PluginRegistry({ clock: this.clock });
    this.mcp = new McpRegistry({ clock: this.clock });
    this.toolAudit = new ToolCallAuditLog({ clock: this.clock });
    this.toolApprovals = new ToolApprovalQueue({ clock: this.clock });
    this.mcp.onServerInvalidated = (serverId) => { this.toolApprovals.forgetServer(serverId); };
    const mock = new MockAgentAdapter();
    this.adapter = config.adapter ?? new RoutingAgentAdapter({
      fallback: mock,
      // A bound, enabled plugin answers first: that is what installing an adapter
      // means. Everything else keeps the old route, so an agent with no plugin is
      // unaffected by the plugin surface existing at all.
      selectFor: (agentId) => this.plugins.adapterFor(agentId) ?? (this.bindings.has(agentId) ? this.modelAdapter : null),
    });
    this.roster = new AgentRoster(this.sink);
    this.ledger = new BudgetLedger();
    this.sessionRefs = new SessionRefStore(this.clock);
    this.tasks = new TaskBoard({ clock: this.clock });
    this.triggers = new TriggerStore({ clock: this.clock });
    this.engine = new GroupEngine({
      adapter: this.adapter,
      ledger: this.ledger,
      // A reply that carried a provider session handle is kept here, so the next
      // turn continues the conversation instead of re-sending it.
      sessionRefs: this.sessionRefs,
      sink: this.sink,
      clock: this.clock,
      // The pre-inference estimate is priced from the agent's bound model, so a
      // `maxCost` cap means the same thing whether the model is cheap or dear.
      priceFor: (agentId) => this.priceForAgent(agentId),
      personaFor: (agentId) => this.roster.get(agentId)?.persona ?? '',
      nameFor: (agentId) => this.roster.get(agentId)?.displayName ?? agentId,
      worktreeFor: (agentId) => this.worktrees.list(agentId).at(-1)?.path ?? null,
      outputTokensFor: (agentId) => this.modelAdapter.outputTokensFor(agentId),
      attemptsFor: (agentId) => this.attemptsForAgent(agentId),
      onAgentActivity: (agentId, active) => this.noteAgentActivity(agentId, active),
      // The agent's own one-line report, kept for its card. Not persisted here: the
      // save path writes it, and a report that arrives mid-round must not force one.
      onAgentStatus: (line) => { this.statusLines.set(line.agentId, line); },
      onRoundEnded: (summary) => {
        try {
          config.notify?.(summary);
        } catch {
          // A missing tray/notification service is not a conversation failure.
        }
      },
      skillsFor: (agentId, groupId) => this.skills.forAgent(agentId, groupId ?? null)
        .map((s) => `${s.frontmatter.name}: ${s.body}`),
      // The query is the instruction the person just typed. Using the agent id made
      // retrieval score zero against every memory (no keyword overlap), so nothing
      // was ever injected — and the injection audit never had an entry to record.
      memoriesFor: (agentId, groupId, queryText) => this.recallFor(agentId, groupId, queryText),
      // Durable per turn rather than per dispatch: a round can take minutes, and a
      // force-kill in the middle used to lose the whole round including the question.
      onProgress: () => {
        try {
          this.save();
        } catch (e) {
          this.recordError(`persist during round failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });
    this.skills = new SkillRegistry(this.sink);
    this.triggerScheduler = new TriggerScheduler({
      triggers: this.triggers,
      engine: this.engine,
      clock: this.clock,
      persist: () => { this.save(); },
      recordError: (message) => this.recordError(message),
    });
    this.memory = new MemoryService(this.sink, this.clock);
    this.remote = new RemoteAccess({
      clock: this.clock,
      sink: this.sink,
      codeFactory: config.pairingCodeFactory,
      auditOptions: {
        onRotate: (records) => {
          if (!this.auditArchive) return;
          try {
            this.auditArchive.append(records);
          } catch (e) {
            const detail = e instanceof Error ? e.message : String(e);
            this.recordError(`audit archive failed: ${detail}`);
            this.log('audit archive failed', detail);
            throw e;
          }
        },
        onRotateError: (e, reason) => {
          const detail = e instanceof Error ? e.message : String(e);
          this.log('audit rotation failed', `${reason}: ${detail}`);
        },
      },
    });
    // Updates talk only to this repository's GitHub Releases and persist only
    // the auto-check preference, beside the database like the toolchain dirs.
    this.updateService = config.updateService ?? new UpdateService({
      currentVersion: this.appVersion,
      arch: process.arch,
      settingsDir: this.dbPath === ':memory:' ? null : dirname(this.dbPath),
      // The verified installer waits in the app data directory, not the
      // shared temp area a sandboxed child could once be granted wholesale.
      downloadDir: this.dbPath === ':memory:' ? undefined : join(dirname(this.dbPath), 'updates'),
      // Update traffic prefers Chromium's stack (system proxy) when the
      // shell provides it; see src/shell/update-fetch.ts.
      fetchImpl: config.updateFetchImpl ?? this.fetchImpl,
      clock: this.clock,
    });
    this.persistence = new HostPersistence(this);
    this.startedAt = this.clock();
  }

  /** Agents currently inside an adapter call, in stable order for the UI. */
  activeAgentIds(): Identifier[] {
    return [...this.agentTurns.keys()].sort();
  }

  /**
   * Runs one dispatched task to completion.
   *
   * The dispatch is taken before the turn and presented after it, which is what
   * makes the completion authoritative: if the attempt was abandoned while the
   * provider was answering, `complete()` refuses and the reply stands as a message
   * rather than silently closing work a person had already taken back.
   */
  async runTask(taskId: Identifier): Promise<TaskRunResult> {
    return runHostTask(this, taskId);
  }

  /**
   * Runs one trigger: posts its instruction and runs a round on the group.
   *
   * A round already in flight is reported as `busy` rather than thrown; see
   * TriggerScheduler for the failure rules and the state changes.
   */
  async fireTrigger(
    triggerId: Identifier,
    payload: string | null = null,
    deliveryId: string | null = null,
  ): Promise<{
    trigger: Trigger;
    /** `completed`, the engine's own stop reason, `busy`, or `failed` */
    reason: string;
    detail: string | null;
    messages: Message[];
  }> {
    return this.triggerScheduler.fire(triggerId, payload, deliveryId);
  }

  /** Fires every trigger whose slot has come due; see TriggerScheduler.tick(). */
  async tickTriggers(at: number = this.clock()): Promise<{ triggerId: Identifier; reason: string }[]> {
    return this.triggerScheduler.tick(at);
  }

  /** Starts the schedule; call after `restore()`. */
  startTriggers(everyMs = 15_000): void {
    this.triggerScheduler.start(everyMs);
  }

  stopTriggers(): void {
    this.triggerScheduler.stop();
  }

  /**
   * Remembers one provider window and commits it at once.
   *
   * Committed immediately because surviving a restart is the entire point: a window lost
   * with the process is exactly the state that sends the next launch back into a
   * provider that is still cooling. A failed save is reported and does not fail the
   * call — the 429 is the caller's problem, the bookkeeping is ours.
   */
  private noteRateLimit(event: RateLimitEvent): void {
    try {
      this.rateWindows.record({
        providerId: event.provider.id,
        model: event.model,
        until: event.until,
        source: event.source,
        status: event.status,
        observedAt: this.clock(),
      });
      this.save();
    } catch (e) {
      this.recordError(`persist after rate limit failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The last reported status line for every agent that has one. */
  agentStatuses(): AgentStatusLine[] {
    return [...this.statusLines.values()].sort((a, b) => a.agentId.localeCompare(b.agentId));
  }

  private noteAgentActivity(agentId: Identifier, active: boolean): void {
    const count = this.agentTurns.get(agentId) ?? 0;
    if (active) this.agentTurns.set(agentId, count + 1);
    else if (count <= 1) this.agentTurns.delete(agentId);
    else this.agentTurns.set(agentId, count - 1);
  }

  /**
   * Declared price for whatever will answer as this agent, or null.
   *
   * Uses the binding's own model first, then the price table's model-only lookup, so
   * a model added without an explicit override still gets a price when it is a known
   * name. An unbound agent uses the offline adapter's declared synthetic price.
   * An unlisted model on a provider marked local is free, not "unknown".
   */
  priceForAgent(agentId: Identifier): { input: number; output: number } | null {
    return priceForAgentWith(this, agentId);
  }

  /** A model-visible, provider-safe name for one MCP tool. */
  private exposedToolName(serverId: Identifier, tool: string): string {
    return exposedToolName(this.mcpToolRoutes, serverId, tool);
  }

  /**
   * Tools an agent can call this turn, from every enabled MCP server.
   *
   * The model receives sanitized, unique names while the host keeps the mapping back
   * to the server/tool. Tools the agent's allowed/denied sets exclude are not even
   * advertised, so the model cannot discover them accidentally.
   */
  async toolsForAgent(agentId: Identifier, signal?: AbortSignal): Promise<ChatToolDefinition[]> {
    const denied = this.roster.get(agentId)?.tools.denied ?? [];
    const mcpTools = await listAgentTools({
      mcp: this.mcp,
      roster: this.roster,
      routes: this.mcpToolRoutes,
      recordError: (message) => this.recordError(message),
    }, agentId, signal);
    // Built-in tools come first and are on by default (denied selectors still
    // win); MCP tools keep default-deny on top.
    return [...builtinToolsForAgent(denied), ...mcpTools];
  }

  /** Workspace root for an agent's built-in file/shell tools. */
  agentWorkspace(agentId: Identifier): string {
    const worktree = this.worktrees.list(agentId).at(-1)?.path;
    if (worktree) return worktree;
    const safe = agentId.replace(/[^A-Za-z0-9_-]/g, '_') || 'agent';
    return this.dbPath === ':memory:'
      ? join(tmpdir(), 'looma-agent-workspaces', String(process.pid), safe)
      : join(dirname(this.dbPath), 'agent-workspaces', safe);
  }

  /** Executes a model tool call: built-in tools locally, the rest via MCP. */
  async callAgentTool(
    agentId: Identifier,
    call: ChatToolCall,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> {
    if (isBuiltinTool(call.name)) {
      return callBuiltinTool({
        fetchImpl: this.fetchImpl,
        workspaceFor: (id) => this.agentWorkspace(id),
        denied: this.roster.get(agentId)?.tools.denied ?? [],
        auditToolCall: (input) => { this.toolAudit.record(input); },
        approveToolCall: (input, sig) => this.toolApprovals.request(input, sig),
      }, agentId, call, signal);
    }
    return callMcpTool({
      mcp: this.mcp,
      roster: this.roster,
      routes: this.mcpToolRoutes,
      auditToolCall: (input) => { this.toolAudit.record(input); },
      approveToolCall: (input, signal) => this.toolApprovals.request(input, signal),
    }, agentId, call, signal);
  }

  /** Worst-case input-bearing attempts reserved by the budget preflight. */
  attemptsForAgent(agentId: Identifier): number {
    return attemptsForAgent(this, agentId);
  }

  // Explicit desktop action: generate pairing material for the phone to scan.
  beginPairing(): PairingChallenge | null {
    this.remote.enable();
    return this.remote.startPairing();
  }

  completePairing(code: string, label: string, publicKey: string): ReturnType<RemoteAccess['completePairing']> {
    return this.remote.completePairing(code, label, publicKey);
  }

  /**
   * Memories relevant to this turn across every scope, plus one audit row.
   *
   * The person's instruction is the query, because that is the text a relevant memory
   * shares keywords with. Retrieval that scored against the agent id always returned
   * nothing, which made both the memory feature and its audit log look implemented
   * while doing no work.
   *
   * Long-term facts come first so they keep the primary scope recorded on the log, then
   * persona, session and shared notes share whatever token budget is left. Records with
   * no owner or group (the ones written from the settings panel) are global and match
   * every request; records bound to another agent or group stay hidden.
   */
  recallFor(agentId: Identifier, groupId: Identifier, queryText: string): string[] {
    // Drop expired records as turns happen so they do not accumulate in memory and
    // on disk; the next save removes the rows the writer adopted on restore.
    this.memory.pruneExpired();
    const query = queryText.trim() || agentId;
    const policy = { maxTokens: 160, recencyHalfLifeMs: 7 * 24 * 3600 * 1000, minScore: 0.01 };
    const { hits } = this.memory.buildInjectionAcross(
      {
        maxTokens: 400,
        requests: [
          { scope: 'long-term', text: query, policy, ownerId: agentId, groupId },
          { scope: 'persona', text: query, policy, ownerId: agentId },
          { scope: 'session', text: query, policy, ownerId: agentId, groupId },
          { scope: 'shared', text: query, policy, groupId },
        ],
      },
      'group',
      groupId,
    );
    return hits.map((h) => h.record.text);
  }

  // ---- persistence -------------------------------------------------------

  /** Persists changed rows incrementally; see HostPersistence. */
  save(): number {
    return this.persistence.save();
  }

  /** Statistics of the last save, for diagnostics. */
  saveStats(): { written: number; skipped: number } {
    return { ...this.writer.last };
  }

  /**
   * Removes a credential once nothing refers to it any more.
   *
   * The renderer types every key under one shared ref, so two providers can point at
   * the same secret. Deleting on sight would silently break the survivor; refusing to
   * delete would leave a live key on disk for a provider that no longer exists. Count
   * the references and only drop the secret when the last one goes.
   */
  releaseCredentialIfUnused(ref: string): string | null {
    const stillUsed = this.registry.listProviders().some((p) => p.credentialRef === ref);
    if (stillUsed) return null;
    if (this.credentials.get(ref) === null) return null;
    this.credentials.remove(ref);
    this.log('credentials', `released unused credential ${ref}`);
    return ref;
  }

  /** Builds the toolchain card's payload; see `toolchain.ts`. */
  async toolchainReport(): Promise<ToolchainStatus> {
    return buildToolchainReport(this.agentInstaller, this.toolchainDirs);
  }

  /** Writes the toolchain directories so the next launch remembers them. */
  persistToolchainDirs(dirs: string[]): void {
    persistToolchainDirsFile(dirname(this.dbPath), dirs, this.log);
  }

  /**
   * Builds a plain-JSON archive of all local state and, when there is a data folder,
   * writes it there.
   *
   * Never includes a secret: see backup.ts, which removes provider headers, in-URL
   * credentials and the credential file by construction. The document is returned to
   * the caller as well, so a browser-only run can still download it and a person can
   * see what was written without opening the folder.
   */
  exportBackup(): ReturnType<typeof exportHostBackup> {
    return exportHostBackup({
      appName: this.appName,
      appVersion: this.appVersion,
      at: this.clock(),
      dbPath: this.dbPath,
      snapshot: this.snapshot(),
      providers: this.registry.listProviders(),
      models: this.registry.listModels(),
      bindings: Object.fromEntries(this.bindings),
      log: this.log,
    });
  }

  /**
   * Restores persisted state into the live services; see HostPersistence.
   * A first launch (empty roster, no seed marker yet) also gets the default
   * Hermes agent, written straight to disk so it survives a force-kill
   * before the first mutation-triggered save.
   */
  restore(): number {
    const restored = this.persistence.restore();
    if (seedDefaultAgent(this.db, this.roster, this.clock)) {
      // The seeded row is already on disk; adopt it so deleting the agent as
      // the first action after launch removes the row instead of reviving it.
      this.writer.adopt('agents', this.roster.list(true).map((a) => a.id));
    }
    return restored;
  }

  /**
   * Gives every already-installed catalog package its roster agent, once.
   * The shell calls this after restore() so an agent installed from the store
   * in an older version (Pi, say) is simply there on the agents page after an
   * update, without first opening the store. Local binary probes only — no
   * registry/latest-version traffic — and a deleted agent stays deleted (the
   * marker in ensureCatalogAgent). Returns the names created.
   */
  async syncInstalledCatalogAgents(): Promise<string[]> {
    const first = this.registry.listModels()[0];
    const deps = {
      db: this.db,
      roster: this.roster,
      bindings: this.bindings,
      firstModel: first ? { providerId: first.providerId, model: first.model } : null,
      clock: this.clock,
    };
    const created: string[] = [];
    await Promise.all(this.agentInstaller.catalog.map(async (pkg) => {
      try {
        if (await this.agentInstaller.installedVersion(pkg) === null) return;
        const name = ensureCatalogAgent(deps, pkg);
        if (name) created.push(name);
      } catch (e) {
        this.log('catalog agent sync failed', `${pkg.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }));
    if (created.length > 0) {
      this.save();
      this.log('catalog agents created', created.join(', '));
    }
    return created;
  }

  close(): void {
    // The scheduler is the first thing to stop: a tick that starts after the database
    // closed writes into nothing, and a pending tick keeps a headless run alive.
    this.stopTriggers();
    // A plugin turn owns a child process; closing the database under a running child
    // would leave it writing into nothing. Stop them first.
    this.plugins.close();
    // MCP sessions own child processes too; abort them so nothing outlives the host.
    this.mcp.close();
    this.toolApprovals.close();
    this.db.close();
  }

  snapshot(): HostSnapshot {
    const messages: Record<Identifier, Message[]> = {};
    for (const [gid, list] of this.engine.timelines) messages[gid] = [...list];
    return {
      agents: this.roster.export(),
      groups: [...this.engine.groups.values()],
      messages,
      skills: this.skills.list(),
      memories: this.memory.list(),
      injections: [...this.memory.injections],
      audits: this.remote.auditRecords(),
      devices: this.remote.trustedDevices(),
      usage: Object.fromEntries(this.ledger.usage),
      ledgerHardStops: [...this.ledger.hardStopped],
    };
  }

  // ---- typed dispatch ----------------------------------------------------

  /**
   * The one business boundary, typed by the contract maps: the payload a
   * caller must send and the value it gets back are `IpcRequestMap[K]` /
   * `IpcResponseMap[K]` for the channel it named. Callers holding untrusted
   * wire data (the HTTP surfaces) cast once at their edge; the runtime
   * envelope and field validation inside `handle()` is what actually
   * protects the handlers, and it runs regardless of what the types claim.
   */
  async dispatch<K extends IpcChannel>(channel: K, payload: IpcRequestMap[K]): Promise<IpcResponseMap[K]> {
    const result = await this.handle(channel, payload);
    // Durability: never rely on a graceful shutdown to keep committed work.
    if (CHANNELS_REQUIRING_SAVE.has(channel)) {
      try {
        this.save();
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        this.recordError(`persist failed after ${channel}: ${detail}`);
        // IncrementalWriter.save() discarded its staged snapshot when the transaction
        // failed. reset() would additionally forget the live row ids and make deleted
        // rows invisible to the next save, resurrecting them after a restart. Keep the
        // last committed snapshot intact so both puts and deletions can be retried.
        // The change is already in memory. Returning success here was a lie: the
        // caller would report "saved" and a restart would lose the work. The error
        // says exactly that, in words that are safe to show to a remote device.
        throw new PersistenceError(String(channel), detail);
      }
    }
    return result;
  }
  /**
   * Routes a channel to its domain handler.
   *
   * This used to be a single switch with 47 arms. The arms now live in
   * `src/host/handlers/`, grouped by domain, so a change to model providers no longer
   * means editing the same function that also holds the group engine. Routing is a
   * table lookup; an unknown channel fails loudly rather than returning undefined.
   */
  async handle<K extends IpcChannel>(channel: K, payload: IpcRequestMap[K]): Promise<IpcResponseMap[K]> {
    const handler = channelHandlers().get(channel);
    if (!handler) throw new HostError(`Unhandled channel: ${String(channel)}`);
    // Envelope validation runs before the handler can cast a malformed payload.
    // It takes the payload as unknown on purpose: the static type is the
    // declared shape, this check is about the bytes that actually arrived.
    validateChannelPayload(channel, payload);
    return handler(this, payload) as Promise<IpcResponseMap[K]>;
  }
}
