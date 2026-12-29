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

export interface MemoryPatch {
  text?: string;
  keywords?: string[];
  importance?: number;
  expiresAt?: number | null;
}

export interface RecallScopeRequest {
  scope: MemoryScope;
  text: string;
  policy: RetrievalPolicy;
  ownerId?: Identifier | null;
  groupId?: Identifier | null;
  /** Optional token ceiling for this scope; bounded by `MultiScopeRecall.maxTokens` too. */
  maxTokens?: number;
}

export interface MultiScopeRecall {
  /** Order is priority: earlier scopes are packed first under the combined budget. */
  requests: RecallScopeRequest[];
  /** Combined token budget across every scope. */
  maxTokens: number;
}

export interface ScoredRecord {
  record: MemoryRecord;
  score: number;
}

export const MEMORY_SCOPES: readonly MemoryScope[] = ['session', 'long-term', 'persona', 'shared'];
export const MEMORY_TEXT_MAX = 4_000;
export const MEMORY_KEYWORDS_MAX = 32;
export const MEMORY_KEYWORD_MAX = 64;

/**
 * A memory input the person (or an agent acting for them) can fix.
 *
 * `safeToDisplay` lets the HTTP bridge show the message verbatim instead of the
 * generic "request failed", matching skills and MCP configuration errors.
 */
export class MemoryError extends Error {
  readonly safeToDisplay = true;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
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

function validScope(scope: unknown): MemoryScope {
  if (typeof scope === 'string' && (MEMORY_SCOPES as readonly string[]).includes(scope)) {
    return scope as MemoryScope;
  }
  throw new MemoryError(`Unknown memory scope: ${String(scope)}. Use session, long-term, persona or shared.`);
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') throw new MemoryError('Memory text must be a string');
  const text = value.trim();
  if (!text) throw new MemoryError('Memory text must not be empty');
  if (text.length > MEMORY_TEXT_MAX) {
    throw new MemoryError(`Memory text is limited to ${MEMORY_TEXT_MAX} characters`);
  }
  return text;
}

function normalizeKeywords(keywords: unknown): string[] {
  if (!Array.isArray(keywords) || keywords.some((k) => typeof k !== 'string')) {
    throw new MemoryError('Memory keywords must be a list of strings');
  }
  const out: string[] = [];
  for (const raw of keywords as string[]) {
    const word = raw.trim().toLowerCase().slice(0, MEMORY_KEYWORD_MAX);
    if (!word || out.includes(word)) continue;
    out.push(word);
    if (out.length >= MEMORY_KEYWORDS_MAX) break;
  }
  return out;
}

function validImportance(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new MemoryError('Memory importance must be a number between 0 and 1');
  }
  return value;
}

function validExpiresAt(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MemoryError('Memory expiry must be a timestamp or null');
  }
  return value;
}

