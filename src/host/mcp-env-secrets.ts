// MCP manifest env values at rest.
//
// A manifest env routinely holds an API key. It used to sit in the SQLite row as
// plaintext, readable by anything that could read the database file, while the
// provider keys beside it were sealed by the OS keystore. Env values now live in
// the same credential store as provider keys, under `mcp-env:<serverId>:<KEY>`
// refs; the database row keeps only the variable names.
//
// This only happens when the credential store actually persists. With a
// memory-only store (a headless dev run that never configured one), moving env
// there would silently lose it on restart, so the row keeps the values exactly
// as before — the same visible tradeoff the credential store itself makes.
import type { McpServerRecord } from '../contracts/domain.ts';
import type { CredentialStore } from '../core/models/types.ts';

const REF_PREFIX = 'mcp-env:';

export function mcpEnvRef(serverId: string, key: string): string {
  return `${REF_PREFIX}${serverId}:${key}`;
}

/** The row shape written to SQLite: env names only, values in the credential store. */
export interface StoredMcpServerRecord extends Omit<McpServerRecord, 'env'> {
  env: Record<string, string>;
  envKeys?: string[];
}

/**
 * Prepares records for the database, moving env values into the credential
 * store and pruning refs for servers/keys that no longer exist.
 */
export function sealMcpEnv(
  records: McpServerRecord[],
  credentials: CredentialStore,
): StoredMcpServerRecord[] {
  if (!credentials.persistent) return records;
  const live = new Set<string>();
  const stored = records.map((record) => {
    const envKeys = Object.keys(record.env).sort();
    for (const key of envKeys) {
      const ref = mcpEnvRef(record.serverId, key);
      live.add(ref);
      // JSON-encoded so empty and whitespace-bearing values survive a store
      // that trims and refuses empty secrets.
      credentials.set(ref, JSON.stringify(record.env[key] ?? ''));
    }
    return { ...record, env: {}, envKeys };
  });
  for (const ref of credentials.list()) {
    if (ref.startsWith(REF_PREFIX) && !live.has(ref)) credentials.remove(ref);
  }
  return stored;
}

/**
 * Restores env values from the credential store into stored rows. Legacy rows
 * that still carry plaintext env pass through untouched; the next save seals
 * them. A missing ref (keystore lost, file rotated away) drops that variable
 * and says so, rather than failing the whole restore.
 */
export function unsealMcpEnv(
  rows: StoredMcpServerRecord[],
  credentials: CredentialStore,
  log: (step: string, detail?: string) => void,
): McpServerRecord[] {
  return rows.map((row) => {
    if (!row.envKeys || row.envKeys.length === 0) return row;
    const env: Record<string, string> = { ...(row.env ?? {}) };
    for (const key of row.envKeys) {
      const sealed = credentials.get(mcpEnvRef(row.serverId, key));
      if (sealed === null) {
        log('mcp env missing', `${row.serverId}: ${key} is not in the credential store`);
        continue;
      }
      try {
        const value: unknown = JSON.parse(sealed);
        env[key] = typeof value === 'string' ? value : sealed;
      } catch {
        env[key] = sealed;
      }
    }
    const { envKeys: _envKeys, ...rest } = row;
    return { ...rest, env };
  });
}
