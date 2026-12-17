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
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IpcChannel, ToolchainStatus } from '../contracts/ipc.ts';
import { IPC_CHANNELS } from '../contracts/ipc.ts';
import { PersistenceError } from './persistence-error.ts';
import { AgentRoster } from '../core/roster/agent-roster.ts';
import { GroupEngine, MAX_SEEN_EVENT_IDS_PER_GROUP, type RoundEndedSummary } from '../core/conversation/group-engine.ts';
import { SkillRegistry } from '../core/capabilities/skill-registry.ts';
import { MemoryService } from '../core/recall/memory-service.ts';
import { BudgetLedger } from '../core/ledger/budget-ledger.ts';
import { RemoteAccess } from '../core/remote/remote-access.ts';
import { MAX_AUDIT_RECORDS } from '../core/remote/audit-log.ts';
import { AuditArchive } from '../core/remote/audit-archive.ts';
import type { PairingChallenge } from '../core/remote/pairing.ts';
import { MOCK_PRICE, MockAgentAdapter, type AgentAdapter } from '../core/adapters/agent-adapter.ts';
import { RoutingAgentAdapter } from '../core/adapters/routing-adapter.ts';
import { CollectingEventSink } from '../core/events.ts';
import { LocalDatabase } from '../core/storage/database.ts';
import { IncrementalWriter } from './persistence.ts';
import { channelHandlers } from './handlers/index.ts';
import { AgentInstaller, type CommandRunner } from '../core/agents/agent-installer.ts';
import { RuntimeManager } from '../core/agents/runtime-manager.ts';
import { WorktreeManager, worktreeRootFor } from '../core/agents/worktree-manager.ts';
import { SessionRefStore } from '../core/conversation/session-refs.ts';
import { TaskBoard } from '../core/tasks/task-board.ts';
import { MAX_PAYLOAD, TriggerStore } from '../core/triggers/trigger-store.ts';
import { PluginRegistry } from '../core/plugins/plugin-registry.ts';
import { McpRegistry } from '../core/mcp/registry.ts';
import type {
  AgentSessionRef, AgentStatusLine, McpServerRecord, PluginBinding, PluginRecord, RateWindow, TaskDispatch, Trigger, WorkTask,
} from '../contracts/domain.ts';
import { nodeInstallCandidates, resolveCommand } from '../core/agents/binary-locator.ts';
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { newId, now } from '../core/util.ts';
import { buildBackup, backupFilename, isEmptyBackup, uniqueBackupName } from './backup.ts';
import { ChatClient, type RateLimitEvent } from '../core/models/chat-client.ts';
import { RateWindowStore, rateWindowKey } from '../core/models/rate-windows.ts';
import {
  MemoryCredentialStore, credentialsFileStore, plaintextCodec, type CredentialsFile, type SecretsCodec,
} from '../core/models/credentials.ts';
import { ModelRegistry } from '../core/models/registry.ts';
import { ModelAgentAdapter } from '../core/models/model-adapter.ts';
import { priceForModel } from '../core/models/pricing.ts';
import type { CredentialStore, ProviderConfig } from '../core/models/types.ts';

export interface HostConfig {
  dbPath?: string;
  adapter?: AgentAdapter;
  clock?: () => number;
  appName?: string;
  appVersion?: string;
  pairingCodeFactory?: () => string;
  credentials?: CredentialStore;
  fetchImpl?: typeof fetch;
  /** injected in tests so no real process is spawned */
  agentInstaller?: AgentInstaller;
  /** extra catalog entries, as JSON text; malformed input is reported, not fatal */
  catalogDocument?: string;
  /** path to a catalog file to read at startup */
  catalogPath?: string;
  /** optional diagnostic sink; the desktop shell wires this to the startup log */
  log?: (step: string, detail?: string) => void;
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
  /** injectable process runner for git, so tests never spawn one */
  worktreeRunner?: CommandRunner;
  /**
   * Presentation hook for a finished round. The desktop shell plugs the native
   * notification in here; headless runs simply leave it out. It is advisory and
   * must never affect the round itself.
   */
  notify?: (summary: RoundEndedSummary) => void;
}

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

export class HostError extends Error {}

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

