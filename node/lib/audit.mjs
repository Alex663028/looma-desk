// Append-only JSONL audit log for looma-node.
//
// Every tool call and every rejected request lands here with a hash of the
// arguments instead of the arguments themselves: file contents, HA service
// data and schedule arguments can all carry secrets, and the log's job is
// to prove what ran, not to become a second copy of the data. The file
// rotates to a single `.1` sibling at a configured size so a small device
// never fills its disk with logs.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

export function hashArguments(args) {
  return createHash('sha256').update(canonical(args ?? {})).digest('hex');
}

export class AuditLog {
  constructor(dataDir, maxBytes) {
    this.path = join(dataDir, 'audit.jsonl');
    this.maxBytes = maxBytes;
    mkdirSync(dirname(this.path), { recursive: true });
  }

  record(entry) {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
    try {
      if (existsSync(this.path) && statSync(this.path).size + line.length > this.maxBytes) {
        renameSync(this.path, `${this.path}.1`);
      }
      appendFileSync(this.path, line, { mode: 0o600 });
    } catch {
      // Auditing must never take the daemon down; a full disk is reported by
      // system.status instead. The call itself has already been decided.
    }
  }
}
