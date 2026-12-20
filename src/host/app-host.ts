// Composition root. Owns every domain service, persists state locally, and
// exposes ONE typed dispatch used by the desktop renderer and the remote gateway.
// No Electron dependency: the same host runs headless and is fully testable.
import type {
  Agent,
  Group,
  Message,
  Skill,
  MemoryRecord,
  AuditRecord,
  UsageEntry,
  Identifier,
  AgentModelBinding,
} from '../contracts/domain.ts';
import { APP_VERSION } from '../contracts/domain.ts';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IpcChannel, ToolchainStatus } from '../contracts/ipc.ts';
import { IPC_CHANNELS } from '../contracts/ipc.ts';
import { PersistenceError } from './persistence-error.ts';
import { AgentRoster } from '../core/roster/agent-roster.ts';
import { GroupEngine, type RoundEndedSummary } from '../core/conversation/group-engine.ts';
import { SkillRegistry } from '../core/capabilities/skill-registry.ts';
import { MemoryService } from '../core/recall/memory-service.ts';
import { BudgetLedger } from '../core/ledger/budget-ledger.ts';
import { RemoteAccess } from '../core/remote/remote-access.ts';
import { AuditArchive } from '../core/remote/audit-archive.ts';
import type { PairingChallenge } from '../core/remote/pairing.ts';
import { MOCK_PRICE, MockAgentAdapter, type AgentAdapter } from '../core/adapters/agent-adapter.ts';
import { RoutingAgentAdapter } from '../core/adapters/routing-adapter.ts';
import { CollectingEventSink } from '../core/events.ts';
import { LocalDatabase } from '../core/storage/database.ts';
import { IncrementalWriter } from './persistence.ts';
import { HostPersistence } from './host-persistence.ts';
import { CHANNELS_REQUIRING_SAVE, validateChannelPayload } from './channel-policy.ts';
import { channelHandlers } from './handlers/index.ts';
import { AgentInstaller, type CommandRunner } from '../core/agents/agent-installer.ts';
import { RuntimeManager } from '../core/agents/runtime-manager.ts';
import { WorktreeManager, worktreeRootFor } from '../core/agents/worktree-manager.ts';
import { SessionRefStore } from '../core/conversation/session-refs.ts';
import { TaskBoard } from '../core/tasks/task-board.ts';
import { TriggerStore } from '../core/triggers/trigger-store.ts';
import { PluginRegistry } from '../core/plugins/plugin-registry.ts';
import { McpRegistry } from '../core/mcp/registry.ts';
import type {
  AgentStatusLine, TaskDispatch, Trigger, WorkTask,
} from '../contracts/domain.ts';
import { nodeInstallCandidates } from '../core/agents/binary-locator.ts';
import { t } from '../core/i18n.ts';
import {
  buildToolchainReport, hasNodeInDir, persistToolchainDirsFile, readRememberedToolchainDirs,
} from './toolchain.ts';
import { readFileSync, existsSync } from 'node:fs';
import { newId, now } from '../core/util.ts';
import { exportHostBackup } from './backup-export.ts';
import { readCredentialsFile, writeCredentialsFile } from './credential-file.ts';
import { TriggerScheduler } from './trigger-scheduler.ts';
import { ChatClient, DEFAULT_MAX_RETRIES, type RateLimitEvent } from '../core/models/chat-client.ts';
import { RateWindowStore } from '../core/models/rate-windows.ts';
import {
  MemoryCredentialStore, credentialsFileStore, plaintextCodec, type SecretsCodec,
} from '../core/models/credentials.ts';
import { ModelRegistry } from '../core/models/registry.ts';
import { ModelAgentAdapter } from '../core/models/model-adapter.ts';
import { priceForModel } from '../core/models/pricing.ts';
import type { ChatToolCall, ChatToolDefinition, CredentialStore, ProviderConfig } from '../core/models/types.ts';
import { HostError } from './host-error.ts';