// Channels that mutate state. These persist immediately after they succeed, so a
// crash or force-kill never loses committed work. Read-only channels do not write.
const MUTATING_CHANNELS = new Set<string>([
  IPC_CHANNELS.agentCreate,
  IPC_CHANNELS.agentTransition,
  IPC_CHANNELS.groupCreate,
  IPC_CHANNELS.groupSubmit,
  IPC_CHANNELS.groupRunRound,
  IPC_CHANNELS.groupUpdateBudget,
  IPC_CHANNELS.skillInstall,
  IPC_CHANNELS.memoryWrite,
  IPC_CHANNELS.memoryForget,
  IPC_CHANNELS.memoryEdit,
  IPC_CHANNELS.memoryClear,
  IPC_CHANNELS.remotePair,
  IPC_CHANNELS.remoteRevoke,
  IPC_CHANNELS.providerAdd,
  IPC_CHANNELS.providerRemove,
  IPC_CHANNELS.modelAdd,
  IPC_CHANNELS.modelRemove,
  IPC_CHANNELS.agentBindModel,
  IPC_CHANNELS.agentBindFallback,
  IPC_CHANNELS.worktreeCreate,
  IPC_CHANNELS.worktreeRemove,
  IPC_CHANNELS.taskCreate,
  IPC_CHANNELS.taskUpdate,
  IPC_CHANNELS.taskRemove,
  IPC_CHANNELS.taskDispatch,
  // A run mutates the board and the transcript, so it persists like any other write.
  IPC_CHANNELS.taskRun,
  IPC_CHANNELS.taskComplete,
  IPC_CHANNELS.taskBlock,
  IPC_CHANNELS.taskUnblock,
  // A trigger decides what runs on its own, so every edit to one is committed at once.
  IPC_CHANNELS.triggerCreate,
  IPC_CHANNELS.triggerUpdate,
  IPC_CHANNELS.triggerRemove,
  IPC_CHANNELS.triggerRun,
  // Installing, enabling, removing or binding a plugin all change who answers a turn.
  IPC_CHANNELS.pluginInstall,
  IPC_CHANNELS.pluginEnable,
  IPC_CHANNELS.pluginRemove,
  IPC_CHANNELS.pluginBind,
  // Which external tool servers are available changes what the app can run.
  IPC_CHANNELS.mcpInstall,
  IPC_CHANNELS.mcpEnable,
  IPC_CHANNELS.mcpRemove,
]);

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
   * The scheduler's timer, when one is running.
   *
   * Owned here rather than in the entry point so `close()` can always stop it: a tick
   * firing after the database closed writes into nothing and fails where nobody looks.
   */
  private triggerTimer: ReturnType<typeof setInterval> | null = null;
  /** true while a tick is walking the due list, so a slow round cannot overlap it */
  private ticking = false;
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
  bindings = new Map<Identifier, AgentModelBinding>();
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
    this.appVersion = config.appVersion ?? '0.5.0';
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
      outputTokensFor: (agentId) => this.modelAdapter.outputTokensFor(agentId),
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
      skillsFor: (agentId) => this.skills.forAgent(agentId).map((s) => `${s.frontmatter.name}: ${s.body}`),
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
    const dispatch = this.tasks.dispatch(taskId, owner);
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
   * A round already in flight is reported as `busy` rather than thrown: a schedule
   * colliding with a person typing is the normal case, not an error, and the trigger
   * keeps its slot so it fires as soon as the group is free. Everything else that goes
   * wrong is recorded on the trigger — after enough consecutive failures the store
   * pauses it, which is the only way a schedule that can never work stops asking.
   *
   * Never throws for a failed round: the caller gets the reason, and the state change
   * is already committed. It throws only when the id names nothing.
   */
  async fireTrigger(triggerId: Identifier, payload: string | null = null): Promise<{
    trigger: Trigger;
    /** `completed`, the engine's own stop reason, `busy`, or `failed` */
    reason: string;
    detail: string | null;
    messages: Message[];
  }> {
    const trigger = this.triggers.require(triggerId);
    const at = this.clock();
    const text = (payload ?? '').trim();
    const body = text
      // A caller's own text is data, not an instruction, so it is marked as such: a
      // webhook that forwards someone else's message must not be able to rewrite the
      // trigger's standing instruction by prefixing it.
      ? `${trigger.prompt}\n\n[external payload]\n${text.slice(0, MAX_PAYLOAD)}`
      : trigger.prompt;
    if (!this.engine.groups.has(trigger.groupId)) {
      const after = this.triggers.recordRun(triggerId, {
        at,
        error: 'the conversation this trigger posts to no longer exists',
      });
      this.persistTriggerState();
      return { trigger: after, reason: 'failed', detail: after.lastError, messages: [] };
    }
    try {
      const result = await this.engine.runRound(
        trigger.groupId,
        // The attempt number is part of the key: two firings inside the same
        // millisecond would otherwise share an idempotency key and the second would be
        // answered from the first one's stored message without asking anyone.
        { eventId: `trigger::${trigger.id}::${trigger.runs + 1}::${at}`, author: { kind: 'human' }, body },
        {},
      );
      const answered = result.messages.some((m) => m.author.kind === 'agent');
      const failure = result.stopReason !== 'completed'
        ? result.stopDetail ?? `the round ended: ${result.stopReason}`
        : answered ? null : 'no agent answered';
      const after = this.triggers.recordRun(triggerId, { at, error: failure });
      this.persistTriggerState();
      return {
        trigger: after,
        reason: failure === null ? 'completed' : result.stopReason,
        detail: result.stopDetail ?? null,
        messages: result.messages,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/a round is already running for this group/.test(message)) {
        // No state change at all: the slot stays due, and the next tick retries it.
        return { trigger: this.triggers.require(triggerId), reason: 'busy', detail: null, messages: [] };
      }
      const after = this.triggers.recordRun(triggerId, { at, error: message });
      this.persistTriggerState();
      return { trigger: after, reason: 'failed', detail: message, messages: [] };
    }
  }

  /**
   * Fires every trigger whose slot has come due.
   *
   * Sequential on purpose: two triggers on the same group would otherwise race for the
   * round lock, and the second would be reported as `busy` for no reason a person could
   * see. A trigger that is busy is left due and retried on the next tick.
   */
  async tickTriggers(at: number = this.clock()): Promise<{ triggerId: Identifier; reason: string }[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const out: { triggerId: Identifier; reason: string }[] = [];
    try {
      for (const trigger of this.triggers.due(at)) {
        const result = await this.fireTrigger(trigger.id);
        out.push({ triggerId: trigger.id, reason: result.reason });
      }
    } finally {
      this.ticking = false;
    }
    return out;
  }

  /**
   * Starts the schedule. Call after `restore()`, from whichever entry point is running
   * the host.
   *
   * The timer is unref'd so a headless run that forgot to close the host still exits:
   * a background tick is a convenience, never a reason to keep the process alive.
   */
  startTriggers(everyMs = 15_000): void {
    if (this.triggerTimer) return;
    const timer = setInterval(() => {
      this.tickTriggers().catch((e: unknown) => {
        this.recordError(`trigger tick failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }, Math.max(1_000, everyMs));
    timer.unref?.();
    this.triggerTimer = timer;
  }

  stopTriggers(): void {
    if (!this.triggerTimer) return;
    clearInterval(this.triggerTimer);
    this.triggerTimer = null;
  }

  /**
   * Commits a trigger's new state.
   *
   * A firing does not go through `dispatch()`, so nothing else would save it: without
   * this, a trigger that just paused itself would come back unpaused after a restart
   * and fail three more times.
   */
  private persistTriggerState(): void {
    try {
      this.save();
    } catch (e) {
      this.recordError(`persist after trigger failed: ${e instanceof Error ? e.message : String(e)}`);
    }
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
    const binding = this.bindings.get(agentId);
    if (!binding) return { ...MOCK_PRICE };
    const info = this.registry.findModel(binding.providerId, binding.model);
    try {
      const provider = this.registry.getProvider(binding.providerId);
      return priceForModel(binding.model, provider, info);
    } catch {
      // A binding can briefly outlive a removed provider; keep the engine's
      // fail-closed behaviour rather than treating a missing provider as free.
      return null;
    }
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

  /**
   * Persists the current state incrementally: only rows whose content changed are
   * written, and rows that disappeared are removed. Cheap enough to run after every
   * mutation, which is what makes a force-kill lose nothing.
   */
  save(): number {
    // Expired records are already hidden from recall; sweeping them here means any
    // save also removes them from memory and from SQLite, so they cannot pile up.
    // This runs before the writer computes its diff, so the deletion is persisted in
    // the same cycle as whatever mutation triggered this save.
    this.memory.pruneExpired();
    // IncrementalWriter owns the transaction and swaps in the new snapshot only after
    // COMMIT. A rolled-back put/delete therefore remains pending for the next attempt
    // instead of being marked as already durable.
    return this.writer.save(() => this.writeAll(this.writer)).written;
  }

  private writeAll(w: IncrementalWriter): void {

    w.write('agents', this.roster.export().map((a) => ({ id: a.id, data: a })), () => ({ kind: 'agent' }));

    w.write(
      'groups',
      [...this.engine.groups.values()].map((g) => ({ id: g.id, data: g })),
      () => ({ kind: 'group' }),
    );

    // Messages are the only large table; unchanged rows are skipped by the writer.
    const messages: { id: string; data: unknown }[] = [];
    for (const [groupId, list] of this.engine.timelines) {
      for (const m of list) {
        messages.push({ id: m.id, data: m });
        void groupId;
      }
    }
    w.write('messages', messages, (data) => ({ kind: (data as { groupId: string }).groupId }));

    w.write('skills', this.skills.list().map((s) => ({ id: s.id, data: s })), () => ({ kind: 'skill' }));
    w.write(
      'memory_records',
      this.memory.list().map((r) => ({ id: r.id, data: r })),
      (data) => ({ kind: (data as { scope: string }).scope }),
    );
    w.write(
      'injection_logs',
      this.memory.injections.map((i) => ({ id: i.id, data: i })),
      () => ({ kind: 'injection' }),
    );
    w.write(
      'audit_records',
      this.remote.auditRecords().map((r) => ({ id: r.id, data: r })),
      () => ({ kind: 'audit' }),
    );
    w.write(
      'paired_devices',
      this.remote.trustedDevices().map((d) => ({ id: d.id, data: d })),
      () => ({ kind: 'device' }),
    );
    w.write(
      'usage_entries',
      [...this.ledger.usage].map(([key, usage]) => ({ id: key, data: { key, usage } })),
      () => ({ kind: 'usage' }),
    );
    w.write(
      'ledger_hard_stops',
      [...this.ledger.hardStopped].map((key) => ({ id: key, data: { key } })),
      () => ({ kind: 'budget-hard-stop' }),
    );
    w.write(
      'providers',
      this.registry.listProviders().map((p) => ({ id: p.id, data: p })),
      () => ({ kind: 'provider' }),
    );
    w.write(
      'models',
      this.registry.listModels().map((m) => ({ id: `${m.providerId}::${m.model}`, data: m })),
      () => ({ kind: 'model' }),
    );
    w.write(
      'model_bindings',
      [...this.bindings].map(([agentId, b]) => ({ id: agentId, data: b })),
      () => ({ kind: 'binding' }),
    );
    w.write(
      'worktrees',
      this.worktrees.export().map((record) => ({ id: record.id, data: record })),
      () => ({ kind: 'worktree' }),
    );
    // The row id is the (group, agent) pair, so one agent can resume a different
    // session in each conversation it takes part in.
    w.write(
      'agent_sessions',
      this.sessionRefs.export().map((record) => ({ id: `${record.groupId}::${record.agentId}`, data: record })),
      () => ({ kind: 'agent-session' }),
    );
    w.write(
      'agent_status',
      [...this.statusLines.values()].map((line) => ({ id: line.agentId, data: line })),
      () => ({ kind: 'agent-status' }),
    );
    w.write(
      'tasks',
      this.tasks.list().map((task) => ({ id: task.id, data: task })),
      (data) => ({ kind: (data as WorkTask).groupId }),
    );
    w.write(
      'task_dispatches',
      [...this.tasks.dispatches.values()].map((dispatch) => ({ id: dispatch.id, data: dispatch })),
      (data) => ({ kind: (data as TaskDispatch).taskId }),
    );
    // The row holds a digest, never the webhook secret: an export or a backup of this
    // table cannot be replayed against the endpoint.
    w.write(
      'triggers',
      this.triggers.list().map((trigger) => ({ id: trigger.id, data: trigger })),
      (data) => ({ kind: (data as Trigger).groupId }),
    );
    w.write(
      'plugins',
      this.plugins.exportRecords().map((record) => ({ id: record.pluginId, data: record })),
      () => ({ kind: 'plugin' }),
    );
    // The row id is the agent id: one agent is answered by at most one plugin.
    w.write(
      'plugin_bindings',
      this.plugins.exportBindings().map((binding) => ({ id: binding.agentId, data: binding })),
      () => ({ kind: 'plugin-binding' }),
    );
    w.write(
      'mcp_servers',
      this.mcp.exportRecords().map((record) => ({ id: record.serverId, data: record })),
      () => ({ kind: 'mcp-server' }),
    );
    // Pruned in the save cycle rather than on read: the deletion has to be committed too,
    // or the table grows with windows about the past that nothing will ever consult.
    this.rateWindows.prune(this.clock());
    w.write(
      'provider_rate_limits',
      this.rateWindows.export().map((window) => ({
        id: rateWindowKey(window.providerId, window.model),
        data: window,
      })),
      (data) => ({ kind: (data as RateWindow).providerId }),
    );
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
      : this.readRememberedToolchainDirs();

    // Auto-detect first, so a portable Node on a drive root works with no setup.
    const detected = nodeInstallCandidates(process.platform, process.env)
      .filter((dir) => !remembered.includes(dir) && this.hasNode(dir));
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
      () => this.readCredentialsFile(file),
      (data) => this.writeCredentialsFile(file, data),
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

  /** A missing or unreadable file is an empty store, never a startup failure. */
  private readCredentialsFile(file: string): CredentialsFile {
    try {
      if (!existsSync(file)) return { version: 1, entries: {} };
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CredentialsFile>;
      const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
      const clean: Record<string, string> = {};
      for (const [ref, value] of Object.entries(entries)) {
        if (typeof value === 'string') clean[ref] = value;
      }
      return { version: 1, entries: clean };
    } catch (e) {
      this.log('credentials read failed', e instanceof Error ? e.message : String(e));
      return { version: 1, entries: {} };
    }
  }

  /**
   * Writes the credential file, readable only by the current user.
   *
   * `mode` does most of this on POSIX and is ignored on Windows, where the data
   * directory already belongs to the user profile; the explicit chmod keeps a
   * restrictive mode on a file that already existed with a looser one.
   */
  private writeCredentialsFile(file: string, data: CredentialsFile): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    // Write-then-rename: a crash mid-write cannot leave a half-parsed key file that
    // would report every credential as absent on the next launch.
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch { /* Windows ignores POSIX modes */ }
  }

  /** Remembers the toolchain directories beside the database. */
  private readRememberedToolchainDirs(): string[] {
    try {
      const file = join(dirname(this.dbPath), 'toolchain-dirs.json');
      if (!existsSync(file)) return [];
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.map((dir) => String(dir).trim()).filter((dir) => dir.length > 0))];
    } catch {
      // A broken settings file must not stop the app; PATH still works.
      return [];
    }
  }

  /** true when a node executable is reachable from this directory. */
  private hasNode(dir: string): boolean {
    try {
      return existsSync(join(dir, process.platform === 'win32' ? 'node.exe' : 'node'));
    } catch {
      return false;
    }
  }

  /** Resolves a package manager command to its absolute path, for the status card. */
  private managerPath(managerId: string): string | null {
    // searchDirs(), not toolchainDirs: a manager that lives inside the private
    // runtime is found through its bin directory, and the card must name the path
    // the installer will actually execute.
    const report = resolveCommand(
      managerId, this.agentInstaller.env['PATH'] ?? '', this.agentInstaller.platform,
      this.agentInstaller.env, this.agentInstaller.searchDirs(),
    );
    return report.path;
  }

  /**
   * Builds the toolchain card's payload: where the executables are, and which
   * versions answer.
   *
   * Both toolchain channels return this, so the shape lives in one place. When the
   * two cases each listed their own fields, the renderer could read a field one of
   * them no longer produced.
   */
  async toolchainReport(): Promise<ToolchainStatus> {
    // `node` is resolved for its path and probed for its version, so the card can
    // show both where it lives and whether it answers.
    const nodeProbe = await this.agentInstaller.runner.run('node', ['--version'], 10_000);
    const nodeReport = resolveCommand(
      'node', this.agentInstaller.env['PATH'] ?? '', this.agentInstaller.platform,
      this.agentInstaller.env, this.agentInstaller.searchDirs(),
    );
    const detection = await this.agentInstaller.manager();
    const found = detection.found[0];
    // The message names everything searched, including the private runtime's bin
    // directory; otherwise "not found" would be shown beside a path it missed.
    const searched = this.agentInstaller.searchDirs();
    const reason = nodeProbe.notFound && !found
      ? `node 与 npm 均未找到。已搜索目录：${searched.join('；') || '（无，仅 PATH）'}。`
      : null;
    return {
      dirs: this.toolchainDirs,
      node: nodeReport.path,
      nodeVersion: nodeProbe.notFound ? null : (nodeProbe.stdout.trim() || nodeProbe.stderr.trim() || null),
      // The manager that answered, named as itself: a machine with pnpm but no
      // npm must not have its pnpm labelled as npm in the card.
      managerId: detection.manager?.id ?? null,
      managerLabel: detection.manager?.label ?? null,
      npm: found ? this.managerPath(found.id) : null,
      npmVersion: found ? (found.version ?? null) : null,
      reason,
    };
  }

  /** Writes the toolchain directories so the next launch remembers them. */
  persistToolchainDirs(dirs: string[]): void {
    try {
      const file = join(dirname(this.dbPath), 'toolchain-dirs.json');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(dirs, null, 2), 'utf8');
    } catch (e) {
      this.log('toolchain persist failed', e instanceof Error ? e.message : String(e));
    }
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
  exportBackup(): {
    ok: boolean; reason: string | null; document: string | null;
    filename: string; path: string | null;
    counts: Record<string, number>; redactions: string[];
  } {
    const at = this.clock();
    const snapshot = this.snapshot();
    const archive = buildBackup({
      appName: this.appName,
      appVersion: this.appVersion,
      at,
      ...snapshot,
      providers: this.registry.listProviders(),
      models: this.registry.listModels(),
      bindings: Object.fromEntries(this.bindings),
    });
    const filename = backupFilename(at);

    if (isEmptyBackup(archive)) {
      return {
        ok: false,
        reason: 'empty',
        document: null,
        filename,
        path: null,
        counts: archive.counts,
        redactions: archive.redactions,
      };
    }

    const document = JSON.stringify(archive, null, 2);
    // `:memory:` is a test or a throwaway run: there is nowhere to put a file, so the
    // caller gets the text and decides. That is not a failure.
    if (this.dbPath === ':memory:') {
      return { ok: true, reason: null, document, filename, path: null, counts: archive.counts, redactions: archive.redactions };
    }

    try {
      const dir = join(dirname(this.dbPath), 'backups');
      mkdirSync(dir, { recursive: true });
      // Two exports inside the same second must both survive: `-2`, `-3` rather than
      // replacing a file the person already believes is their backup.
      const name = uniqueBackupName(filename, (candidate) => existsSync(join(dir, candidate)));
      const path = join(dir, name);
      // Written to a temporary name first and renamed, so an interrupted export can
      // never leave a truncated file that looks like a complete backup.
      const temp = `${path}.part`;
      writeFileSync(temp, document, 'utf8');
      renameSync(temp, path);
      this.log('backup written', path);
      // Report the name actually written, not the first choice, so a download offered
      // after this call does not carry a name that belongs to an earlier file.
      return { ok: true, reason: null, document, filename: name, path, counts: archive.counts, redactions: archive.redactions };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.log('backup failed', message);
      // The archive itself is still valid; hand it back so the caller can offer a
      // download instead of losing the work because one directory was read-only.
      return { ok: true, reason: `write-failed: ${message}`, document, filename, path: null, counts: archive.counts, redactions: archive.redactions };
    }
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
        return [`读不到目录文件：${e instanceof Error ? e.message : String(e)}`];
      }
    }
    if (text === undefined) return [];
    try {
      return this.agentInstaller.mergeUserCatalog(JSON.parse(text));
    } catch (e) {
      return [`目录文件不是合法的 JSON：${e instanceof Error ? e.message : String(e)}`];
    }
  }

  restore(): number {
    let n = 0;
    // The in-memory snapshot no longer matches the file; force a full rewrite.
    this.writer.reset();
    const agents = this.db.list<Agent>('agents');
    this.roster.import(agents, true); n += agents.length;
    for (const g of this.db.list<Group>('groups')) {
      this.engine.groups.set(g.id, g);
      this.engine.ledger.setLimit(g.id, {
        maxTokens: g.budget.maxTokens, maxCost: g.budget.maxCost, maxTurns: g.budget.maxTurns,
      });
      n += 1;
    }
    const msgs = this.db.list<Message>('messages');
    for (const m of msgs) {
      const list = this.engine.timelines.get(m.groupId) ?? [];
      list.push(m);
      this.engine.timelines.set(m.groupId, list);
      n += 1;
    }
    for (const [groupId, list] of this.engine.timelines) {
      list.sort((a, b) => a.createdAt - b.createdAt);
      // Mirror the live engine's bounded replay memory: only the most recent events
      // per group stay in seenEventIds, so a long transcript cannot make startup
      // allocate an ever-growing map. The timeline itself is untouched.
      for (const m of list.slice(-MAX_SEEN_EVENT_IDS_PER_GROUP)) {
        this.engine.seenEventIds.set(`${groupId}::${m.eventId}`, m);
      }
    }
    for (const s of this.db.list<Skill>('skills')) { this.skills.skills.set(s.id, s); n += 1; }
    const memoryRows = this.db.entries<MemoryRecord>('memory_records');
    const injectionRows = this.db.entries<ReturnType<MemoryService['export']>['injections'][number]>('injection_logs');
    const dropped = this.memory.restore({
      records: memoryRows.map((row) => row.data),
      injections: injectionRows.map((row) => row.data),
    });
    // Everything on disk is adopted as "live", so the first save deletes exactly the
    // rows retention and expiry dropped. Without this the trimmed entries stayed on
    // disk forever: the writer only removes ids it saw itself write, which never
    // includes rows from a previous process. Kept after restore rather than in
    // memory.restore(), because only the host knows what the store currently holds.
    this.writer.adopt('injection_logs', injectionRows.map((row) => row.id));
    this.writer.adopt('memory_records', memoryRows.map((row) => row.id));
    if (dropped > 0) this.log('injection log pruned', `${dropped} entries past retention`);
    const expired = this.memory.pruneExpired();
    if (expired > 0) this.log('expired memories pruned', `${expired} records past expiry`);
    n += this.memory.list().length;
    // Only the newest records survive AuditLog.restore(), so decode just that tail
    // instead of parsing an oversized legacy table in full. Every on-disk id is still
    // adopted (ids-only query) so the next save deletes exactly what was trimmed.
    const auditRows = this.db.tailEntries<AuditRecord>('audit_records', MAX_AUDIT_RECORDS);
    this.remote.audit.restore(auditRows.map((row) => row.data));
    this.writer.adopt('audit_records', this.db.ids('audit_records'));
    const deviceRows = this.db.entries<ReturnType<RemoteAccess['trustedDevices']>[number]>('paired_devices');
    const discardedDevices = this.remote.devices.restore(deviceRows.map((row) => row.data));
    // Keep the on-disk ids, including invalid, duplicate and legacy revoked rows. The
    // first save will delete exactly those the validated registry no longer exposes.
    this.writer.adopt('paired_devices', deviceRows.map((row) => row.id));
    if (discardedDevices > 0) this.log('paired devices pruned', `${discardedDevices} invalid or duplicate rows`);
    for (const entry of this.db.list<{ key: string; usage: UsageEntry }>('usage_entries')) {
      this.ledger.usage.set(entry.key, entry.usage); n += 1;
    }
    const hardStops = this.db.list<{ key: string }>('ledger_hard_stops');
    for (const entry of hardStops) this.ledger.hardStopped.add(entry.key);
    this.writer.adopt('ledger_hard_stops', hardStops.map((entry) => entry.key));
    n += hardStops.length;
    this.registry.restore({
      providers: this.db.list<ProviderConfig>('providers'),
      models: this.db.list<ReturnType<ModelRegistry['listModels']>[number]>('models'),
    });
    this.bindings.clear();
    for (const entry of this.db.entries<AgentModelBinding>('model_bindings')) {
      // The row id is the agent id; the binding itself holds the model target.
      if (!this.registry.findModel(entry.data.providerId, entry.data.model)) continue;
      const fallback = entry.data.fallback;
      const usable = fallback
        && this.registry.findModel(fallback.providerId, fallback.model) !== null
        && !(fallback.providerId === entry.data.providerId && fallback.model === entry.data.model)
        ? fallback
        : null;
      // A fallback whose model was removed while this file was closed is dropped
      // rather than kept as a promise that every turn would fail to keep.
      this.bindings.set(entry.id, {
        providerId: entry.data.providerId,
        model: entry.data.model,
        ...(usable ? { fallback: usable } : {}),
      });
    }
    // Plugins are revalidated on the way in: a stored manifest that today's rules would
    // refuse must not start a process just because an older build wrote the row.
    // Bindings to a dropped plugin, or to an agent that no longer exists, go with it.
    const pluginRows = this.db.entries<PluginRecord>('plugins');
    const pluginBindingRows = this.db.entries<PluginBinding>('plugin_bindings');
    const restoredPlugins = this.plugins.restore(
      pluginRows.map((row) => row.data),
      pluginBindingRows.map((row) => row.data),
      { agentExists: (agentId) => this.roster.get(agentId) !== undefined },
    );
    // Adopt every on-disk id, including the rows validation dropped, so the next save
    // deletes exactly what is no longer live instead of resurrecting it.
    this.writer.adopt('plugins', pluginRows.map((row) => row.id));
    this.writer.adopt('plugin_bindings', pluginBindingRows.map((row) => row.id));
    if (restoredPlugins.records < pluginRows.length || restoredPlugins.bindings < pluginBindingRows.length) {
      this.log(
        'plugins pruned',
        `${pluginRows.length - restoredPlugins.records} invalid plugins, ${pluginBindingRows.length - restoredPlugins.bindings} orphan bindings`,
      );
    }
    n += restoredPlugins.records;
    // MCP servers are revalidated on the way in for the same reason plugins are: a
    // stored row must not be able to launch a command that an install would refuse.
    const mcpRows = this.db.entries<McpServerRecord>('mcp_servers');
    const restoredMcp = this.mcp.restore(mcpRows.map((row) => row.data));
    this.writer.adopt('mcp_servers', mcpRows.map((row) => row.id));
    if (restoredMcp < mcpRows.length) {
      this.log('mcp servers pruned', `${mcpRows.length - restoredMcp} invalid rows`);
    }
    n += restoredMcp;
    // Worktree rows are adopted even when stale on disk: the record is still the
    // only way the person can see and remove it from the interface.
    const worktreeRows = this.db.entries<ReturnType<WorktreeManager['export']>[number]>('worktrees');
    const restoredWorktrees = this.worktrees.restore(worktreeRows.map((row) => row.data));
    this.writer.adopt('worktrees', worktreeRows.map((row) => row.id));
    if (restoredWorktrees < worktreeRows.length) {
      this.log('worktrees pruned', `${worktreeRows.length - restoredWorktrees} invalid rows`);
    }
    n += restoredWorktrees;
    const sessionRows = this.db.entries<AgentSessionRef>('agent_sessions');
    this.sessionRefs.restore(sessionRows.map((row) => row.data));
    // Adopt the on-disk ids so a handle dropped by validation is deleted on the next
    // save instead of surviving as a promise the next turn would try to resume.
    this.writer.adopt('agent_sessions', sessionRows.map((row) => row.id));
    n += this.sessionRefs.list().length;
    const statusRows = this.db.entries<AgentStatusLine>('agent_status');
    this.statusLines.clear();
    for (const row of statusRows) this.statusLines.set(row.id, row.data);
    this.writer.adopt('agent_status', statusRows.map((row) => row.id));
    n += statusRows.length;
    const taskRows = this.db.entries<WorkTask>('tasks');
    const dispatchRows = this.db.entries<TaskDispatch>('task_dispatches');
    const restoredTasks = this.tasks.restore({
      tasks: taskRows.map((row) => row.data),
      dispatches: dispatchRows.map((row) => row.data),
    });
    // Adopt every on-disk id, including rows validation dropped, so the next save
    // removes exactly what is no longer live.
    this.writer.adopt('tasks', taskRows.map((row) => row.id));
    this.writer.adopt('task_dispatches', dispatchRows.map((row) => row.id));
    n += restoredTasks;
    // Triggers are revalidated under today's rules, and a schedule whose slot passed
    // while the app was closed moves to its next future window instead of firing for
    // a window nobody waited for.
    const triggerRows = this.db.entries<Trigger>('triggers');
    const restoredTriggers = this.triggers.restore(triggerRows.map((row) => row.data));
    this.writer.adopt('triggers', triggerRows.map((row) => row.id));
    if (restoredTriggers < triggerRows.length) {
      this.log('triggers pruned', `${triggerRows.length - restoredTriggers} invalid rows`);
    }
    n += restoredTriggers;
    // Rate windows are revalidated under today's rules: an unreadable end, an unknown
    // source, or one that has already passed is dropped rather than trusted. A window
    // years in the future would otherwise disable a target that works.
    const rateWindowRows = this.db.entries<RateWindow>('provider_rate_limits');
    const restoredWindows = this.rateWindows.restore(rateWindowRows.map((row) => row.data));
    this.writer.adopt('provider_rate_limits', rateWindowRows.map((row) => row.id));
    if (restoredWindows < rateWindowRows.length) {
      this.log('rate windows pruned', `${rateWindowRows.length - restoredWindows} expired or invalid rows`);
    }
    n += restoredWindows;
    return n;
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
    if (MUTATING_CHANNELS.has(channel)) {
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
    return handler(this, payload);
  }
}
