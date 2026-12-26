// MCP manifest env and header values at rest.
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
const HEADER_REF_PREFIX = 'mcp-header:';

export function mcpEnvRef(serverId: string, key: string): string {
  return `${REF_PREFIX}${serverId}:${key}`;
}

/** The row shape written to SQLite: secret names only, values in the credential store. */
export interface StoredMcpServerRecord extends Omit<McpServerRecord, 'env' | 'headers'> {
  env: Record<string, string>;
  envKeys?: string[];
  headers: Record<string, string>;
  headerKeys?: string[];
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
    // Header values (an Authorization token for a remote node) are credentials
    // of exactly the same kind, so they seal under their own ref prefix.
    const headerKeys = Object.keys(record.headers).sort();
    for (const key of headerKeys) {
      const ref = `${HEADER_REF_PREFIX}${record.serverId}:${key}`;
      live.add(ref);
      credentials.set(ref, JSON.stringify(record.headers[key] ?? ''));
    }
    return { ...record, env: {}, envKeys, headers: {}, headerKeys };
  });
  for (const ref of credentials.list()) {
    if ((ref.startsWith(REF_PREFIX) || ref.startsWith(HEADER_REF_PREFIX)) && !live.has(ref)) {
      credentials.remove(ref);
    }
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
    const hasEnvKeys = Boolean(row.envKeys && row.envKeys.length > 0);
    const hasHeaderKeys = Boolean(row.headerKeys && row.headerKeys.length > 0);
    if (!hasEnvKeys && !hasHeaderKeys) {
      // Legacy rows predate the http transport; give them the fields restore
      // revalidation expects instead of failing on a missing headers object.
      return { ...row, headers: row.headers ?? {} };
    }
    const unseal = (
      keys: string[] | undefined,
      current: Record<string, string> | undefined,
      refFor: (key: string) => string,
      kind: string,
    ): Record<string, string> => {
      const out: Record<string, string> = { ...(current ?? {}) };
      for (const key of keys ?? []) {
        const sealed = credentials.get(refFor(key));
        if (sealed === null) {
          log(`mcp ${kind} missing`, `${row.serverId}: ${key} is not in the credential store`);
          continue;
        }
        try {
          const value: unknown = JSON.parse(sealed);
          out[key] = typeof value === 'string' ? value : sealed;
        } catch {
          out[key] = sealed;
        }
      }
      return out;
    };
    const env = unseal(row.envKeys, row.env, (key) => mcpEnvRef(row.serverId, key), 'env');
    const headers = unseal(
      row.headerKeys, row.headers,
      (key) => `${HEADER_REF_PREFIX}${row.serverId}:${key}`, 'header',
    );
    const { envKeys: _envKeys, headerKeys: _headerKeys, ...rest } = row;
    return { ...rest, env, headers };
  });
}
