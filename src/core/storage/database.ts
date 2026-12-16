// Real local persistence using Node's built-in SQLite (no native addon, no deps).
// All state stays on the local machine. Schema/DDL live in schema.ts.
import { DatabaseSync } from 'node:sqlite';
import { planMigrations } from './migrations.ts';
import { MIGRATIONS, SCHEMA_VERSION, type Migration } from './schema.ts';

export interface MigrationRecord {
  version: number;
  name: string;
  appliedAt: number;
}

export class DatabaseError extends Error {}

const ALLOWED_TABLES = new Set([
  'agents', 'groups', 'messages', 'skills', 'skill_bindings',
  'memory_records', 'injection_logs', 'usage_entries', 'ledger_hard_stops',
  'audit_records', 'paired_devices', 'schema_migrations',
  'providers', 'models', 'model_bindings', 'worktrees',
  'agent_sessions', 'tasks', 'task_dispatches', 'agent_status', 'triggers',
  'provider_rate_limits', 'plugins', 'plugin_bindings', 'mcp_servers',
]);

function assertTable(table: string): void {
  if (!ALLOWED_TABLES.has(table)) throw new DatabaseError(`Unknown table: ${table}`);
}

export class LocalDatabase {
  db: DatabaseSync;
  path: string;
  clock: () => number;

  constructor(path = ':memory:', clock: () => number = () => Date.now()) {
    this.path = path;
    this.clock = clock;
    this.db = new DatabaseSync(path);
  }

  // Applies pending migrations transactionally. Safe to call on every start.
  open(migrations: Migration[] = MIGRATIONS): MigrationRecord[] {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )`);
    const applied = this.appliedVersions();
    const pending = planMigrations(applied, migrations);
    const records: MigrationRecord[] = [];
    for (const m of pending) {
      this.db.exec('BEGIN');
      try {
        for (const statement of m.statements) this.db.exec(statement);
        const at = this.clock();
        this.db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(m.version, m.name, at);
        this.db.exec('COMMIT');
        records.push({ version: m.version, name: m.name, appliedAt: at });
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw new DatabaseError(`Migration v${m.version} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return records;
  }

  // Returns [] when the migration table does not exist yet (fresh database).
  appliedVersions(): number[] {
    const exists = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
    ).get();
    if (!exists) return [];
    const rows = this.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
    return rows.map((r) => Number(r['version']));
  }

  schemaVersion(): number {
    return SCHEMA_VERSION;
  }

  // Document-style accessors. `data` is JSON; searchable columns go in `extra`.
  put(table: string, id: string, data: unknown, extra: Record<string, string | number | null> = {}): void {
    assertTable(table);
    const cols = ['id', 'data', 'updated_at', ...Object.keys(extra)];
    const values: (string | number | null)[] = [id, JSON.stringify(data), this.clock(), ...Object.values(extra)];
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols.slice(1).map((c) => `${c}=excluded.${c}`).join(', ');
    this.db.prepare(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
       ON CONFLICT(id) DO UPDATE SET ${updates}`,
    ).run(...values);
  }

  get<T>(table: string, id: string): T | null {
    assertTable(table);
    const row = this.db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id);
    if (!row) return null;
    return JSON.parse(String(row['data'])) as T;
  }

  list<T>(table: string, where = '', params: (string | number | null)[] = []): T[] {
    assertTable(table);
    const sql = `SELECT data FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY rowid`;
    return this.db.prepare(sql).all(...params).map((r) => JSON.parse(String(r['data'])) as T);
  }

  /** Like list(), but keeps the row id — needed when the id is not inside the data. */
  entries<T>(table: string, where = '', params: (string | number | null)[] = []): { id: string; data: T }[] {
    assertTable(table);
    const sql = `SELECT id, data FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY rowid`;
    return this.db.prepare(sql).all(...params).map((r) => ({
      id: String(r['id']),
      data: JSON.parse(String(r['data'])) as T,
    }));
  }

  remove(table: string, id: string): boolean {
    assertTable(table);
    return this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes > 0;
  }

  /**
   * `remove` under the name IncrementalWriter expects.
   *
   * The writer's SnapshotStore declares `delete` and the writer only removes rows
   * when the store has one. This class had `remove` only, so `store.delete` was
   * undefined and every deletion was silently skipped: a forgotten memory, a removed
   * provider and an archived agent all came back after a restart because the row was
   * never deleted. The alias is what closes that hole.
   */
  delete(table: string, id: string): boolean {
    return this.remove(table, id);
  }

  clear(table: string): number {
    assertTable(table);
    return Number(this.db.prepare(`DELETE FROM ${table}`).run().changes);
  }

  /**
   * Runs `fn` inside one transaction. Without this, every put() is its own implicit
   * transaction, which made a save of a dozen small tables pay a dozen commits.
   */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }

  tableExists(name: string): boolean {
    return !!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  }

  count(table: string): number {
    assertTable(table);
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    return Number(row?.['n'] ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
