import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AuditRecord } from '../../contracts/domain.ts';

/** Default size at which the active archive file rotates (1 MiB). */
export const DEFAULT_AUDIT_ARCHIVE_MAX_BYTES = 1_048_576;

/** Default number of archive files kept, including the active one. */
export const DEFAULT_AUDIT_ARCHIVE_MAX_FILES = 5;

export interface AuditArchiveOptions {
  /** Active JSONL file; rotated files are named `<filePath>.1`, `.2`, … */
  filePath: string;
  maxBytes?: number;
  /** Total files kept: the active file plus up to maxFiles - 1 rotated ones. */
  maxFiles?: number;
}

/**
 * Append-only JSONL archive for audit rows that rotate out of the live log.
 *
 * The archive is deliberately plain: one JSON object per line, oldest record first,
 * so a person can read or ship it with ordinary tools. Rotation is size-based and
 * bounded (`maxFiles` including the active file); an old file is deleted only after
 * the newer ones have shifted, so a crash cannot lose the active file before its
 * replacement exists. Writes are synchronous: the rows being archived are already
 * leaving memory, and a failed write is surfaced to the caller.
 */
export class AuditArchive {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;

  constructor(options: AuditArchiveOptions) {
    const filePath = options?.filePath;
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new RangeError('audit archive filePath is required');
    }
    const maxBytes = options.maxBytes ?? DEFAULT_AUDIT_ARCHIVE_MAX_BYTES;
    const maxFiles = options.maxFiles ?? DEFAULT_AUDIT_ARCHIVE_MAX_FILES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError('maxBytes must be a positive integer');
    }
    if (!Number.isInteger(maxFiles) || maxFiles < 1) {
      throw new RangeError('maxFiles must be a positive integer');
    }
    this.filePath = filePath;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
  }

  /** Appends rows as JSONL, rotating before a line would push the active file past maxBytes. */
  append(records: AuditRecord[]): void {
    if (records.length === 0) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    for (const record of records) {
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, 'utf8');
      const current = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
      if (current > 0 && current + bytes > this.maxBytes) this.rotate();
      appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
    }
  }

  /** Existing archive files, active first then rotated newest to oldest. */
  files(): string[] {
    const result: string[] = [];
    if (existsSync(this.filePath)) result.push(this.filePath);
    for (let index = 1; index < this.maxFiles; index += 1) {
      const rotated = `${this.filePath}.${index}`;
      if (existsSync(rotated)) result.push(rotated);
    }
    return result;
  }

  /** Rotates the active file out and drops the oldest file beyond maxFiles. */
  private rotate(): void {
    if (!existsSync(this.filePath)) return;
    if (this.maxFiles === 1) {
      rmSync(this.filePath, { force: true });
      return;
    }
    const oldest = `${this.filePath}.${this.maxFiles - 1}`;
    rmSync(oldest, { force: true });
    for (let index = this.maxFiles - 2; index >= 1; index -= 1) {
      const source = `${this.filePath}.${index}`;
      if (!existsSync(source)) continue;
      renameSync(source, `${this.filePath}.${index + 1}`);
    }
    renameSync(this.filePath, `${this.filePath}.1`);
  }
}
