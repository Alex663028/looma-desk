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
  'provider_rate_limits', 'plugins', 'plugin_bindings', 'mcp_servers', 'tool_call_audit',
  'host_settings',
]);

function assertTable(table: string): void {
  if (!ALLOWED_TABLES.has(table)) throw new DatabaseError(`Unknown table: ${table}`);
}

/** How long a write waits for a concurrent connection's lock before failing. */
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;

export class LocalDatabase {
  db: DatabaseSync;
  path: string;
  clock: () => number;
  private columns = new Map<string, Set<string>>();

  constructor(path = ':memory:', clock: () => number = () => Date.now()) {
    this.path = path;
    this.clock = clock;
    this.db = new DatabaseSync(path);
    // Two processes briefly touching the same database (a backup, a second launch)
    // must wait rather than fail at once with SQLITE_BUSY. WAL lets readers continue
    // while the app is writing, which keeps the UI's reads from blocking a save.
    this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
  }

  /** Real column names for an allow-listed table, cached after first lookup. */
  private columnsOf(table: string): Set<string> {
    assertTable(table);
    let cols = this.columns.get(table);
    if (!cols) {
      const rows = this.db.prepare(`PRAGMA table_info("${table}")`).all();
      cols = new Set(rows.map((r) => String(r['name'])));
      if (cols.size === 0) throw new DatabaseError(`Unknown table: ${table}`);
      this.columns.set(table, cols);
    }
    return cols;
  }

  /**
   * Validates a `where` clause instead of trusting it.
   *
   * The old API interpolated the string straight into SQL because "all callers are
   * internal". That is one refactor away from an injection: the grammar accepted here
   * is deliberately tiny — `column op ?` clauses joined by AND, with columns read from
   * the real schema. Values still travel as bound parameters.
   */
  private whereClause(table: string, where: string, params: (string | number | null)[]): string {
    if (!where) {
      if (params.length > 0) throw new DatabaseError('where parameters supplied without a where clause');
      return '';
    }
    const allowed = this.columnsOf(table);
    const parts = where.split(/\s+AND\s+/i);
    const clauses: string[] = [];
    for (const part of parts) {
      const match = /^\s*([a-z_][a-z0-9_]*)\s*(=|!=|<>|<=|>=|<|>)\s*\?\s*$/.exec(part);
      if (!match) throw new DatabaseError(`Unsupported where clause: ${where}`);
      const col = match[1]!;
      if (!allowed.has(col)) throw new DatabaseError(`Unknown column: ${table}.${col}`);
      clauses.push(`"${col}" ${match[2]} ?`);
    }
    if (clauses.length !== params.length) {
      throw new DatabaseError(`where clause expects ${clauses.length} parameter(s), got ${params.length}`);
    }
    return ` WHERE ${clauses.join(' AND ')}`;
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
    const allowed = this.columnsOf(table);
    const extraCols = Object.keys(extra);
    for (const col of extraCols) {
      if (!/^[a-z_][a-z0-9_]*$/.test(col) || !allowed.has(col)) {
        throw new DatabaseError(`Unknown column: ${table}.${col}`);
      }
      if (col === 'id' || col === 'data' || col === 'updated_at') {
        throw new DatabaseError(`Reserved column cannot be supplied in extra: ${table}.${col}`);
      }
    }
    const cols = ['id', 'data', 'updated_at', ...extraCols];
    const values: (string | number | null)[] = [id, JSON.stringify(data), this.clock(), ...Object.values(extra)];
    const placeholders = cols.map(() => '?').join(', ');
    const quoted = cols.map((c) => `"${c}"`).join(', ');
    const updates = cols.slice(1).map((c) => `"${c}"=excluded."${c}"`).join(', ');
    this.db.prepare(
      `INSERT INTO ${table} (${quoted}) VALUES (${placeholders})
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
    const clause = this.whereClause(table, where, params);
    const sql = `SELECT data FROM ${table}${clause} ORDER BY rowid`;
    return this.db.prepare(sql).all(...params).map((r) => JSON.parse(String(r['data'])) as T);
  }

  /** Like list(), but keeps the row id — needed when the id is not inside the data. */
  entries<T>(table: string, where = '', params: (string | number | null)[] = []): { id: string; data: T }[] {
    assertTable(table);
    const clause = this.whereClause(table, where, params);
    const sql = `SELECT id, data FROM ${table}${clause} ORDER BY rowid`;
    return this.db.prepare(sql).all(...params).map((r) => ({
      id: String(r['id']),
      data: JSON.parse(String(r['data'])) as T,
    }));
  }

  /**
   * Reads only the last `limit` rows (by insertion order) and returns them oldest
   * first. Restore uses this for tables that keep a bounded window in memory, so a
   * database left oversized by an older build is not fully decoded on startup.
   */
  tailEntries<T>(table: string, limit: number): { id: string; data: T }[] {
    assertTable(table);
    if (!Number.isInteger(limit) || limit < 0) {
      throw new DatabaseError('tail limit must be a non-negative integer');
    }
    if (limit === 0) return [];
    const sql = `SELECT id, data FROM (
      SELECT rowid AS rid, id, data FROM ${table} ORDER BY rowid DESC LIMIT ?
    ) ORDER BY rid`;
    return this.db.prepare(sql).all(limit).map((r) => ({
      id: String(r['id']),
      data: JSON.parse(String(r['data'])) as T,
    }));
  }

  /** Every row id in insertion order, without reading or parsing the data column. */
  ids(table: string): string[] {
    assertTable(table);
    return this.db.prepare(`SELECT id FROM ${table} ORDER BY rowid`).all().map((r) => String(r['id']));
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
