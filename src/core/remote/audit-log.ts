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

  restore(records: AuditRecord[]): void {
    this.records = [...records];
  }
}
