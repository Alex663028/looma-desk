// Local relational schema. Applied by LocalDatabase via Node's built-in SQLite.
//
// Design note: entity tables are document-style (id + JSON data + a few searchable
// columns). For a local-first control plane this keeps export/import, backups and
// migrations simple, and avoids a large hand-written ORM mapping layer. Structured
// indexes below cover the queries the UI actually performs.

export const SCHEMA_VERSION = 2;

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
  'schema_migrations',
] as const;

const ENTITY_TABLES = [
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
] as const;

function entityTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '${name}',
    updated_at INTEGER NOT NULL
  )`;
}

export const DDL: string[] = [
  ...ENTITY_TABLES.map((name) => entityTable(name)),
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(kind, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_records(kind, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_records(updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_agents_kind ON agents(kind)`,
];

export interface Migration {
  version: number;
  name: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'initial schema', statements: DDL.filter((s) => !s.includes('CREATE TABLE IF NOT EXISTS ledger_hard_stops')) },
  { version: 2, name: 'persist ledger hard stops', statements: [entityTable('ledger_hard_stops')] },
];
