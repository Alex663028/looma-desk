// Pure helpers for the "add looma-node" wizard: address normalisation, id/name
// derivation and manifest building. Kept out of the panel so the rules are unit
// tested without rendering anything. The token only ever lands in the manifest's
// headers, which the host seals like env values; nothing here logs or stores it.

export const NODE_DEFAULT_PORT = 8765;
export const NODE_DEFAULT_PATH = '/mcp';

export interface NormalizedNodeAddress {
  url: string;
  host: string;
}

/**
 * Turns what a person types ("192.168.3.200", "nas.local:9000",
 * "https://node.example.com/mcp") into the endpoint URL looma-node serves.
 * A bare host gains http://, the default port and /mcp; an explicit scheme,
 * port or path is respected. Returns null for anything that is not a plausible
 * http(s) address, including URLs carrying credentials.
 */
export function normalizeNodeAddress(raw: string): NormalizedNodeAddress | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  if (!url.port && url.protocol === 'http:') url.port = String(NODE_DEFAULT_PORT);
  if (url.pathname === '' || url.pathname === '/') url.pathname = NODE_DEFAULT_PATH;
  url.search = '';
  url.hash = '';
  return { url: url.toString(), host: url.hostname };
}

/** "192.168.3.200" -> "node.192-168-3-200"; "nas.local" -> "node.nas-local". */
export function deriveNodeId(host: string): string {
  const slug = host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug ? `node.${slug}` : 'node.home';
}

export function deriveNodeName(host: string): string {
  return `looma-node@${host}`;
}

export interface NodeManifestInput {
  address: string;
  token: string;
  id?: string;
  name?: string;
}

/**
 * Builds the http manifest document the install/probe channels accept, or null
 * when the address or token is unusable. The probe timeout is short on purpose:
 * a wizard test should fail in seconds, not half a minute.
 */
export function buildNodeManifest(input: NodeManifestInput): string | null {
  const normalized = normalizeNodeAddress(input.address);
  const token = input.token.trim();
  if (!normalized || !token) return null;
  return JSON.stringify({
    id: input.id?.trim() || deriveNodeId(normalized.host),
    name: input.name?.trim() || deriveNodeName(normalized.host),
    transport: 'http',
    url: normalized.url,
    headers: { authorization: `Bearer ${token}` },
    timeoutMs: 8000,
  });
}

/** Tool groups from tool names: "system.status" -> "system". */
export function toolGroups(names: string[]): string[] {
  const groups = new Set<string>();
  for (const name of names) {
    const dot = name.indexOf('.');
    groups.add(dot > 0 ? name.slice(0, dot) : name);
  }
  return [...groups].sort();
}
