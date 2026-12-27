// Probing an MCP endpoint before installing it: the add-node wizard's test button.
//
// The manifest is validated exactly as an install would be, then tools/list runs
// against the endpoint without recording anything. A failure comes back as data
// classified by kind, because "token wrong" and "nothing listening there" need
// different fixes and the interface should say which. Header values are scrubbed
// from any detail text: a server that echoes the Authorization header back in an
// error body must not get it displayed or logged.
import type { McpProbeResult } from '../../contracts/domain.ts';
import { listMcpTools, McpError, type McpClientConfig } from './client.ts';
import { parseMcpManifest } from './manifest.ts';

function scrub(detail: string, secrets: string[]): string {
  let out = detail;
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join('…');
    const bearer = secret.replace(/^Bearer\s+/i, '');
    if (bearer.length >= 8 && bearer !== secret) out = out.split(bearer).join('…');
  }
  return out.slice(0, 300);
}

export function classifyProbeError(
  error: unknown,
  secrets: string[] = [],
): Extract<McpProbeResult, { ok: false }> {
  const message = error instanceof Error ? error.message : String(error);
  const detail = scrub(message, secrets);
  if (error instanceof McpError) {
    if (error.code === 'timeout') return { ok: false, kind: 'timeout', detail };
    if (error.code === 'unreachable') return { ok: false, kind: 'unreachable', detail };
    if (error.code === 'configuration') return { ok: false, kind: 'configuration', detail };
    if (/\bHTTP (401|403)\b/.test(message)) return { ok: false, kind: 'unauthorized', detail };
    return { ok: false, kind: 'server', detail };
  }
  // Manifest validation errors are configuration problems the person can fix.
  return { ok: false, kind: 'configuration', detail };
}

export async function probeMcpEndpoint(
  raw: unknown,
  config: McpClientConfig = {},
): Promise<McpProbeResult> {
  let secrets: string[] = [];
  try {
    const manifest = parseMcpManifest(raw);
    if (manifest.transport !== 'http') {
      return {
        ok: false,
        kind: 'configuration',
        detail: 'only an http endpoint can be probed before install',
      };
    }
    secrets = Object.values(manifest.headers ?? {});
    const tools = await listMcpTools(manifest, config);
    const groups = [...new Set(tools.map((tool) => {
      const dot = tool.name.indexOf('.');
      return dot > 0 ? tool.name.slice(0, dot) : tool.name;
    }))].sort();
    return { ok: true, toolCount: tools.length, groups };
  } catch (e) {
    return classifyProbeError(e, secrets);
  }
}
