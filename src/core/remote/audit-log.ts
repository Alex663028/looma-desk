import type { AuditCapability, AuditRecord, Identifier } from '../../contracts/domain.ts';
import { newId } from '../util.ts';

export interface AuditInput {
  deviceId: Identifier;
  capability: AuditCapability;
  target: string;
  outcome: 'allowed' | 'denied';
  detail: string;
}

export interface AuditQuery {
  deviceId?: Identifier;
  capability?: AuditCapability;
  outcome?: 'allowed' | 'denied';
  since?: number;
}

/**
 * Audit rows one log keeps.
 *
 * Every remote request appends one, and the whole table is written to SQLite on each
 * save, so an unbounded log grew both memory and disk for the life of the process.
 * The cap is high enough that the UI's "latest 50" stays meaningful.
 */
export const MAX_AUDIT_RECORDS = 5_000;

export class AuditLog {
  records: AuditRecord[] = [];
  clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  append(input: AuditInput): AuditRecord {
    const record: AuditRecord = {
      id: newId('audit'),
      at: this.clock(),
      deviceId: input.deviceId,
      capability: input.capability,
      target: input.target,
      outcome: input.outcome,
      detail: input.detail,
    };
    this.records.push(record);
    if (this.records.length > MAX_AUDIT_RECORDS) {
      this.records.splice(0, this.records.length - MAX_AUDIT_RECORDS);
    }
    return record;
  }

  query(q: AuditQuery = {}): AuditRecord[] {
    return this.records.filter((r) => {
      if (q.deviceId && r.deviceId !== q.deviceId) return false;
      if (q.capability && r.capability !== q.capability) return false;
      if (q.outcome && r.outcome !== q.outcome) return false;
      if (q.since !== undefined && r.at < q.since) return false;
      return true;
    });
  }

  export(): AuditRecord[] {
    return [...this.records];
  }

  /** Correct an authorization row when the authorized dispatch itself fails. */
  update(id: Identifier, changes: Partial<Pick<AuditRecord, 'outcome' | 'detail'>>): void {
    const record = this.records.find((r) => r.id === id);
    if (!record) return;
    if (changes.outcome !== undefined) record.outcome = changes.outcome;
    if (changes.detail !== undefined) record.detail = changes.detail;
  }

  restore(records: AuditRecord[]): void {
    this.records = records.slice(-MAX_AUDIT_RECORDS);
  }
}
