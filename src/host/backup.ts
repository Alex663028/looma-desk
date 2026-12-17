// Backup archive assembly.
//
// A pure function over what the host already holds, so the rules about what may and
// may not leave the machine are testable instead of being buried in a switch case.
//
// The hard rule: an export NEVER contains a secret. Not an API key, not the file that
// seals the keystore, not a provider header value, which the registry documents as
// possibly being a literal token rather than a reference.

import type {
  Agent, Group, Message, Skill, MemoryRecord, AuditRecord, TrustedDevice, UsageEntry, Identifier,
  InjectionLog,
} from '../contracts/domain.ts';
import type { ProviderConfig, ModelInfo } from '../core/models/types.ts';

export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_SCHEMA = `looma-desk/backup@${BACKUP_SCHEMA_VERSION}`;

export class BackupError extends Error {}

export interface BackupInput {
  appName: string;
  appVersion: string;
  /** clock reading, injected so the archive's timestamp is not implicitly "now" */
  at: number;
  agents: Agent[];
  groups: Group[];
  messages: Record<Identifier, Message[]>;
  skills: Skill[];
  memories: MemoryRecord[];
  injections: InjectionLog[];
  audits: AuditRecord[];
  devices: TrustedDevice[];
  usage: Record<string, UsageEntry>;
  ledgerHardStops: string[];
  providers: ProviderConfig[];
  models: ModelInfo[];
  bindings: Record<Identifier, { providerId: Identifier; model: string }>;
}

export interface BackupArchive {
  schema: string;
  generatedAt: number;
  app: { name: string; version: string };
  /** row counts, so a person can see the export is not empty before trusting it */
  counts: Record<string, number>;
  /** what was deliberately left out of the file, in words */
  redactions: string[];
  data: {
    agents: Agent[];
    groups: Group[];
    messages: Record<Identifier, Message[]>;
    skills: Skill[];
    memories: MemoryRecord[];
    injections: InjectionLog[];
    audits: AuditRecord[];
    devices: TrustedDevice[];
    usage: Record<string, UsageEntry>;
    ledgerHardStops: string[];
    providers: BackupProvider[];
    models: ModelInfo[];
    bindings: Record<Identifier, { providerId: Identifier; model: string }>;
  };
}

/** A provider with everything that could carry a secret already removed. */
export interface BackupProvider {
  id: Identifier;
  label: string;
  protocol: string;
  baseUrl: string;
  local: boolean;
  /** the NAME of the credential, never its value; null when the provider needs none */
  credentialRef: string | null;
  timeoutMs: number;
}

export const MODULE_NAME = 'looma-desk';

/**
 * Drops any `user:password@` part from a URL.
 *
 * A provider base URL is allowed to carry credentials inline for gateways that work
 * that way, and those would otherwise travel into the backup verbatim.
 */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      return url.toString().replace(/\/$/, '');
    }
    return raw;
  } catch {
    // Not a parseable URL; keep it as-is rather than losing the provider entirely.
    return raw;
  }
}

/**
 * Copies a provider without its header map.
 *
 * The registry documents header values as "secret refs or literals", so the map
 * cannot be exported as-is. The #1 way a real backup leaks a key is a convenience
 * field like this one, and a backup is exactly the artifact that gets copied to a
 * USB stick.
 */
export function backupProvider(provider: ProviderConfig): BackupProvider {
  return {
    id: provider.id,
    label: provider.label,
    protocol: provider.protocol,
    baseUrl: redactUrl(provider.baseUrl),
    local: provider.local,
    credentialRef: provider.credentialRef,
    timeoutMs: provider.timeoutMs,
  };
}

