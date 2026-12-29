// Local relational schema. Applied by LocalDatabase via Node's built-in SQLite.
//
// Design note: entity tables are document-style (id + JSON data + a few searchable
// columns). For a local-first control plane this keeps export/import, backups and
// migrations simple, and avoids a large hand-written ORM mapping layer. Structured
// indexes below cover the queries the UI actually performs.
//
// Migrations are FROZEN. Each version lists the exact statements that shipped with
// it. Deriving an old version from the current DDL (`.filter(...)` over the live
// list) silently rewrote history: adding an index or a column later changed what v1
// created, so a fresh database and an upgraded one differed forever. Add a new
// version instead of editing an old one.

export const SCHEMA_VERSION = 8;

export const TABLES = [
  'agents',
  'groups',
  'messages',
  'skills',
  'skill_bindings',
  'memory_records',
  'injection_logs',
  'usage_entries',
  'ledger_hard_stops',
  'audit_records',
  'paired_devices',
  'providers',
  'models',
  'model_bindings',
  'worktrees',
  'agent_sessions',
  'tasks',
  'task_dispatches',
  'agent_status',
  'triggers',
  'provider_rate_limits',
  'plugins',
  'plugin_bindings',
  'mcp_servers',
  'tool_call_audit',
  'host_settings',
  'schema_migrations',
] as const;

function entityTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '${name}',
    updated_at INTEGER NOT NULL
  )`;
}

/** v1: the original entity tables, indexes and the migration bookkeeping table. */
const V1_STATEMENTS: string[] = [
  entityTable('agents'),
  entityTable('groups'),
  entityTable('messages'),
  entityTable('skills'),
  entityTable('skill_bindings'),
  entityTable('memory_records'),
  entityTable('injection_logs'),
  entityTable('usage_entries'),
  entityTable('audit_records'),
  entityTable('paired_devices'),
  entityTable('providers'),
  entityTable('models'),
  entityTable('model_bindings'),
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(kind, updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_records(kind, updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_records(updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_agents_kind ON agents(kind)',
];

/** v2: budget hard stops survived a restart only in memory before this table. */
const V2_STATEMENTS: string[] = [entityTable('ledger_hard_stops')];

/** v3: per-agent worktree records, so isolation survives a restart. */
const V3_STATEMENTS: string[] = [entityTable('worktrees')];

/**
 * v4: work that outlives a turn.
 *
 * `agent_sessions` keeps a provider session handle so a restart continues instead of
 * replaying; `tasks`/`task_dispatches` are the assign/finish record; `agent_status`
 * is the one-line self report; `triggers` are the scheduled and webhook entry points;
 * `provider_rate_limits` keeps a provider's own window across a restart so failover
 * can avoid a target that is still cooling; `plugins` is the installed adapter list.
 */
const V4_STATEMENTS: string[] = [
  entityTable('agent_sessions'),
  entityTable('tasks'),
  entityTable('task_dispatches'),
  entityTable('agent_status'),
  entityTable('triggers'),
  entityTable('provider_rate_limits'),
  entityTable('plugins'),
  'CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(kind, updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_dispatches_task ON task_dispatches(kind, updated_at)',
];

/**
 * v5: which agent a plugin answers for.
 *
 * Kept out of the plugin record because one plugin can serve several agents, and out
 * of the agent record because a binding is a route, not a description of the agent.
 */
const V5_STATEMENTS: string[] = [entityTable('plugin_bindings')];

/**
 * v6: installed MCP servers.
 *
 * Kept apart from the plugin tables because an MCP server is a tool provider, not an
 * adapter that answers a turn: the two have different manifests and different limits.
 */
const V6_STATEMENTS: string[] = [entityTable('mcp_servers')];

/**
 * v7: the MCP tool call audit trail.
 *
 * A tool call is a side effect in the person's name; this table is the record
 * that it happened, who asked, and how it ended. Arguments are hashed, not kept.
 */
const V7_STATEMENTS: string[] = [entityTable('tool_call_audit')];


/**
 * v8: host-level settings that are not entities — one-shot markers such as
 * "the default agent was already seeded", which must survive the person
 * deleting every agent (an empty roster alone cannot tell first launch from
 * a deliberate clear-out).
 */
const V8_STATEMENTS: string[] = [entityTable('host_settings')];

/**
 * Every statement the current schema consists of, newest last.
 *
 * Useful for inspection and for a test that proves the frozen versions add up to
 * this list; it is not what `open()` runs.
 */
export const DDL: string[] = [
  ...V1_STATEMENTS, ...V2_STATEMENTS, ...V3_STATEMENTS, ...V4_STATEMENTS,
  ...V5_STATEMENTS, ...V6_STATEMENTS, ...V7_STATEMENTS, ...V8_STATEMENTS,
];

export interface Migration {
  version: number;
  name: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'initial schema', statements: V1_STATEMENTS },
  { version: 2, name: 'persist ledger hard stops', statements: V2_STATEMENTS },
  { version: 3, name: 'persist agent worktrees', statements: V3_STATEMENTS },
  { version: 4, name: 'persist tasks, sessions, status, triggers and rate limits', statements: V4_STATEMENTS },
  { version: 5, name: 'persist plugin bindings', statements: V5_STATEMENTS },
  { version: 6, name: 'persist mcp servers', statements: V6_STATEMENTS },
  { version: 7, name: 'persist mcp tool call audit', statements: V7_STATEMENTS },
  { version: 8, name: 'persist host settings markers', statements: V8_STATEMENTS },
];
