// Audit trail for MCP tool calls.
//
// A tool call is a side effect in the person's name — a file written, a message
// sent, a record deleted — possibly triggered by a model acting on text another
// agent or a tool result supplied. Until now nothing recorded that it happened.
// Every call attempt is logged: who asked (an agent, or the person manually),
// which server and tool, how it ended, and how long it took.
//
// Arguments themselves are never stored: they routinely contain the very secrets
// and personal data the audit exists to protect. A SHA-256 of the canonical
// argument JSON is kept instead, so two calls with identical arguments can be
// recognised as identical without the log becoming a copy of them.
import { createHash } from 'node:crypto';
import type { ToolCallAuditRecord } from '../../contracts/domain.ts';
import { newId, now } from '../util.ts';

/** Rows kept in memory and in the live table; oldest drop first. */
export const MAX_TOOL_AUDIT_RECORDS = 5_000;

export interface ToolCallAuditInput {
  actor: string;
  serverId: string;
  tool: string;
  outcome: ToolCallAuditRecord['outcome'];
  durationMs: number;
  args: unknown;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function hashToolArgs(args: unknown): string {
  let text: string;
  try {
    text = canonicalJson(args ?? {});
  } catch {
    text = '{}';
  }
  return createHash('sha256').update(text).digest('hex');
}

export class ToolCallAuditLog {
  private records: ToolCallAuditRecord[] = [];
  private readonly clock: () => number;
  private readonly maxRecords: number;

  constructor(config: { clock?: () => number; maxRecords?: number } = {}) {
    this.clock = config.clock ?? now;
    this.maxRecords = config.maxRecords ?? MAX_TOOL_AUDIT_RECORDS;
  }

  record(input: ToolCallAuditInput): ToolCallAuditRecord {
    const row: ToolCallAuditRecord = {
      id: newId('tool-audit'),
      at: this.clock(),
      actor: input.actor.slice(0, 128),
      serverId: input.serverId.slice(0, 128),
      tool: input.tool.slice(0, 256),
      outcome: input.outcome,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      argsSha256: hashToolArgs(input.args),
    };
    this.records.push(row);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
    return row;
  }

  /** Newest first, capped for display. */
  list(limit = 100): ToolCallAuditRecord[] {
    return [...this.records].reverse().slice(0, Math.max(0, limit));
  }

  /** Oldest first, for persistence. */
  export(): ToolCallAuditRecord[] {
    return [...this.records];
  }

  restore(rows: readonly unknown[]): number {
    const valid: ToolCallAuditRecord[] = [];
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as Partial<ToolCallAuditRecord>;
      if (typeof r.id !== 'string' || typeof r.at !== 'number') continue;
      if (typeof r.actor !== 'string' || typeof r.serverId !== 'string' || typeof r.tool !== 'string') continue;
      if (r.outcome !== 'ok' && r.outcome !== 'error' && r.outcome !== 'denied' && r.outcome !== 'cancelled' && r.outcome !== 'approval-denied') continue;
      valid.push({
        id: r.id,
        at: r.at,
        actor: r.actor,
        serverId: r.serverId,
        tool: r.tool,
        outcome: r.outcome,
        durationMs: typeof r.durationMs === 'number' ? r.durationMs : 0,
        argsSha256: typeof r.argsSha256 === 'string' ? r.argsSha256 : '',
      });
    }
    this.records = valid.slice(-this.maxRecords);
    return this.records.length;
  }
}
