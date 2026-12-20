// Provider session handles, one per (group, agent).
//
// Compacting a transcript throws information away; continuing a provider session
// keeps it. An adapter that can resume returns an opaque handle, and this store
// holds it so the next turn — or the next launch — continues the same conversation
// instead of rebuilding it from the window.
//
// Nothing here parses a handle: its meaning belongs to the adapter that issued it.
import type { AgentSessionRef, Identifier } from '../../contracts/domain.ts';
import { now } from '../util.ts';

export class SessionRefError extends Error {}

/** Upper bound on a stored handle: a runaway adapter must not fill the database. */
const MAX_REF_LENGTH = 512;

function keyOf(groupId: Identifier, agentId: Identifier): string {
  return `${groupId}::${agentId}`;
}

export class SessionRefStore {
  private refs = new Map<string, AgentSessionRef>();
  private clock: () => number;

  constructor(clock: () => number = now) {
    this.clock = clock;
  }

  get(groupId: Identifier, agentId: Identifier): AgentSessionRef | null {
    const found = this.refs.get(keyOf(groupId, agentId));
    return found ? { ...found } : null;
  }

  /**
   * Records the handle a reply carried.
   *
   * An empty or oversized handle is refused rather than stored: a blank ref would
   * make every later turn claim it could resume, and an unbounded one is a way to
   * grow the database from inside a provider response.
   */
  set(input: {
    groupId: Identifier; agentId: Identifier; ref: string; messageId: Identifier; adapterId?: string;
  }): AgentSessionRef {
    const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
    if (!ref) throw new SessionRefError('A session ref cannot be empty');
    if (ref.length > MAX_REF_LENGTH) throw new SessionRefError('A session ref is too long to store');
    const record: AgentSessionRef = {
      groupId: input.groupId,
      agentId: input.agentId,
      ...(typeof input.adapterId === 'string' && input.adapterId ? { adapterId: input.adapterId } : {}),
      ref,
      messageId: input.messageId,
      updatedAt: this.clock(),
    };
    this.refs.set(keyOf(input.groupId, input.agentId), record);
    return { ...record };
  }

  clear(groupId: Identifier, agentId: Identifier): boolean {
    return this.refs.delete(keyOf(groupId, agentId));
  }

  /** Drops every handle for a group; used when its transcript is replaced. */
  clearGroup(groupId: Identifier): number {
    let removed = 0;
    for (const [key, record] of this.refs) {
      if (record.groupId !== groupId) continue;
      this.refs.delete(key);
      removed += 1;
    }
    return removed;
  }

  list(groupId?: Identifier): AgentSessionRef[] {
    const all = [...this.refs.values()];
    const filtered = groupId === undefined ? all : all.filter((r) => r.groupId === groupId);
    return filtered.sort((a, b) => a.groupId.localeCompare(b.groupId) || a.agentId.localeCompare(b.agentId));
  }

  export(): AgentSessionRef[] {
    return this.list();
  }

  /** Rehydrates persisted rows; anything malformed is dropped, never trusted. */
  restore(rows: AgentSessionRef[]): number {
    this.refs.clear();
    let restored = 0;
    for (const row of rows) {
      if (!row || typeof row.groupId !== 'string' || typeof row.agentId !== 'string') continue;
      if (typeof row.ref !== 'string' || !row.ref.trim() || row.ref.length > MAX_REF_LENGTH) continue;
      if (typeof row.messageId !== 'string' || !row.messageId) continue;
      this.refs.set(keyOf(row.groupId, row.agentId), {
        groupId: row.groupId,
        agentId: row.agentId,
        ...(typeof row.adapterId === 'string' && row.adapterId ? { adapterId: row.adapterId } : {}),
        ref: row.ref,
        messageId: row.messageId,
        updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : this.clock(),
      });
      restored += 1;
    }
    return restored;
  }
}