/** Files, directories and persisted settings the host reads or writes. */
export interface HostStorageConfig {
  dbPath?: string;
  /**
   * Absolute path of the credential file. When absent, secrets live in memory only
   * and a restart requires re-entering the key. When present, they persist there.
   */
  credentialsPath?: string;
  /**
   * Seals each secret before it reaches disk: the desktop shell supplies the OS
   * keystore here, so the file on disk holds ciphertext rather than a key.
   *
   * Without it a configured `credentialsPath` stores plaintext, which is only right
   * for a headless development run the person asked for explicitly.
   */
  secretsCodec?: SecretsCodec;
  /** directory that owns the private runtime */
  runtimeDir?: string;
  /** extra catalog entries, as JSON text; malformed input is reported, not fatal */
  catalogDocument?: string;
  /** path to a catalog file to read at startup */
  catalogPath?: string;
  /**
   * Extra directories to search for node/npm before PATH.
   *
   * A portable Node install (for example extracted straight to D:\) is not on
   * PATH, and the app would otherwise report "npm missing" forever. The person
   * can point us at it once; it is remembered beside the database.
   */
  toolchainDirs?: string[];
  /** root for per-agent worktrees; defaults to a directory beside the database */
  worktreeRoot?: string;
}

/** Dependencies and side-effect hooks injected by the shell or by tests. */
export interface HostServiceConfig {
  adapter?: AgentAdapter;
  clock?: () => number;
  pairingCodeFactory?: () => string;
  credentials?: CredentialStore;
  fetchImpl?: typeof fetch;
  /** injected in tests so no real process is spawned */
  agentInstaller?: AgentInstaller;
  /** injectable process runner for git, so tests never spawn one */
  worktreeRunner?: CommandRunner;
}

/** Identity and advisory presentation hooks. None of these affect round logic. */
export interface HostPresentationConfig {
  appName?: string;
  appVersion?: string;
  /** optional diagnostic sink; the desktop shell wires this to the startup log */
  log?: (step: string, detail?: string) => void;
  /**
   * Presentation hook for a finished round. The desktop shell plugs the native
   * notification in here; headless runs simply leave it out. It is advisory and
   * must never affect the round itself.
   */
  notify?: (summary: RoundEndedSummary) => void;
}

export interface HostConfig extends HostStorageConfig, HostServiceConfig, HostPresentationConfig {}

export interface HostSnapshot {
  agents: Agent[];
  groups: Group[];
  messages: Record<Identifier, Message[]>;
  skills: Skill[];
  memories: MemoryRecord[];
  injections: ReturnType<MemoryService['export']>['injections'];
  audits: AuditRecord[];
  devices: ReturnType<RemoteAccess['trustedDevices']>;
  usage: Record<string, UsageEntry>;
  ledgerHardStops: string[];
}

// Re-exported so existing importers (`import { HostError } from '../app-host.ts'`)
// keep working; the class itself lives in `host-error.ts` to keep the error
// classifier free of a cycle through this module.
export { HostError };

/**
 * Optional hook owned by whoever can bring up TLS (serve.ts or the Electron main
 * process). Keeping it behind an interface means the host stays transport-agnostic
 * while the UI still has one dispatch path for every action.
 */
