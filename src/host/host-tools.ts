// MCP tool exposure for agents. The model sees sanitized, unique names and the
// host keeps the reverse route; allow/deny sets are enforced both when tools are
// advertised and again when one is called.
//
// Access is default-deny: an agent whose allowed list is empty gets no MCP tools
// at all. (Empty used to mean "everything", which handed every enabled server's
// tools to every agent — including write and delete tools a prompt injection
// could then reach.) A selector in either list may be an exact reference
// (`serverId/tool`), a bare tool name, the exposed model-visible name, a whole
// server (`serverId/*`), or `*` for every tool on every server. Denied wins over
// allowed, so `*` plus a denied `serverId/*` means "everything except that one".
import type { Identifier, McpToolAnnotations } from '../contracts/domain.ts';
import { toolNameLooksWrite, toolNeedsApproval } from '../core/mcp/tool-approvals.ts';
import type { AgentRoster } from '../core/roster/agent-roster.ts';
import type { McpRegistry } from '../core/mcp/registry.ts';
import type { ChatToolCall, ChatToolDefinition } from '../core/models/types.ts';
import { HostError } from './host-error.ts';

export interface McpToolRoute {
  serverId: Identifier;
  tool: string;
  annotations?: McpToolAnnotations | null;
  /** the person named this tool in the server's local trustedReadOnlyTools */
  trustedReadOnly?: boolean;
}

export interface ToolExposureContext {
  mcp: McpRegistry;
  roster: AgentRoster;
  routes: Map<string, McpToolRoute>;
  recordError: (message: string) => void;
  /** Records every tool call attempt, denied ones included. */
  auditToolCall?: (input: {
    actor: string;
    serverId: string;
    tool: string;
    outcome: 'ok' | 'error' | 'denied' | 'cancelled' | 'approval-denied';
    durationMs: number;
    args: unknown;
  }) => void;
  /**
   * Asks the person before a destructive call runs. Absent means no approval
   * channel exists, which refuses destructive calls rather than waving them.
   */
  approveToolCall?: (input: {
    agentId: string;
    serverId: string;
    tool: string;
    args: unknown;
    destructive: boolean;
    openWorld: boolean;
  }, signal?: AbortSignal) => Promise<boolean>;
}

