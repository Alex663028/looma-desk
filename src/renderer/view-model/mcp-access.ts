// Per-agent MCP server grants, as the MCP pane edits them.
//
// Tool access is default-deny (see host-tools.ts): an agent may call a server's
// tools only when its allowed list names that server (`serverId/*`), one of its
// tools, or `*`. The pane toggles whole-server grants, so these helpers translate
// between that one switch and the selector lists, preserving any finer-grained
// entries the person may have set through the API.
import type { Agent, Identifier, ToolSet } from '../../contracts/domain.ts';

/** Whether the agent currently holds a whole-server (or global) grant. */
export function agentHasServerGrant(agent: Agent, serverId: Identifier): boolean {
  const wildcard = `${serverId}/*`;
  if (agent.tools.denied.includes('*') || agent.tools.denied.includes(wildcard)) return false;
  return agent.tools.allowed.includes('*') || agent.tools.allowed.includes(wildcard);
}

/**
 * The ToolSet after granting or revoking one server for one agent.
 *
 * Granting adds `serverId/*` and lifts a whole-server denial. Revoking removes
 * the whole-server grant and any exact `serverId/tool` entries; an agent holding
 * the global `*` grant keeps it, so revoking one server is recorded as a denial
 * of that server instead — denied wins over allowed in the host.
 */
export function withServerGrant(agent: Agent, serverId: Identifier, grant: boolean): ToolSet {
  const wildcard = `${serverId}/*`;
  const allowed = agent.tools.allowed.filter((selector) => selector !== wildcard);
  const denied = agent.tools.denied.filter((selector) => selector !== wildcard);
  if (grant) {
    allowed.push(wildcard);
    return { allowed, denied };
  }
  const kept = allowed.filter((selector) => !selector.startsWith(`${serverId}/`));
  if (kept.includes('*')) denied.push(wildcard);
  return { allowed: kept, denied };
}
