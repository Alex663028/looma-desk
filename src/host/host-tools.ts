// MCP tool exposure for agents. The model sees sanitized, unique names and the
// host keeps the reverse route; allow/deny sets are enforced both when tools are
// advertised and again when one is called.
import type { Identifier } from '../contracts/domain.ts';
import type { AgentRoster } from '../core/roster/agent-roster.ts';
import type { McpRegistry } from '../core/mcp/registry.ts';
import type { ChatToolCall, ChatToolDefinition } from '../core/models/types.ts';
import { HostError } from './host-error.ts';

export interface McpToolRoute {
  serverId: Identifier;
  tool: string;
}

export interface ToolExposureContext {
  mcp: McpRegistry;
  roster: AgentRoster;
  routes: Map<string, McpToolRoute>;
  recordError: (message: string) => void;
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

/**
 * Tools an agent can call this turn, from every enabled MCP server.
 *
 * The model receives sanitized, unique names while the host keeps the mapping back
 * to the server/tool. Tools the agent's allowed/denied sets exclude are not even
 * advertised, so the model cannot discover them accidentally.
 */
export async function toolsForAgent(ctx: ToolExposureContext, agentId: Identifier): Promise<ChatToolDefinition[]> {
  const agent = ctx.roster.get(agentId);
  const allowed = new Set(agent?.tools.allowed ?? []);
  const denied = new Set(agent?.tools.denied ?? []);
  const tools: ChatToolDefinition[] = [];
  for (const server of ctx.mcp.list()) {
    if (!server.enabled) continue;
    let listed = ctx.mcp.cachedTools(server.serverId);
    if (listed === null) {
      try {
        listed = await ctx.mcp.tools(server.serverId);
      } catch (e) {
        ctx.recordError(`mcp tools for ${server.serverId} failed: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
    }
    for (const tool of listed) {
      const reference = `${server.serverId}/${tool.name}`;
      const exposed = exposedToolName(ctx.routes, server.serverId, tool.name);
      const selectors = [reference, tool.name, exposed];
      if (denied.has(reference) || denied.has(tool.name) || denied.has(exposed)) continue;
      if (allowed.size > 0 && !selectors.some((name) => allowed.has(name))) continue;
      ctx.routes.set(exposed, { serverId: server.serverId, tool: tool.name });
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
  ctx: Pick<ToolExposureContext, 'mcp' | 'roster' | 'routes'>,
  agentId: Identifier,
  call: ChatToolCall,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const agent = ctx.roster.get(agentId);
  if (!agent) throw new HostError('Unknown agent');
  const route = ctx.routes.get(call.name);
  if (!route) throw new HostError(`Unknown tool: ${call.name}`);
  // The route map is shared across agents; re-check this agent's allow/deny set
  // at execution time so a model cannot call a tool another agent was allowed
  // merely by naming it.
  const reference = `${route.serverId}/${route.tool}`;
  const selectors = [reference, route.tool, call.name];
  if (selectors.some((name) => agent.tools.denied.includes(name))) {
    throw new HostError('This agent is not allowed to call that tool');
  }
  if (agent.tools.allowed.length > 0 && !selectors.some((name) => agent.tools.allowed.includes(name))) {
    throw new HostError('This agent is not allowed to call that tool');
  }
  if (signal?.aborted) throw new HostError('The turn was cancelled');
  let args: Record<string, unknown> = {};
  if (call.arguments.trim()) {
    const parsed: unknown = JSON.parse(call.arguments);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HostError('Tool arguments must be a JSON object');
    }
    args = parsed as Record<string, unknown>;
  }
  const result = await ctx.mcp.call(route.serverId, route.tool, args);
  return { text: result.text, isError: result.isError };
}