export interface RemoteController {
  start(): Promise<{ url: string; fingerprint: string; certFingerprint: string }>;
  pairingQr(): Promise<{ svg: string | null; code: string | null; url?: string; fingerprint?: string }>;
  stop(): Promise<void>;
}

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
  /** directories searched for node/npm before PATH; persisted beside the database */
  toolchainDirs: string[];
  /** path of the state database, used to locate the toolchain settings file */
  dbPath: string;
  /** JSONL archive for audit rows rotated out of the live table, or null for :memory: */
  auditArchive: AuditArchive | null;
  /** save/restore coordinator; kept separate to hold the cross-service table mapping */
  persistence: HostPersistence;
  bindings = new Map<Identifier, AgentModelBinding>();
  /** Exposed model tool name -> MCP server/tool pair. */
  private mcpToolRoutes = new Map<string, { serverId: Identifier; tool: string }>();
  /**
   * In-flight adapter calls per agent, refcounted rather than a set.
   * The same agent can be speaking in two groups at once; a set would let the
   * first group to finish clear the "working" badge while the second still waits.
   */
  private agentTurns = new Map<Identifier, number>();
  remoteController: RemoteController | null = null;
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
    this.toolchainDirs = this.loadToolchainDirs(config);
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
    this.catalogProblems = this.loadCatalog(config.catalogDocument, config.catalogPath);
    this.sink = new CollectingEventSink();
    this.registry = new ModelRegistry(this.clock);
    this.credentials = config.credentials ?? this.buildCredentialsStore(config);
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
      toolsFor: (agentId) => this.toolsForAgent(agentId),
      callTool: (agentId, call) => this.callAgentTool(agentId, call),
    });
    this.plugins = new PluginRegistry({ clock: this.clock });
    this.mcp = new McpRegistry({ clock: this.clock });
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
  async runTask(taskId: Identifier): Promise<{
    task: WorkTask;
    dispatch: TaskDispatch;
    reason: string;
    detail: string | null;
    messages: Message[];
  }> {
    const task = this.tasks.require(taskId);
    const owner = task.ownerAgentId;
    if (!owner) throw new HostError('This task has no owner to dispatch it to');
    const group = this.engine.groups.get(task.groupId);
    if (!group) throw new HostError('This task belongs to a group that no longer exists');
    if (!group.members.some((m) => m.agentId === owner)) {
      throw new HostError("The owner is not a member of this task's group");
    }
    // The UI exposes "dispatch" and "run" as separate controls. A task dispatched
    // by hand has an active attempt already; run must continue that attempt rather
    // than call dispatch() again and reject itself as already dispatched.
    const dispatch = task.status === 'dispatched'
      ? this.tasks.activeDispatch(taskId)
      : this.tasks.dispatch(taskId, owner);
    if (!dispatch) throw new HostError('This task has no active dispatch to run');
    const body = task.detail ? `${task.title}\n\n${task.detail}` : task.title;
    let result;
    try {
      result = await this.engine.runRound(
        task.groupId,
        { eventId: `task::${taskId}::${dispatch.id}`, author: { kind: 'human' }, body, mentions: [owner] },
        { speakers: [owner], taskId },
      );
    } catch (e) {
      // The dispatch must not stay `running` after a synchronous failure: nothing is
      // in flight, and the task has to be dispatchable again.
      this.tasks.fail(taskId, { dispatchId: dispatch.id, reason: e instanceof Error ? e.message : String(e) });
      throw e;
    }
    const answered = result.messages.filter((m) => m.author.kind === 'agent').length > 0;
    if (result.stopReason === 'completed' && answered) {
      const last = result.messages.filter((m) => m.author.kind === 'agent').at(-1);
      this.tasks.complete(taskId, { dispatchId: dispatch.id, note: last?.body ?? '' });
    } else {
      this.tasks.fail(taskId, { dispatchId: dispatch.id, reason: result.stopDetail ?? result.stopReason });
    }
    return {
      task: this.tasks.require(taskId),
      // The attempt as it stands now, not as it was when it was taken: a caller that
      // shows this back to a person must not see `running` after the run returned.
      dispatch: this.tasks.dispatches.get(dispatch.id) ?? dispatch,
      reason: result.stopReason,
      detail: result.stopDetail ?? null,
      messages: result.messages,
    };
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
    // The routers choose plugins before model bindings. A plugin has no declared
    // price in this build, so a configured cost cap must treat it as unknown and
    // fail closed rather than inheriting the offline mock's zero price.
    if (this.plugins.adapterFor(agentId)) return null;
    const binding = this.bindings.get(agentId);
    if (!binding) return { ...MOCK_PRICE };
    const targets = [binding, ...(binding.fallback ? [binding.fallback] : [])];
    let worst: { input: number; output: number } | null = null;
    try {
      for (const target of targets) {
        const info = this.registry.findModel(target.providerId, target.model);
        const provider = this.registry.getProvider(target.providerId);
        const price = priceForModel(target.model, provider, info);
        // Any reachable target with unknown price makes the cap unenforceable.
        if (price === null) return null;
        worst = worst
          ? { input: Math.max(worst.input, price.input), output: Math.max(worst.output, price.output) }
          : { ...price };
      }
      return worst;
    } catch {
      // A binding can briefly outlive a removed provider; keep the engine's
      // fail-closed behaviour rather than treating a missing provider as free.
      return null;
    }
  }

  /** A model-visible, provider-safe name for one MCP tool. */
  private exposedToolName(serverId: Identifier, tool: string): string {
    const safe = (value: string, max: number): string =>
      value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, max) || 'tool';
    const base = `mcp_${safe(serverId, 20)}_${safe(tool, 32)}`.slice(0, 64);
    let candidate = base;
    const sameRoute = (name: string): boolean => {
      const route = this.mcpToolRoutes.get(name);
      return route?.serverId === serverId && route.tool === tool;
    };
    for (let n = 2; this.mcpToolRoutes.has(candidate) && !sameRoute(candidate); n += 1) {
      const suffix = `_${n}`;
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      if (n > 100) break;
    }
    return candidate;
  }

  /**
   * Tools an agent can call this turn, from every enabled MCP server.
   *
   * The model receives sanitized, unique names while the host keeps the mapping back
   * to the server/tool. Tools the agent's allowed/denied sets exclude are not even
   * advertised, so the model cannot discover them accidentally.
   */
  async toolsForAgent(agentId: Identifier): Promise<ChatToolDefinition[]> {
    const agent = this.roster.get(agentId);
    const allowed = new Set(agent?.tools.allowed ?? []);
    const denied = new Set(agent?.tools.denied ?? []);
    const tools: ChatToolDefinition[] = [];
    for (const server of this.mcp.list()) {
      if (!server.enabled) continue;
      let listed = this.mcp.cachedTools(server.serverId);
      if (listed === null) {
        try {
          listed = await this.mcp.tools(server.serverId);
        } catch (e) {
          this.recordError(`mcp tools for ${server.serverId} failed: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
      }
      for (const tool of listed) {
        const reference = `${server.serverId}/${tool.name}`;
        const exposed = this.exposedToolName(server.serverId, tool.name);
        const selectors = [reference, tool.name, exposed];
        if (denied.has(reference) || denied.has(tool.name) || denied.has(exposed)) continue;
        if (allowed.size > 0 && !selectors.some((name) => allowed.has(name))) continue;
        this.mcpToolRoutes.set(exposed, { serverId: server.serverId, tool: tool.name });
        tools.push({
          name: exposed,
          description: (tool.description || `${tool.name} on ${server.name}`).slice(0, 1024),
          inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
            ? tool.inputSchema
            : { type: 'object', properties: {} },
        });
      }
    }
    return tools.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Executes a model tool call through the MCP registry. */
  async callAgentTool(
    agentId: Identifier,
    call: ChatToolCall,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> {
    const agent = this.roster.get(agentId);
    if (!agent) throw new HostError('Unknown agent');
    const route = this.mcpToolRoutes.get(call.name);
    if (!route) throw new HostError(`Unknown tool: ${call.name}`);
    // The route map is shared across agents; re-check this agent's allow/deny set
    // at execution time so a model cannot call a tool another agent was allowed
    // merely by naming it.
    const reference = `${route.serverId}/${route.tool}`;
    const selectors = [reference, route.tool, call.name];
    if (selectors.some((name) => agent.tools.denied.includes(name))) {
      throw new HostError('This agent is not allowed to call that tool');
    }
    if (agent.tools.allowed.length > 0 && !selectors.some((name) => agent.tools.allowed.includes(name))) {
      throw new HostError('This agent is not allowed to call that tool');
    }
    if (signal?.aborted) throw new HostError('The turn was cancelled');
    let args: Record<string, unknown> = {};
    if (call.arguments.trim()) {
      const parsed: unknown = JSON.parse(call.arguments);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new HostError('Tool arguments must be a JSON object');
      }
      args = parsed as Record<string, unknown>;
    }
    const result = await this.mcp.call(route.serverId, route.tool, args);
    return { text: result.text, isError: result.isError };
  }

  /** Worst-case input-bearing attempts reserved by the budget preflight. */
  attemptsForAgent(agentId: Identifier): number {
    if (this.plugins.adapterFor(agentId)) return 1;
    const binding = this.bindings.get(agentId);
    if (!binding) return 1;
    const targets = binding.fallback ? 2 : 1;
    // Each ChatClient call may retry up to DEFAULT_MAX_RETRIES times. A primary
    // failure can therefore be followed by a full fallback retry sequence.
    return targets * (DEFAULT_MAX_RETRIES + 1);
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
   * Reads the directories the person asked us to search for node/npm.
   *
   * A portable Node install is not on PATH, so without this the app would report
   * "npm missing" forever no matter how many times the person installed Node.
   * The list is remembered beside the database so it survives a restart.
   */
  private loadToolchainDirs(config: HostConfig): string[] {
    const fromConfig = (config.toolchainDirs ?? [])
      .map((dir) => dir.trim())
      .filter((dir) => dir.length > 0);
    const remembered = fromConfig.length > 0
      ? [...new Set(fromConfig)]
      : readRememberedToolchainDirs(dirname(this.dbPath));

    // Auto-detect first, so a portable Node on a drive root works with no setup.
    const detected = nodeInstallCandidates(process.platform, process.env)
      .filter((dir) => !remembered.includes(dir) && hasNodeInDir(dir));
    return [...remembered, ...detected];
  }

  /**
   * Chooses where secrets live.
   *
   * Default stays memory-only: persisting a secret is a decision the caller makes by
   * passing `credentialsPath`, not something that starts happening because a database
   * directory was available. With a path but no codec the file is plaintext, which
   * the log says plainly so it is a visible choice, not a silent default.
   */
  private buildCredentialsStore(config: HostConfig): CredentialStore {
    if (!config.credentialsPath) return new MemoryCredentialStore();

    const file = config.credentialsPath;
    const codec: SecretsCodec = config.secretsCodec ?? plaintextCodec;
    const store = credentialsFileStore(
      () => readCredentialsFile(file, this.log),
      (data) => writeCredentialsFile(file, data),
      codec,
    );
    this.log('credentials', `persistent store at ${file}${config.secretsCodec ? ' (sealed)' : ' (plaintext)'}`);
    return store;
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
   * Reads the user catalog. A missing file is normal; a malformed one is reported
   * and the built-in entries are used unchanged, because a broken catalog must never
   * stop the application from starting.
   */
  private loadCatalog(document?: string, path?: string): string[] {
    let text = document;
    if (text === undefined && path && existsSync(path)) {
      try {
        text = readFileSync(path, 'utf8');
      } catch (e) {
        return [t('catalog.err.readFailed', { message: e instanceof Error ? e.message : String(e) })];
      }
    }
    if (text === undefined) return [];
    try {
      return this.agentInstaller.mergeUserCatalog(JSON.parse(text));
    } catch (e) {
      return [t('catalog.err.invalidJson', { message: e instanceof Error ? e.message : String(e) })];
    }
  }

  /** Restores persisted state into the live services; see HostPersistence. */
  restore(): number {
    return this.persistence.restore();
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

  async dispatch<K extends IpcChannel>(channel: K, payload: unknown): Promise<unknown> {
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
  async handle<K extends IpcChannel>(channel: K, payload: unknown): Promise<unknown> {
    const handler = channelHandlers().get(channel);
    if (!handler) throw new HostError(`Unhandled channel: ${String(channel)}`);
    // Envelope validation runs before the handler can cast a malformed payload.
    validateChannelPayload(channel, payload);
    return handler(this, payload);
  }
}
