// Domain vocabulary owned by this project. No upstream identifiers.

export type Identifier = string;
export type Timestamp = number;
export type Milliseconds = number;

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
}

export type StopReason =
  | 'no-speaker'
  | 'turn-limit'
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
  scope: MemoryScope;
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