export class MemoryService {
  records = new Map<Identifier, MemoryRecord>();
  injections: InjectionLog[] = [];
  sink: EventSink;
  clock: () => number;
  retention: InjectionRetention;
  /** Per-record token cache; edit() replaces the record object, so entries age out. */
  private tokenCache = new WeakMap<MemoryRecord, Set<string>>();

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
    // Rows restored from the database come back in rowid order, which is *usually*
    // chronological; only sort when it is not, so the common append-only path avoids
    // an O(n log n) sort of up to a few thousand entries on every turn.
    let ordered = true;
    for (let i = 1; i < before; i += 1) {
      if (this.injections[i - 1]!.at > this.injections[i]!.at) {
        ordered = false;
        break;
      }
    }
    let kept = this.injections.filter((log) => log.at >= cutoff);
    if (!ordered) kept.sort((a, b) => a.at - b.at);
    if (kept.length > this.retention.maxEntries) kept = kept.slice(-this.retention.maxEntries);
    this.injections = kept;
    return before - kept.length;
  }

  write(input: WriteMemoryInput): MemoryRecord {
    if (!input || typeof input !== 'object') throw new MemoryError('Memory input is required');
    const scope = validScope(input.scope);
    const text = cleanText(input.text);
    const keywords = input.keywords !== undefined ? normalizeKeywords(input.keywords) : tokenize(text);
    const ts = this.clock();
    let expiresAt: number | null = null;
    if (input.ttlMs !== undefined && input.ttlMs !== null && input.ttlMs !== 0) {
      if (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs < 0) {
        throw new MemoryError('Memory expiry must be a positive duration in milliseconds');
      }
      expiresAt = ts + input.ttlMs;
    }
    const record: MemoryRecord = {
      id: newId('mem'),
      scope,
      ownerId: input.ownerId ?? null,
      groupId: input.groupId ?? null,
      text,
      keywords,
      importance: Math.min(1, Math.max(0, input.importance ?? 0.5)),
      createdAt: ts,
      expiresAt,
    };
    this.records.set(record.id, record);
    this.sink.emit({ type: 'memory.written', at: ts, recordId: record.id });
    return record;
  }

  get(id: Identifier): MemoryRecord | undefined {
    return this.records.get(id);
  }

  edit(id: Identifier, patch: MemoryPatch): MemoryRecord {
    const r = this.records.get(id);
    if (!r) throw new MemoryError(`Unknown memory record: ${id}`);
    if (!patch || typeof patch !== 'object') throw new MemoryError('Memory patch is required');
    const next: MemoryRecord = { ...r };
    if (patch.text !== undefined) {
      next.text = cleanText(patch.text);
      // Text changed without an explicit keyword list: keep keywords in step with the
      // new text instead of leaving the old keywords matching a record that no longer
      // says what they describe.
      next.keywords = tokenize(next.text);
    }
    if (patch.keywords !== undefined) {
      const keywords = normalizeKeywords(patch.keywords);
      next.keywords = keywords.length > 0 ? keywords : tokenize(next.text);
    }
    if (patch.importance !== undefined) {
      next.importance = validImportance(patch.importance);
    }
    if (patch.expiresAt !== undefined) {
      next.expiresAt = validExpiresAt(patch.expiresAt);
    }
    this.records.set(id, next);
    this.sink.emit({ type: 'memory.edited', at: this.clock(), recordId: id });
    return next;
  }

  forget(id: Identifier): boolean {
    const removed = this.records.delete(id);
    if (removed) this.sink.emit({ type: 'memory.forgotten', at: this.clock(), recordId: id });
    return removed;
  }

  clear(filter: { scope?: MemoryScope; ownerId?: Identifier; groupId?: Identifier } = {}): number {
    if (filter.scope !== undefined) validScope(filter.scope);
    let removed = 0;
    for (const [id, r] of this.records) {
      if (filter.scope && r.scope !== filter.scope) continue;
      if (filter.ownerId && r.ownerId !== filter.ownerId) continue;
      if (filter.groupId && r.groupId !== filter.groupId) continue;
      this.records.delete(id);
      removed += 1;
    }
    if (removed > 0) this.sink.emit({ type: 'memory.cleared', at: this.clock(), removed });
    return removed;
  }

  /** Deletes records whose expiry has passed. Returns how many were dropped. */
  pruneExpired(at: number = this.clock()): number {
    let removed = 0;
    for (const [id, r] of this.records) {
      if (r.expiresAt !== null && r.expiresAt <= at) {
        this.records.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.sink.emit({ type: 'memory.expired', at, removed });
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

  /**
   * Visibility for multi-scope recall: a record with no owner/group is global
   * (writable from the settings panel without knowing ids) and visible to every
   * matching scope request; a record bound to another owner or group stays hidden.
   */
  private isVisibleForRecall(r: MemoryRecord, req: RecallScopeRequest, ts: number): boolean {
    if (r.scope !== req.scope) return false;
    if (req.ownerId !== undefined && req.ownerId !== null && r.ownerId !== null && r.ownerId !== req.ownerId) return false;
    if (req.groupId !== undefined && req.groupId !== null && r.groupId !== null && r.groupId !== req.groupId) return false;
    if (r.expiresAt !== null && r.expiresAt <= ts) return false;
    return true;
  }

  // Relevance = keyword overlap * importance * exponential time decay.
  score(r: MemoryRecord, queryTokens: string[], ts: number, halfLife: number): number {
    // Tokenising a record's text on every score made a 4-scope recall re-tokenise
    // every candidate record four times per turn. Records are replaced on edit, so
    // the object identity is a safe cache key.
    let recordTokens = this.tokenCache.get(r);
    if (!recordTokens) {
      recordTokens = new Set([...r.keywords.map((k) => k.toLowerCase()), ...tokenize(r.text)]);
      this.tokenCache.set(r, recordTokens);
    }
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
      scopes: [q.scope],
      recordIds: hits.map((h) => h.record.id),
      estimatedTokens: hits.length === 0 ? 0 : estimateTokens(text),
      target,
      targetId,
    };
    // An empty recall injected nothing: recording it showed a phantom
    // "0 records · 1 tokens" entry in the memory pane.
    if (hits.length > 0) {
      this.injections.push(log);
      this.pruneInjections();
      this.sink.emit({ type: 'memory.injected', at: ts, targetId, recordIds: log.recordIds });
    }
    return { text, log, hits };
  }

  /**
   * Retrieves across several scopes under one combined token budget.
   *
   * Earlier requests get priority: they are scored and packed first, and later scopes
   * only spend what remains. A record can only be injected once across all scopes.
   */
  buildInjectionAcross(
    q: MultiScopeRecall,
    target: 'chat' | 'group',
    targetId: Identifier,
  ): { text: string; log: InjectionLog; hits: ScoredRecord[] } {
    const ts = this.clock();
    const budget = Math.max(0, Math.floor(q.maxTokens));
    const seen = new Set<Identifier>();
    const hits: ScoredRecord[] = [];
    const scopesUsed: MemoryScope[] = [];
    let used = 0;
    const requests = Array.isArray(q.requests) ? q.requests : [];
    // The group recall sends the same instruction text for all four scopes; tokenise
    // each distinct query once per call instead of once per scope.
    const queryTokenCache = new Map<string, string[]>();
    // A record belongs to exactly one scope, so bucket the records once instead of
    // scanning all of them for every requested scope (four full passes per turn).
    const recordsByScope = new Map<MemoryScope, MemoryRecord[]>();
    for (const record of this.records.values()) {
      const bucket = recordsByScope.get(record.scope);
      if (bucket) bucket.push(record);
      else recordsByScope.set(record.scope, [record]);
    }

    for (const req of requests) {
      const scopeCap = Math.min(
        Math.max(0, Math.floor(req.policy.maxTokens)),
        Math.max(0, budget - used),
      );
      if (scopeCap <= 0) continue;
      let queryTokens = queryTokenCache.get(req.text);
      if (!queryTokens) {
        queryTokens = tokenize(req.text);
        queryTokenCache.set(req.text, queryTokens);
      }
      const scored: ScoredRecord[] = [];
      for (const r of recordsByScope.get(req.scope) ?? []) {
        if (seen.has(r.id)) continue;
        if (!this.isVisibleForRecall(r, req, ts)) continue;
        const s = this.score(r, queryTokens, ts, req.policy.recencyHalfLifeMs);
        if (s < req.policy.minScore) continue;
        scored.push({ record: r, score: s });
      }
      scored.sort((a, b) => b.score - a.score);
      let scopeUsed = 0;
      for (const item of scored) {
        const cost = estimateTokens(item.record.text);
        if (scopeUsed + cost > scopeCap) continue;
        if (used + cost > budget) continue;
        seen.add(item.record.id);
        hits.push(item);
        scopeUsed += cost;
        used += cost;
        if (!scopesUsed.includes(item.record.scope)) scopesUsed.push(item.record.scope);
      }
    }

    const text = hits.map((h) => `- ${h.record.text}`).join('\n');
    const primaryScope: MemoryScope = requests[0]?.scope ?? 'long-term';
    const log: InjectionLog = {
      id: newId('inj'),
      at: ts,
      scope: primaryScope,
      scopes: scopesUsed.length > 0 ? scopesUsed : [primaryScope],
      recordIds: hits.map((h) => h.record.id),
      estimatedTokens: hits.length === 0 ? 0 : estimateTokens(text),
      target,
      targetId,
    };
    // An empty recall injected nothing: recording it showed a phantom
    // "0 records · 1 tokens" entry in the memory pane.
    if (hits.length > 0) {
      this.injections.push(log);
      this.pruneInjections();
      this.sink.emit({ type: 'memory.injected', at: ts, targetId, recordIds: log.recordIds });
    }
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
