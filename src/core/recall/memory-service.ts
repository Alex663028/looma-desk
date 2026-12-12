import type {
  Identifier,
  InjectionLog,
  MemoryRecord,
  MemoryScope,
  RetrievalPolicy,
} from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { CollectingEventSink } from '../events.ts';
import { estimateTokens, newId, now, tokenize } from '../util.ts';

export interface WriteMemoryInput {
  scope: MemoryScope;
  text: string;
  ownerId?: Identifier | null;
  groupId?: Identifier | null;
  keywords?: string[];
  importance?: number;
  ttlMs?: number | null;
}

export interface RetrieveQuery {
  scope: MemoryScope;
  text: string;
  policy: RetrievalPolicy;
  ownerId?: Identifier | null;
  groupId?: Identifier | null;
}

export interface ScoredRecord {
  record: MemoryRecord;
  score: number;
}

export const DEFAULT_RETRIEVAL: RetrievalPolicy = {
  maxTokens: 800,
  recencyHalfLifeMs: 7 * 24 * 60 * 60 * 1000,
  minScore: 0.05,
};

/**
 * How long the injection log is kept.
 *
 * The log is diagnostic: it answers "which memories were injected into this turn".
 * Nothing replays or diffs it, so it does not need to be complete forever. Without
 * a bound it grows by one entry per turn in memory and, because every save wrote the
 * whole table, on disk as well — the table became the largest thing in the database
 * while the UI never showed more than the latest entries.
 */
export interface InjectionRetention {
  /** entries kept, newest first, after the age cut */
  maxEntries: number;
  /** anything older than this is dropped */
  ttlMs: number;
}

export const DEFAULT_INJECTION_RETENTION: InjectionRetention = {
  maxEntries: 2_000,
  ttlMs: 30 * 24 * 60 * 60 * 1000,
};

export class MemoryService {
  records = new Map<Identifier, MemoryRecord>();
  injections: InjectionLog[] = [];
  sink: EventSink;
  clock: () => number;
  retention: InjectionRetention;

  constructor(
    sink: EventSink = new CollectingEventSink(),
    clock: () => number = now,
    retention: InjectionRetention = DEFAULT_INJECTION_RETENTION,
  ) {
    this.sink = sink;
    this.clock = clock;
    this.retention = retention;
  }

  /**
   * Drops entries past the age cut, then the oldest beyond the count cap.
   *
   * Runs on every append and on restore, so a database written by an older build
   * (which kept everything) shrinks on the next launch instead of staying large.
   * Returns how many entries went away, which the host logs.
   */
  pruneInjections(): number {
    const before = this.injections.length;
    const cutoff = this.clock() - this.retention.ttlMs;
    // Sorted by timestamp rather than relying on insertion order: rows restored from
    // the database come back in rowid order, which is *usually* chronological, and a
    // retention rule that silently keeps the wrong entries when it is not is worse
    // than one extra sort over at most a few thousand items.
    const kept = this.injections
      .filter((log) => log.at >= cutoff)
      .sort((a, b) => a.at - b.at)
      .slice(-this.retention.maxEntries);
    this.injections = kept;
    return before - kept.length;
  }

  write(input: WriteMemoryInput): MemoryRecord {
    const text = input.text.trim();
    if (!text) throw new Error('Memory text must not be empty');
    const ts = this.clock();
    const record: MemoryRecord = {
      id: newId('mem'),
      scope: input.scope,
      ownerId: input.ownerId ?? null,
      groupId: input.groupId ?? null,
      text,
      keywords: input.keywords ?? tokenize(text),
      importance: Math.min(1, Math.max(0, input.importance ?? 0.5)),
      createdAt: ts,
      expiresAt: input.ttlMs ? ts + input.ttlMs : null,
    };
    this.records.set(record.id, record);
    this.sink.emit({ type: 'memory.written', at: ts, recordId: record.id });
    return record;
  }

  get(id: Identifier): MemoryRecord | undefined {
    return this.records.get(id);
  }

  edit(id: Identifier, patch: Partial<Pick<MemoryRecord, 'text' | 'keywords' | 'importance' | 'expiresAt'>>): MemoryRecord {
    const r = this.records.get(id);
    if (!r) throw new Error(`Unknown memory record: ${id}`);
    const next = { ...r, ...patch };
    this.records.set(id, next);
    return next;
  }

