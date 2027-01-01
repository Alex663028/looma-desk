// Domain vocabulary owned by this project. No upstream identifiers.

export type Identifier = string;
export type Timestamp = number;
export type Milliseconds = number;

/**
 * Version reported by the headless host and the MCP client. The packaged desktop shell
 * reads it from package.json through Electron instead; a test keeps the two in step so
 * a release cannot ship two different answers to "which version is this?".
 */
export const APP_VERSION = '0.8.10';

export type AgentState =
  | 'idle'
  | 'running'
  | 'awaiting-input'
  | 'blocked'
  | 'paused'
  | 'archived';

export interface ModelBinding {
  provider: string;
  model: string;
  parameters: Record<string, unknown>;
}

export interface ToolSet {
  allowed: string[];
  denied: string[];
}

export interface Agent {
  id: Identifier;
  displayName: string;
  avatarRef: string | null;
  persona: string;
  model: ModelBinding;
  tools: ToolSet;
  skills: Identifier[];
  memoryScope: Identifier;
  budgetLimit: number | null;
  state: AgentState;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface NewAgentInput {
  displayName: string;
  persona: string;
  model: ModelBinding;
  tools?: ToolSet;
  skills?: Identifier[];
  memoryScope?: Identifier;
  budgetLimit?: number | null;
  avatarRef?: string | null;
}

export type TurnPolicyKind = 'round-robin' | 'mention' | 'host' | 'relay';

export interface TurnPolicy {
  kind: TurnPolicyKind;
  hostAgentId: Identifier | null;
  maxTurnsPerRound: number;
  maxRelayDepth: number;
}

export interface GroupMember {
  agentId: Identifier;
  joinedAt: Timestamp;
  role: 'member' | 'host';
}

export interface GroupBudget {
  maxTokens: number | null;
  maxCost: number | null;
  maxTurns: number | null;
  timeoutMs: Milliseconds | null;
}

export type ContextWindow = 'all' | 'recent' | 'mentions-only';

export interface Group {
  id: Identifier;
  title: string;
  members: GroupMember[];
  turnPolicy: TurnPolicy;
  budget: GroupBudget;
  contextWindow: ContextWindow;
  recentLimit: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type MessageAuthor =
  | { kind: 'human' }
  | { kind: 'agent'; agentId: Identifier }
  | { kind: 'system' };

export type MessageKind = 'text' | 'system-event' | 'tool-call' | 'tool-result';

export interface UsageEntry {
  tokensIn: number;
  tokensOut: number;
  cost: number;
  /** true when cost came from declared model pricing rather than the provider. */
  costEstimated?: boolean;
}

export interface Message {
  id: Identifier;
  eventId: Identifier;
  groupId: Identifier;
  author: MessageAuthor;
  body: string;
  kind: MessageKind;
  replyTo: Identifier | null;
  mentions: Identifier[];
  createdAt: Timestamp;
  usage: UsageEntry | null;
  inert: boolean;
}

export interface SubmitInput {
  eventId: Identifier;
  author: MessageAuthor;
  body: string;
  mentions?: Identifier[];
  replyTo?: Identifier | null;
  kind?: MessageKind;
  inert?: boolean;
  /**
   * Usage to attach at creation. Set here rather than assigned to the stored
   * message afterwards: persistence skips rows whose object identity is unchanged,
   * so an in-place edit after the first save would be missed.
   */
  usage?: UsageEntry | null;
}

export type StopReason =
  | 'no-speaker'
  | 'turn-limit'
  | 'hard-cap'
  | 'budget'
  | 'timeout'
  | 'cancelled'
  | 'completed'
  | 'adapter-blocked';

export interface RoundResult {
  groupId: Identifier;
  messages: Message[];
  turns: number;
  stopReason: StopReason;
  usage: UsageEntry;
  /**
   * Extra explanation for a stop, e.g. `auth`, `network` or `no-credential` when an
   * adapter failed. `adapter-blocked` alone told the person nothing about whether
   * to fix a key, a URL or the network.
   */
  stopDetail?: string | null;
  /**
   * How many committed turns were served by the configured fallback model.
   *
   * A non-zero count is not a failure: the round completed, on a different
   * endpoint than the primary. The interface says so instead of hiding it.
   */
  failovers?: number;
  /**
   * The model behind the most recent reply that came from a provider, after any
   * failover. Offline mock replies report no target, so this can name an earlier
   * reply in a group that mixes model-backed and mock agents.
   */
  servedBy?: ModelTarget | null;
  /** True when this result was served from the already committed event, with no new inference. */
  replayed?: boolean;
}

/** One model on one provider: the target a binding or a failover points at. */
export interface ModelTarget {
  providerId: Identifier;
  model: string;
}

/**
 * What an agent's provider registry entry says to call: the primary target plus
 * an optional second target to try when the first fails.
 *
 * Distinct from `ModelBinding` above, which is the agent's own declared model
 * descriptor and is not tied to the provider registry.
 */
export interface AgentModelBinding extends ModelTarget {
  fallback?: ModelTarget | null;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  version: string;
  triggers: string[];
  inputs: string[];
  scope: 'global' | 'agent' | 'group';
  license: string;
}

export interface SkillVersion {
  version: string;
  contentHash: string;
  installedAt: Timestamp;
}

export interface Skill {
  id: Identifier;
  frontmatter: SkillFrontmatter;
  body: string;
  source: string;
  enabled: boolean;
  installedAt: Timestamp;
  versions: SkillVersion[];
}

/** One scope's skill ids; ownerId is `*` for global and the agent/group id otherwise. */
export interface SkillBinding {
  scope: 'global' | 'agent' | 'group';
  ownerId: Identifier;
  skillIds: Identifier[];
}

export type MemoryScope = 'session' | 'long-term' | 'persona' | 'shared';

export interface MemoryRecord {
  id: Identifier;
  scope: MemoryScope;
  ownerId: Identifier | null;
  groupId: Identifier | null;
  text: string;
  keywords: string[];
  importance: number;
  createdAt: Timestamp;
  expiresAt: Timestamp | null;
}

export interface RetrievalPolicy {
  maxTokens: number;
  recencyHalfLifeMs: Milliseconds;
  minScore: number;
}

export interface InjectionLog {
  id: Identifier;
  at: Timestamp;
  /** The primary scope the injection was requested for. */
  scope: MemoryScope;
  /** Every scope that contributed at least one memory; omitted on older entries. */
  scopes?: MemoryScope[];
  recordIds: Identifier[];
  estimatedTokens: number;
  target: 'chat' | 'group';
  targetId: Identifier;
}

export interface BudgetLimit {
  maxTokens: number | null;
  maxCost: number | null;
  maxTurns: number | null;
}

export const REMOTE_CAPABILITIES = [
  'roster.read',
  'group.read',
  'group.send',
  'approval.resolve',
  'artifact.read',
  'screen.view',
  'input.control',
] as const;

export type RemoteCapability = (typeof REMOTE_CAPABILITIES)[number];

// Pairing, revocation and session establishment are security-relevant remote
// actions, not permissions a device can be granted.
export type AuditCapability = RemoteCapability | 'device.pair' | 'device.revoke' | 'session.handshake';

export interface AuditRecord {
  id: Identifier;
  at: Timestamp;
  deviceId: Identifier;
  capability: AuditCapability;
  target: string;
  outcome: 'allowed' | 'denied';
  detail: string;
}

export interface TrustedDevice {
  id: Identifier;
  label: string;
  publicKey: string;
  pairedAt: Timestamp;
  lastSeenAt: Timestamp;
  revoked: boolean;
  grants: RemoteCapability[];
}

/**
 * A git worktree reserved for one agent.
 *
 * This is an isolation primitive, not a sandbox: it keeps an agent's file changes
 * out of the repository the person is working in. Nothing in the current build
 * executes an agent CLI inside it yet; the record exists so the work can be
 * inspected, kept, or removed deliberately.
 */
export interface AgentWorktree {
  id: Identifier;
  agentId: Identifier;
  /** absolute path of the linked worktree */
  path: string;
  /** absolute path of the repository that owns it */
  repoPath: string;
  /** commit or branch the detached worktree starts from */
  baseRef: string;
  createdAt: Timestamp;
}

/**
 * One file with uncommitted changes inside a worktree.
 *
 * `staged` and `unstaged` are independent: a path can be both, and collapsing them
 * into one flag would hide the half of the change that is not yet in the index.
 */
export interface WorktreeFileChange {
  path: string;
  /** the change is recorded in the index (`git diff --cached`) */
  staged: boolean;
  /** the working tree differs from the index (`git diff`) */
  unstaged: boolean;
  /** never added to the index */
  untracked: boolean;
  /** lines added across both views; null when git reported a binary file */
  additions: number | null;
  deletions: number | null;
}

/** A read-only view of what an isolated worktree currently holds. */
export interface WorktreeStatusView {
  worktreeId: Identifier;
  path: string;
  /** true when nothing is staged, unstaged or untracked */
  clean: boolean;
  /** files reported, capped by the manager's own limit */
  files: WorktreeFileChange[];
  /** true when git reported more files than the cap allowed */
  truncated: boolean;
  /** the commit checked out at HEAD, when git could report it */
  head: string | null;
  /** when this view was read */
  observedAt: Timestamp;
}

/** A capped text diff. `truncated` says the text is not the whole change. */
export interface WorktreeDiffView {
  worktreeId: Identifier;
  path: string;
  /** the relative file the diff was scoped to, or null for the whole worktree */
  file: string | null;
  staged: boolean;
  diff: string;
  truncated: boolean;
  observedAt: Timestamp;
}

/**
 * A unit of work in a group, dispatched to one agent at a time.
 *
 * The conversation is who is talking; a task is who owes what. A task that is
 * merely described in chat has no owner, no state and no way to be finished, which
 * is what this record adds.
 */
export type TaskStatus = 'pending' | 'ready' | 'dispatched' | 'completed' | 'failed' | 'blocked';

export interface WorkTask {
  id: Identifier;
  groupId: Identifier;
  title: string;
  detail: string;
  /** the agent expected to do it; null when unassigned */
  ownerAgentId: Identifier | null;
  status: TaskStatus;
  /** tasks that must be completed before this one becomes ready */
  dependsOn: Identifier[];
  /** why the task is blocked, when it is; safe to show */
  blockedReason: string | null;
  /** one line the worker reported when it finished */
  resultNote: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  closedAt: Timestamp | null;
}

/**
 * One attempt at a task.
 *
 * A dispatch is the only thing allowed to complete its task: the worker that holds
 * it reports back with both ids, so a stale or duplicated report cannot finish work
 * someone else is still doing.
 */
export type DispatchStatus = 'running' | 'completed' | 'failed' | 'abandoned';

export interface TaskDispatch {
  id: Identifier;
  taskId: Identifier;
  agentId: Identifier;
  /** 1-based attempt number for this task */
  attempt: number;
  status: DispatchStatus;
  startedAt: Timestamp;
  endedAt: Timestamp | null;
  /** the worker's own one-line report */
  note: string | null;
}

/** What an agent is doing, as opposed to what it is configured to be. */
export type AgentWorkState = 'idle' | 'in-progress' | 'in-review' | 'completed';

export interface AgentStatusLine {
  agentId: Identifier;
  /** one short line, already trimmed for display */
  comment: string;
  state: AgentWorkState;
  /** the task this line came from, when it came from a dispatched task */
  taskId: Identifier | null;
  at: Timestamp;
}

/**
 * A stored provider session handle.
 *
 * Adapters that can continue a conversation on the provider side (a CLI that
 * supports `--resume`, for example) return one; the engine stores it per group and
 * agent so a later turn — or a later launch — continues instead of replaying the
 * whole transcript.
 */
export interface AgentSessionRef {
  groupId: Identifier;
  agentId: Identifier;
  /** Which adapter issued the handle; a handle must never be given to a different one. */
  adapterId?: string;
  /** adapter-owned opaque handle; never parsed here */
  ref: string;
  /** the reply this ref was learned from */
  messageId: Identifier;
  updatedAt: Timestamp;
}

export type TriggerKind = 'interval' | 'webhook';

/**
 * Something that starts a round without a person typing.
 *
 * `secretHash` is only meaningful for a webhook trigger, and it is a digest rather
 * than the value the caller presents: the plaintext exists once, in the reply to
 * `create()`, and is never written down. The caller's secret is hashed and compared
 * in constant time before anything runs.
 */
export interface Trigger {
  id: Identifier;
  groupId: Identifier;
  kind: TriggerKind;
  /** the instruction posted to the group when this fires */
  prompt: string;
  /** interval triggers: how often, in milliseconds */
  intervalMs: number | null;
  /** the next time an interval trigger is due; null while it is switched off */
  nextRunAt: Timestamp | null;
  /** webhook triggers: `sha256:<hex>` of the caller's secret, never the secret */
  secretHash: string | null;
  enabled: boolean;
  lastRunAt: Timestamp | null;
  /** consecutive failed runs; a trigger pauses itself once this reaches the limit */
  failures: number;
  /** why the last run did not deliver, or why the trigger paused itself */
  lastError: string | null;
  runs: number;
  createdAt: Timestamp;
}

// ---------------------------------------------------------------------------
// Provider rate windows
// ---------------------------------------------------------------------------

/**
 * Which header a window was read from.
 *
 * Closed on purpose: the interface shows something to a person, and "some header said
 * so" is worse than naming the one that did.
 *
 * - `retry-after-ms`      non-standard but widely sent by OpenAI-compatible proxies
 * - `retry-after`         seconds or an HTTP date (the standard one)
 * - `ratelimit-reset`     the IETF draft's delta-seconds form
 * - `ratelimit-reset-header` any `*-ratelimit-*-reset` absolute timestamp, collapsed
 * - `backoff`             no header at all; a window this app assumed for itself
 */
export type RateWindowSource =
  | 'retry-after-ms'
  | 'retry-after'
  | 'ratelimit-reset'
  | 'ratelimit-reset-header'
  | 'backoff';

/**
 * One provider's own "do not ask again before this time".
 *
 * Kept per provider and model rather than globally: a 429 is about one quota, and
 * disabling every provider because one of them refused would turn a single exhausted
 * key into an outage. `model: ''` means the provider said it applies to all of its
 * models. The record is persisted so a restart does not immediately retry into a
 * cooling target, and the interface reads the same rows it is enforced from.
 */
export interface RateWindow {
  providerId: Identifier;
  /** the model the window covers; an empty string covers every model on the provider */
  model: string;
  /** epoch ms after which an attempt is allowed again */
  until: Timestamp;
  source: RateWindowSource;
  /** the HTTP status that opened it; 0 when nothing answered */
  status: number;
  observedAt: Timestamp;
}

// ---------------------------------------------------------------------------
// Adapter plugins
// ---------------------------------------------------------------------------

/**
 * The part of a plugin declaration the host validates and then holds itself to.
 *
 * Kept apart from `PluginRecord` because a manifest is what a person writes and a
 * record is what the app stores: parsing decides the manifest, the registry owns the
 * lifecycle. Every field here is named in the plugin contract document, and a field
 * the host does not understand is ignored rather than trusted.
 */
export interface PluginManifestFields {
  pluginId: Identifier;
  name: string;
  version: string;
  /** the host API version this plugin was written against */
  api: number;
  /** absolute path of the executable; a bare name would depend on PATH order */
  command: string;
  args: string[];
  /** absolute working directory, or null to use a private temporary one */
  workdir: string | null;
  /** declared capabilities, from the host's closed list */
  capabilities: string[];
  timeoutMs: number;
  maxOutputBytes: number;
}

/**
 * An installed plugin, as the interface shows it.
 *
 * `command` and `args` are part of what the person is trusting, so they cross the IPC
 * line: an "enabled extension" whose executable nobody can see is a permission
 * granted to something invisible.
 */
export interface PluginRecord extends PluginManifestFields {
  enabled: boolean;
  installedAt: Timestamp;
  updatedAt: Timestamp;
  /** SHA-256 pin of the approved executable; a changed binary is refused at spawn. */
  commandPin: CommandPin | null;
  /** Run inside the OS sandbox where one exists; refused where none does. */
  sandboxed: boolean;
}

/** Integrity pin recorded when an external executable is approved. */
export interface CommandPin {
  sha256: string;
  size: number;
  mtimeMs: number;
}

/**
 * Which agent a plugin answers for.
 *
 * Separate from the record so one plugin can serve several agents, and so removing a
 * plugin cannot leave an agent silently pointed at nothing.
 */
export interface PluginBinding {
  agentId: Identifier;
  pluginId: Identifier;
  boundAt: Timestamp;
}

// ---------------------------------------------------------------------------
// MCP servers (Model Context Protocol, stdio or Streamable HTTP transport)
// ---------------------------------------------------------------------------

/**
 * The validated shape of an MCP server declaration.
 *
 * A server either is a separate process speaking JSON-RPC over stdin/stdout, or a
 * remote endpoint speaking Streamable HTTP (a resident node on another always-on
 * machine). The manifest names exactly one of those, plus the ceiling on how long
 * one request may take; parsing decides it, the registry owns it. Records stored
 * before the HTTP transport existed carry no `transport` and read as stdio.
 */
export type McpTransport = 'stdio' | 'http';

export interface McpServerManifestFields {
  serverId: Identifier;
  name: string;
  transport: McpTransport;
  /** absolute path of the executable (stdio); empty for http */
  command: string;
  args: string[];
  /** absolute working directory, or null for a private temporary directory */
  workdir: string | null;
  /** extra environment variables handed to the server (stdio) */
  env: Record<string, string>;
  /** Streamable HTTP endpoint (http); null for stdio */
  url: string | null;
  /** extra request headers (http); values are credentials, like env values */
  headers: Record<string, string>;
  /**
   * Tool names the person locally trusts as read-only. A write-named tool
   * (`delete_file`, `send_email`) that claims readOnlyHint still waits for
   * approval unless named here; the server cannot grant itself this trust.
   */
  trustedReadOnlyTools: string[];
  timeoutMs: number;
}

export interface McpServerRecord extends McpServerManifestFields {
  enabled: boolean;
  installedAt: Timestamp;
  updatedAt: Timestamp;
  /** SHA-256 pin of the approved executable; a changed binary is refused at spawn. */
  commandPin: CommandPin | null;
  /** Run inside the OS sandbox where one exists; refused where none does. */
  sandboxed: boolean;
}

/**
 * What the renderer may see of an installed server.
 *
 * The manifest env routinely holds API keys the person typed for that server, and
 * secrets stay in the host: the view carries the variable *names* (so the pane can
 * say how many are set) and never their values.
 */
export interface McpServerView {
  serverId: Identifier;
  name: string;
  transport: McpTransport;
  command: string;
  args: string[];
  workdir: string | null;
  envKeys: string[];
  /** endpoint for http servers (never carries credentials; userinfo is refused) */
  url: string | null;
  /** header names only, never values, exactly like envKeys */
  headerKeys: string[];
  /** locally trusted read-only tool names; not a secret, shown as declared */
  trustedReadOnlyTools: string[];
  /** SHA-256 of the approved executable, so the pane can show what was pinned. */
  commandSha256: string | null;
  sandboxed: boolean;
  timeoutMs: number;
  enabled: boolean;
  installedAt: Timestamp;
  updatedAt: Timestamp;
}

/** One tool a server advertises through `tools/list`. */
export interface McpToolInfo {
  name: string;
  description: string;
  /** the JSON Schema the server declared for the tool's arguments, if any */
  inputSchema: Record<string, unknown> | null;
  /** behaviour hints the server declared; absent means the spec's fail-closed defaults */
  annotations: McpToolAnnotations | null;
}

/** MCP tool behaviour hints. Hints, not guarantees: the server declares them. */
export interface McpToolAnnotations {
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
}

/** A destructive tool call waiting for the person's decision. */
export interface ToolApprovalView {
  id: Identifier;
  agentId: Identifier;
  serverId: Identifier;
  tool: string;
  /** truncated JSON of the arguments, shown so the decision is informed */
  argsPreview: string;
  /** true when argsPreview was cut; the person is not seeing the whole call */
  argsTruncated: boolean;
  /** full JSON arguments (capped); present so a truncated preview can be expanded before approving */
  argsFull?: string;
  /** false for calls that must be approved one at a time (builtin shell/file write, truncated args) */
  sessionAllowed: boolean;
  destructive: boolean;
  openWorld: boolean;
  requestedAt: Timestamp;
  expiresAt: Timestamp;
}

/** One recorded MCP tool call attempt. Arguments are hashed, never stored. */
export interface ToolCallAuditRecord {
  id: Identifier;
  at: Timestamp;
  /** agent id, or 'local' for a manual call from the MCP pane */
  actor: string;
  serverId: Identifier;
  tool: string;
  outcome: 'ok' | 'error' | 'denied' | 'cancelled' | 'approval-denied';
  durationMs: number;
  argsSha256: string;
}

/** The flattened answer of one `tools/call`. */
export interface McpCallResult {
  text: string;
  isError: boolean;
}

/**
 * Outcome of probing an MCP endpoint before installing it (the add-node wizard's
 * test button). A failure is data, not an exception, so the interface can say
 * which kind it was; `detail` never carries header values.
 */
export type McpProbeResult =
  | { ok: true; toolCount: number; groups: string[] }
  | { ok: false; kind: 'unauthorized' | 'unreachable' | 'timeout' | 'server' | 'configuration'; detail: string };
