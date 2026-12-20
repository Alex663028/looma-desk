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
 * Audit rows one log keeps in memory and in the live SQLite table.
 *
 * Every remote request appends one, and the whole table is written to SQLite on each
 * save, so an unbounded log grew both memory and disk for the life of the process.
 * The cap is high enough that the UI's "latest 50" stays meaningful. Older rows leave
 * through the retention hook below instead of disappearing with the splice.
 */
export const MAX_AUDIT_RECORDS = 5_000;

/** Default age after which audit rows rotate out of the live log (90 days). */
export const MAX_AUDIT_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export type AuditRotationReason = 'capacity' | 'expired';

/** Called with the rows a rotation dropped, oldest first, so they can be archived. */
export type AuditRotationHandler = (records: AuditRecord[], reason: AuditRotationReason) => void;

export interface AuditLogOptions {
  maxRecords?: number;
  maxAgeMs?: number;
  onRotate?: AuditRotationHandler;
  /** Receives archive failures; a broken archive must never fail an audited request. */
  onRotateError?: (error: unknown, reason: AuditRotationReason) => void;
}

/**
 * Strips control characters from free-form audit text while keeping it readable.
 * Labels and reasons may originate from remote devices; a newline or terminal
 * escape in a detail field could otherwise forge or corrupt a log line.
 */
function cleanDetail(value: string): string {
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 512);
}

/**
 * Audit targets come from request-controlled channel names on malformed remote
 * calls. Bound them in the log itself so one valid session cannot turn a 256 KiB
 * request into gigabytes of retained audit strings.
 */
function cleanTarget(value: string): string {
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 160);
}

export class AuditLog {
  records: AuditRecord[] = [];
  clock: () => number;
  readonly maxRecords: number;
  readonly maxAgeMs: number;
  /** Rows dropped by capacity or age in this process, including failed archives. */
  rotated = 0;
  /** Archive failures since start; non-zero means some dropped rows were not written. */
  archiveFailures = 0;
  lastArchiveError: string | null = null;
  private onRotate?: AuditRotationHandler;
  private onRotateError?: (error: unknown, reason: AuditRotationReason) => void;

  constructor(clock: () => number = () => Date.now(), options: AuditLogOptions = {}) {
    this.clock = clock;
    const maxRecords = options.maxRecords ?? MAX_AUDIT_RECORDS;
    const maxAgeMs = options.maxAgeMs ?? MAX_AUDIT_AGE_MS;
    if (!Number.isInteger(maxRecords) || maxRecords < 1) {
      throw new RangeError('maxRecords must be a positive integer');
    }
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 1) {
      throw new RangeError('maxAgeMs must be a positive finite number');
    }
    this.maxRecords = maxRecords;
    this.maxAgeMs = maxAgeMs;
    this.onRotate = options.onRotate;
    this.onRotateError = options.onRotateError;
  }

  append(input: AuditInput): AuditRecord {
    const at = this.clock();
    const record: AuditRecord = {
      id: newId('audit'),
      at,
      deviceId: input.deviceId,
      capability: input.capability,
      target: cleanTarget(input.target),
      outcome: input.outcome,
      detail: cleanDetail(input.detail),
    };
    this.records.push(record);
    this.prune(at);
    return record;
  }

  /**
   * Drops expired rows and rows over capacity, handing each group to the rotation
   * hook exactly once. Returns how many rows left the live log.
   */
  prune(now: number = this.clock()): number {
    let rotated = 0;
    const cutoff = now - this.maxAgeMs;
    const expired: AuditRecord[] = [];
    if (this.records.some((r) => r.at < cutoff)) {
      const kept: AuditRecord[] = [];
      for (const record of this.records) {
        if (record.at < cutoff) expired.push(record);
        else kept.push(record);
      }
      this.records = kept;
    }
    if (expired.length > 0) {
      rotated += expired.length;
      this.rotate(expired, 'expired');
    }
    const overflow = this.records.length - this.maxRecords;
    if (overflow > 0) {
      const dropped = this.records.splice(0, overflow);
      rotated += dropped.length;
      this.rotate(dropped, 'capacity');
    }
    return rotated;
  }

  private rotate(records: AuditRecord[], reason: AuditRotationReason): void {
    this.rotated += records.length;
    if (!this.onRotate) return;
    try {
      this.onRotate(records, reason);
    } catch (error) {
      this.archiveFailures += 1;
      this.lastArchiveError = error instanceof Error ? error.message : String(error);
      try {
        this.onRotateError?.(error, reason);
      } catch {
        // An error reporter that fails must not break the request path either.
      }
    }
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
    const index = this.records.findIndex((r) => r.id === id);
    if (index < 0) return;
    const record = this.records[index]!;
    // Replace rather than mutate in place: persistence uses object identity to
    // skip re-serialising unchanged rows, so an in-place edit could be missed.
    this.records[index] = {
      ...record,
      ...(changes.outcome !== undefined ? { outcome: changes.outcome } : {}),
      ...(changes.detail !== undefined ? { detail: cleanDetail(changes.detail) } : {}),
    };
  }

  restore(records: AuditRecord[]): void {
    // Apply the same age/capacity policy as append so an oversized or stale legacy
    // table rotates its overflow to the archive instead of silently dropping it.
    this.records = [...records];
    this.prune();
  }
}
