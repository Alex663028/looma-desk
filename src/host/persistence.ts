// Incremental persistence.
//
// The naive approach — rewriting every row of every table after each mutation —
// costs O(total rows) per write, which makes a long conversation quadratic: with 400
// messages a single save took ~6.7 s in measurement. This keeps a snapshot of what
// was last written per row and skips unchanged rows, so the database work becomes
// proportional to what actually changed.

export interface SnapshotStore {
  put(table: string, id: string, data: unknown, extra: Record<string, string | number | null>): void;
  delete?(table: string, id: string): boolean;
  /** Commits the whole save atomically when the store supports transactions. */
  transaction?<T>(work: () => T): T;
}

export interface SaveStats {
  /** rows actually written */
  written: number;
  /** rows examined and found unchanged */
  skipped: number;
}

export class IncrementalWriter {
  store: SnapshotStore;
  /** `${table}::${id}` -> the JSON last committed to the store */
  seen = new Map<string, string>();
  /** `${table}::${id}` -> the row object last committed, for the identity fast path */
  private seenData = new Map<string, unknown>();
  /** per-table set of committed live row ids, used to notice deletions */
  live = new Map<string, Set<string>>();
  /** staged copies of the committed snapshot; swapped in only after success */
  private nextSeen = new Map<string, string>();
  private nextData = new Map<string, unknown>();
  private nextLive = new Map<string, Set<string>>();
  private transactionActive = false;
  /** counters for the most recent save() */
  last: SaveStats = { written: 0, skipped: 0 };

  constructor(store: SnapshotStore) {
    this.store = store;
  }

  /** Clones the committed snapshot so a failed cycle cannot advance it. */
  private stage(): void {
    this.nextSeen = new Map(this.seen);
    this.nextData = new Map(this.seenData);
    this.nextLive = new Map([...this.live].map(([name, ids]) => [name, new Set(ids)]));
  }

  private writeRows(
    table: string,
    rows: { id: string; data: unknown }[],
    extra?: (data: unknown) => Record<string, string | number | null>,
  ): number {
    const current = new Set<string>();
    let written = 0;

    for (const row of rows) {
      current.add(row.id);
      const key = `${table}::${row.id}`;
      // Rows are treated as immutable snapshots by callers: updated records are
      // replaced with a new object. A row handed back unchanged therefore needs no
      // serialisation or deep comparison at all — previously save() still ran
      // JSON.stringify over every message on every save.
      if (this.nextData.has(key) && this.nextData.get(key) === row.data) {
        this.last.skipped += 1;
        continue;
      }
      const json = JSON.stringify(row.data);
      if (this.nextSeen.get(key) === json) {
        this.nextData.set(key, row.data);
        this.last.skipped += 1;
        continue;
      }
      this.store.put(table, row.id, row.data, extra ? extra(row.data) : {});
      this.nextSeen.set(key, json);
      this.nextData.set(key, row.data);
      written += 1;
    }

    // A row that is no longer present must not linger in the database or in the
    // writer's own snapshot maps. Cleanup runs even when the store cannot delete,
    // so `seen`/`seenData` stay proportional to live rows.
    const previous = this.nextLive.get(table);
    if (previous) {
      for (const id of previous) {
        if (current.has(id)) continue;
        if (this.store.delete) this.store.delete(table, id);
        this.nextSeen.delete(`${table}::${id}`);
        this.nextData.delete(`${table}::${id}`);
      }
    }
    this.nextLive.set(table, current);
    this.last.written += written;
    return written;
  }

  /**
   * Writes `rows` for `table`, skipping any row whose serialised form is unchanged.
   * Rows that disappeared since the previous committed call are deleted.
   *
   * Outside save(), each call is its own atomic cycle and publishes immediately,
   * preserving the original standalone API. Inside save(), all tables share the
   * caller's transaction and nothing is published until it commits.
   */
  write(
    table: string,
    rows: { id: string; data: unknown }[],
    extra?: (data: unknown) => Record<string, string | number | null>,
  ): number {
    if (this.transactionActive) {
      return this.writeRows(table, rows, extra);
    }

    this.stage();
    this.transactionActive = true;
    let written = 0;
    try {
      const work = () => { written = this.writeRows(table, rows, extra); };
      if (this.store.transaction) this.store.transaction(work);
      else work();
      this.commit();
      return written;
    } catch (error) {
      this.rollback();
      throw error;
    } finally {
      this.transactionActive = false;
    }
  }

  /**
   * Publishes a successful save cycle. Call only after every store write and COMMIT
   * has succeeded; failure paths must call rollback() (or discard a whole new writer).
   */
  commit(): void {
    this.seen = this.nextSeen;
    this.seenData = this.nextData;
    this.live = this.nextLive;
    this.nextSeen = new Map();
    this.nextData = new Map();
    this.nextLive = new Map();
  }

  /** Discards staged changes after a failed store transaction. */
  rollback(): void {
    this.nextSeen = new Map();
    this.nextData = new Map();
    this.nextLive = new Map();
    this.last = { written: 0, skipped: 0 };
  }

  /**
   * Declares which rows exist in the store, without writing them.
   *
   * The deletion pass can only remove rows this process has seen written, so rows
   * left by a previous process are invisible and survive forever: a table trimmed by
   * retention on load kept every old row on disk. Call this after restore, before the
   * first save, so the next write removes whatever is no longer in memory.
   */
  adopt(table: string, ids: Iterable<string>): void {
    this.live.set(table, new Set(ids));
  }

  /** Starts a new save cycle; counters then describe that cycle only. */
  begin(): void {
    this.last = { written: 0, skipped: 0 };
  }

  /**
   * Runs one save cycle atomically and publishes its snapshot only after COMMIT.
   * A store without transaction support still works; its `write()` calls are the
   * compatibility path used by tests and simple in-memory stores.
   */
  save(work: () => void): SaveStats {
    this.begin();
    // Seed from the last committed snapshot, including any rows adopted on restore.
    // write() deliberately does not clone while this transaction is active: every
    // table in this cycle must build on the same pending puts and deletions.
    this.stage();
    this.transactionActive = true;
    try {
      if (this.store.transaction) this.store.transaction(work);
      else work();
      this.commit();
      return { ...this.last };
    } catch (error) {
      this.rollback();
      throw error;
    } finally {
      this.transactionActive = false;
    }
  }

  /** Forgets the committed snapshot, e.g. after the database was replaced. */
  reset(): void {
    this.seen.clear();
    this.seenData.clear();
    this.live.clear();
    this.nextSeen.clear();
    this.nextData.clear();
    this.nextLive.clear();
    this.last = { written: 0, skipped: 0 };
  }
}