export function buildBackup(input: BackupInput): BackupArchive {
  const providers = input.providers.map(backupProvider);
  const hadHeaders = input.providers.some((p) => Object.keys(p.headers).length > 0);
  const hadUserinfo = input.providers.some((p) => redactUrl(p.baseUrl) !== p.baseUrl);

  const redactions = ['API keys and the keystore file (never read by the host for this)'];
  if (hadHeaders) redactions.push('provider header values (may hold a literal token)');
  if (hadUserinfo) redactions.push('credentials embedded in provider URLs');

  const data: BackupArchive['data'] = {
    agents: [...input.agents],
    groups: [...input.groups],
    messages: input.messages,
    skills: [...input.skills],
    memories: [...input.memories],
    injections: [...input.injections],
    audits: [...input.audits],
    devices: [...input.devices],
    usage: input.usage,
    ledgerHardStops: [...input.ledgerHardStops],
    providers,
    models: [...input.models],
    bindings: input.bindings,
  };

  const counts: Record<string, number> = {
    agents: data.agents.length,
    groups: data.groups.length,
    messages: Object.values(data.messages).reduce((n, list) => n + list.length, 0),
    skills: data.skills.length,
    memories: data.memories.length,
    injections: data.injections.length,
    audits: data.audits.length,
    devices: data.devices.length,
    providers: data.providers.length,
    models: data.models.length,
  };

  return {
    schema: BACKUP_SCHEMA,
    generatedAt: input.at,
    app: { name: input.appName, version: input.appVersion },
    counts,
    redactions,
    data,
  };
}

/** `looma-desk-backup-20260101-120000.json` — sortable, and safe on every filesystem. */
export function backupFilename(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${MODULE_NAME}-backup-${stamp}.json`;
}

/**
 * Returns `filename`, or the first free `…-2.json`, `…-3.json` when it is taken.
 *
 * The name has one-second resolution, so pressing export twice in a second would
 * otherwise replace the first file. Two backups are the same data in that case, but
 * silently overwriting a backup is exactly the class of surprise a backup is meant to
 * prevent, and the caller cannot tell from the confirmation message.
 */
export function uniqueBackupName(filename: string, taken: (name: string) => boolean): string {
  if (!taken(filename)) return filename;
  const base = filename.replace(/\.json$/, '');
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}.json`;
    if (!taken(candidate)) return candidate;
  }
  return `${base}-${Date.now()}.json`;
}

/**
 * True when the archive holds nothing worth writing to disk.
 *
 * Reported as "nothing to export" rather than saving an empty file, because a file
 * that looks like a backup but restores nothing is worse than no file.
 */
export function isEmptyBackup(archive: BackupArchive): boolean {
  return archive.counts['agents'] === 0
    && archive.counts['groups'] === 0
    && archive.counts['messages'] === 0
    && archive.counts['memories'] === 0
    && archive.counts['skills'] === 0
    && archive.counts['providers'] === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates an archive before anything tries to restore it.
 *
 * The schema carries its version so a file from a newer build is refused by name
 * rather than half-read: missing collections would silently restore as empty. Older
 * schemas belong here as explicit migrations; there is only version 1 today.
 */
export function parseBackupArchive(raw: unknown): BackupArchive {
  if (!isRecord(raw)) throw new BackupError('backup must be a JSON object');
  const schema = raw['schema'];
  if (typeof schema !== 'string') throw new BackupError('backup has no schema');
  const match = /^looma-desk\/backup@(\d+)$/.exec(schema);
  if (!match) throw new BackupError(`unsupported backup schema ${JSON.stringify(schema)}`);
  const version = Number(match[1]);
  if (version > BACKUP_SCHEMA_VERSION) {
    throw new BackupError(`backup schema ${schema} is newer than this app supports (${BACKUP_SCHEMA})`);
  }
  if (version !== BACKUP_SCHEMA_VERSION) {
    throw new BackupError(`backup schema ${schema} is not supported`);
  }
  const data = raw['data'];
  if (!isRecord(data)) throw new BackupError('backup has no data object');
  for (const key of ['agents', 'groups', 'skills', 'memories', 'injections', 'audits', 'devices', 'providers', 'models']) {
    if (!Array.isArray(data[key])) throw new BackupError(`backup data.${key} must be an array`);
  }
  for (const key of ['messages', 'usage', 'bindings']) {
    if (!isRecord(data[key])) throw new BackupError(`backup data.${key} must be an object`);
  }
  if (!Array.isArray(data['ledgerHardStops'])) throw new BackupError('backup data.ledgerHardStops must be an array');
  if (!Array.isArray(raw['redactions'])) throw new BackupError('backup redactions must be an array');
  if (!isRecord(raw['counts'])) throw new BackupError('backup counts must be an object');
  return raw as unknown as BackupArchive;
}
