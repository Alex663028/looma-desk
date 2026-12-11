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
}

export interface SaveStats {
  /** rows actually written */
  written: number;
  /** rows examined and found unchanged */
  skipped: number;
}

export class IncrementalWriter {
  store: SnapshotStore;
  /** `${table}::${id}` -> the JSON last handed to the store */
  seen = new Map<string, string>();
  /** per-table set of live row ids, used to notice deletions */
  live = new Map<string, Set<string>>();
  /** counters for the most recent save() */
  last: SaveStats = { written: 0, skipped: 0 };

  constructor(store: SnapshotStore) {
    this.store = store;
  }

  /**
   * Writes `rows` for `table`, skipping any row whose serialised form is unchanged.
   * Rows that disappeared since the previous call are deleted.
   */
  write(
    table: string,
    rows: { id: string; data: unknown }[],
    extra?: (data: unknown) => Record<string, string | number | null>,
  ): number {
    const current = new Set<string>();
    let written = 0;

    for (const row of rows) {
      current.add(row.id);
      const key = `${table}::${row.id}`;
      const json = JSON.stringify(row.data);
      if (this.seen.get(key) === json) {
        this.last.skipped += 1;
        continue;
      }
      this.store.put(table, row.id, row.data, extra ? extra(row.data) : {});
      this.seen.set(key, json);
      written += 1;
    }

    // A row that is no longer present must not linger in the database.
    const previous = this.live.get(table);
    if (previous && this.store.delete) {
      for (const id of previous) {
        if (current.has(id)) continue;
        this.store.delete(table, id);
        this.seen.delete(`${table}::${id}`);
      }
    }
    this.live.set(table, current);
    this.last.written += written;
    return written;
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

  /** Forgets the snapshot, e.g. after the database was replaced. */
  reset(): void {
    this.seen.clear();
    this.live.clear();
    this.last = { written: 0, skipped: 0 };
  }
}