/** A model-visible, provider-safe name for one MCP tool. */
export function exposedToolName(routes: Map<string, McpToolRoute>, serverId: Identifier, tool: string): string {
  const safe = (value: string, max: number): string =>
    value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, max) || 'tool';
  const base = `mcp_${safe(serverId, 20)}_${safe(tool, 32)}`.slice(0, 64);
  let candidate = base;
  const sameRoute = (name: string): boolean => {
    const route = routes.get(name);
    return route?.serverId === serverId && route.tool === tool;
  };
  for (let n = 2; routes.has(candidate) && !sameRoute(candidate); n += 1) {
    const suffix = `_${n}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (n > 100) break;
  }
  return candidate;
}

/** Whether one selector list (allowed or denied) matches a specific tool. */
export function toolSelectorsMatch(
  selectors: readonly string[],
  serverId: Identifier,
  tool: string,
  exposed: string,
): boolean {
  const reference = `${serverId}/${tool}`;
  const serverWildcard = `${serverId}/*`;
  return selectors.some((selector) =>
    selector === '*'
    || selector === serverWildcard
    || selector === reference
    || selector === tool
    || selector === exposed);
}

/**
 * Tools an agent can call this turn, from the enabled MCP servers it was granted.
 *
 * The model receives sanitized, unique names while the host keeps the mapping back
 * to the server/tool. Tools the agent was not explicitly granted are not even
 * advertised, so the model cannot discover them accidentally — and a server no
 * selector could match is never spawned just to list its tools.
 */
export async function toolsForAgent(
  ctx: ToolExposureContext,
  agentId: Identifier,
  signal?: AbortSignal,
): Promise<ChatToolDefinition[]> {
  const agent = ctx.roster.get(agentId);
  const allowed = agent?.tools.allowed ?? [];
  const denied = agent?.tools.denied ?? [];
  if (allowed.length === 0) return [];
  const tools: ChatToolDefinition[] = [];
  for (const server of ctx.mcp.list()) {
    if (!server.enabled) continue;
    // A bare tool name or exposed name carries no server, so it could match here;
    // a selector naming another server cannot. If nothing could match, do not
    // spawn the server process merely to discover tools nobody may call.
    const couldMatch = allowed.some((selector) =>
      selector === '*'
      || selector === `${server.serverId}/*`
      || selector.startsWith(`${server.serverId}/`)
      || !selector.includes('/'));
    if (!couldMatch) continue;
    let listed = ctx.mcp.cachedTools(server.serverId);
    if (listed === null) {
      try {
        listed = await ctx.mcp.tools(server.serverId, signal);
      } catch (e) {
        // A cancelled turn is not a discovery failure to log and continue past:
        // continuing would start the very turn the person just stopped.
        if (signal?.aborted) throw new HostError('The turn was cancelled');
        ctx.recordError(`mcp tools for ${server.serverId} failed: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
    }
    for (const tool of listed) {
      const exposed = exposedToolName(ctx.routes, server.serverId, tool.name);
      if (toolSelectorsMatch(denied, server.serverId, tool.name, exposed)) continue;
      if (!toolSelectorsMatch(allowed, server.serverId, tool.name, exposed)) continue;
      ctx.routes.set(exposed, {
        serverId: server.serverId,
        tool: tool.name,
        annotations: tool.annotations,
        trustedReadOnly: (server.trustedReadOnlyTools ?? []).includes(tool.name),
      });
      tools.push({
        name: exposed,
        description: (tool.description || `${tool.name} on ${server.name}`).slice(0, 1024),
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} },
      });
    }
  }
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

/** Executes a model tool call through the MCP registry. */
export async function callAgentTool(
  ctx: Pick<ToolExposureContext, 'mcp' | 'roster' | 'routes' | 'auditToolCall' | 'approveToolCall'>,
  agentId: Identifier,
  call: ChatToolCall,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const started = Date.now();
  const agent = ctx.roster.get(agentId);
  if (!agent) throw new HostError('Unknown agent');
  const route = ctx.routes.get(call.name);
  if (!route) {
    // Even a call naming no real tool is an attempt worth tracing.
    ctx.auditToolCall?.({
      actor: agentId, serverId: 'unknown', tool: call.name,
      outcome: 'denied', durationMs: Date.now() - started, args: call.arguments,
    });
    throw new HostError(`Unknown tool: ${call.name}`);
  }
  const audit = (outcome: 'ok' | 'error' | 'denied' | 'cancelled' | 'approval-denied', args: unknown): void => {
    ctx.auditToolCall?.({
      actor: agentId,
      serverId: route.serverId,
      tool: route.tool,
      outcome,
      durationMs: Date.now() - started,
      args,
    });
  };
  // The route map is shared across agents; re-check this agent's allow/deny set
  // at execution time so a model cannot call a tool another agent was allowed
  // merely by naming it. An empty allowed list grants nothing. A refused attempt
  // is audited too: it is exactly the trace a prompt injection leaves.
  if (toolSelectorsMatch(agent.tools.denied, route.serverId, route.tool, call.name)
    || !toolSelectorsMatch(agent.tools.allowed, route.serverId, route.tool, call.name)) {
    audit('denied', call.arguments);
    throw new HostError('This agent is not allowed to call that tool');
  }
  if (signal?.aborted) {
    audit('cancelled', call.arguments);
    throw new HostError('The turn was cancelled');
  }
  let args: Record<string, unknown> = {};
  if (call.arguments.trim()) {
    const parsed: unknown = JSON.parse(call.arguments);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      audit('error', call.arguments);
      throw new HostError('Tool arguments must be a JSON object');
    }
    args = parsed as Record<string, unknown>;
  }
  // A grant lets the agent use the server; a destructive individual call still
  // waits for the person. Annotations are the server's own declaration, so a
  // write-named tool waits even when it claims read-only, unless the person
  // trusted it locally (trustedReadOnlyTools). No approval channel means
  // refusal, not a wave-through.
  if (toolNeedsApproval(route.tool, route.annotations, route.trustedReadOnly === true)) {
    const approved = ctx.approveToolCall
      ? await ctx.approveToolCall({
        agentId,
        serverId: route.serverId,
        tool: route.tool,
        args,
        destructive: route.annotations?.destructive !== false || toolNameLooksWrite(route.tool),
        openWorld: route.annotations?.openWorld === true,
      }, signal)
      : false;
    if (!approved) {
      audit(signal?.aborted ? 'cancelled' : 'approval-denied', args);
      throw new HostError(
        signal?.aborted
          ? 'The turn was cancelled'
          : 'The person did not approve this destructive tool call',
      );
    }
  }
  try {
    const result = await ctx.mcp.call(route.serverId, route.tool, args, signal);
    audit(result.isError ? 'error' : 'ok', args);
    return { text: result.text, isError: result.isError };
  } catch (e) {
    audit(signal?.aborted ? 'cancelled' : 'error', args);
    throw e;
  }
}