  forget(id: Identifier): boolean {
    return this.records.delete(id);
  }

  clear(filter: { scope?: MemoryScope; ownerId?: Identifier } = {}): number {
    let removed = 0;
    for (const [id, r] of this.records) {
      if (filter.scope && r.scope !== filter.scope) continue;
      if (filter.ownerId && r.ownerId !== filter.ownerId) continue;
      this.records.delete(id);
      removed += 1;
    }
    return removed;
  }

  list(): MemoryRecord[] {
    return [...this.records.values()];
  }

  private isVisible(r: MemoryRecord, q: RetrieveQuery, ts: number): boolean {
    if (r.scope !== q.scope) return false;
    if (q.ownerId !== undefined && q.ownerId !== null && r.ownerId !== q.ownerId) return false;
    if (q.groupId !== undefined && q.groupId !== null && r.groupId !== q.groupId) return false;
    if (r.expiresAt !== null && r.expiresAt <= ts) return false;
    return true;
  }

  // Relevance = keyword overlap * importance * exponential time decay.
  score(r: MemoryRecord, queryTokens: string[], ts: number, halfLife: number): number {
    const recordTokens = new Set([...r.keywords.map((k) => k.toLowerCase()), ...tokenize(r.text)]);
    if (queryTokens.length === 0) return r.importance;
    let overlap = 0;
    for (const t of queryTokens) if (recordTokens.has(t)) overlap += 1;
    const relevance = overlap / queryTokens.length;
    // Zero overlap means zero relevance, regardless of importance: an unrelated
    // memory must never be injected into a conversation.
    if (queryTokens.length > 0 && overlap === 0) return 0;
    const age = Math.max(0, ts - r.createdAt);
    const decay = Math.pow(0.5, age / Math.max(1, halfLife));
    return (0.7 * relevance + 0.3 * r.importance) * decay;
  }

  retrieve(q: RetrieveQuery): ScoredRecord[] {
    const ts = this.clock();
    const queryTokens = tokenize(q.text);
    const scored: ScoredRecord[] = [];
    for (const r of this.records.values()) {
      if (!this.isVisible(r, q, ts)) continue;
      const s = this.score(r, queryTokens, ts, q.policy.recencyHalfLifeMs);
      if (s < q.policy.minScore) continue;
      scored.push({ record: r, score: s });
    }
    scored.sort((a, b) => b.score - a.score);

    // Greedy packing under the token budget.
    const result: ScoredRecord[] = [];
    let used = 0;
    for (const item of scored) {
      const cost = estimateTokens(item.record.text);
      if (used + cost > q.policy.maxTokens) continue;
      used += cost;
      result.push(item);
    }
    return result;
  }

  buildInjection(
    q: RetrieveQuery,
    target: 'chat' | 'group',
    targetId: Identifier,
  ): { text: string; log: InjectionLog; hits: ScoredRecord[] } {
    const hits = this.retrieve(q);
    const text = hits.map((h) => `- ${h.record.text}`).join('\n');
    const ts = this.clock();
    const log: InjectionLog = {
      id: newId('inj'),
      at: ts,
      scope: q.scope,
      recordIds: hits.map((h) => h.record.id),
      estimatedTokens: estimateTokens(text),
      target,
      targetId,
    };
    this.injections.push(log);
    this.pruneInjections();
    this.sink.emit({ type: 'memory.injected', at: ts, targetId, recordIds: log.recordIds });
    return { text, log, hits };
  }

  export(): { records: MemoryRecord[]; injections: InjectionLog[] } {
    return { records: [...this.records.values()], injections: [...this.injections] };
  }

  /** Returns how many injection entries retention dropped while loading. */
  restore(data: { records: MemoryRecord[]; injections?: InjectionLog[] }): number {
    this.records.clear();
    for (const r of data.records) this.records.set(r.id, r);
    this.injections = [...(data.injections ?? [])];
    // A database written before retention existed can hold an unbounded log; trim it
    // on load so the next save writes the smaller set.
    return this.pruneInjections();
  }
}
