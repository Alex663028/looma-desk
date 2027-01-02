// External tool servers over the Model Context Protocol.
//
// Thin by design: manifest validation and process lifecycle live in mcp/, where they
// can be tested without a host. What belongs here is turning renderer payloads into
// those calls and reporting bad input with a message the interface can show.
import { IPC_CHANNELS } from '../../contracts/ipc.ts';
import type { Identifier } from '../../contracts/domain.ts';
import { McpError, mcpServerView } from '../../core/mcp/registry.ts';
import { probeMcpEndpoint } from '../../core/mcp/probe.ts';
import { toolNameLooksWrite, toolNeedsApproval } from '../../core/mcp/tool-approvals.ts';
import type { HandlerTable } from './registry.ts';

function requireServerId(value: unknown): Identifier {
  if (typeof value !== 'string' || !value.trim()) throw new McpError('configuration', 'A server id is required');
  return value.trim();
}

export const mcpHandlers: HandlerTable = {
  [IPC_CHANNELS.mcpList]: (host) => host.mcp.listViews(),

  [IPC_CHANNELS.mcpAudit]: (host) => host.toolAudit.list(100),

  [IPC_CHANNELS.mcpApprovals]: (host) => host.toolApprovals.list(),

  [IPC_CHANNELS.mcpApprovalDecide]: (host, payload) => {
    const h = host;
    const p = payload as { id?: unknown; decision?: unknown };
    if (typeof p?.id !== 'string' || !p.id) throw new McpError('configuration', 'An approval id is required');
    if (p.decision !== 'once' && p.decision !== 'session' && p.decision !== 'deny') {
      throw new McpError('configuration', 'decision must be once, session or deny');
    }
    return { decided: h.toolApprovals.decide(p.id, p.decision) };
  },

  [IPC_CHANNELS.mcpInstall]: (host, payload) => {
    const h = host;
    const p = payload as { document?: unknown };
    if (typeof p?.document !== 'string' || !p.document.trim()) {
      throw new McpError('configuration', 'An MCP server configuration is required');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(p.document);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new McpError('configuration', `That is not valid JSON: ${detail.slice(0, 160)}`);
    }
    return mcpServerView(h.mcp.install(parsed));
  },

  [IPC_CHANNELS.mcpEnable]: (host, payload) => {
    const h = host;
    const p = payload as { serverId?: unknown; enabled?: unknown };
    const serverId = requireServerId(p?.serverId);
    if (typeof p.enabled !== 'boolean') throw new McpError('configuration', 'enabled must be true or false');
    return mcpServerView(h.mcp.setEnabled(serverId, p.enabled));
  },

  [IPC_CHANNELS.mcpSetSandbox]: (host, payload) => {
    const h = host;
    const p = payload as { serverId?: unknown; sandboxed?: unknown };
    const serverId = requireServerId(p?.serverId);
    if (typeof p.sandboxed !== 'boolean') throw new McpError('configuration', 'sandboxed must be true or false');
    return mcpServerView(h.mcp.setSandboxed(serverId, p.sandboxed));
  },

  [IPC_CHANNELS.mcpRemove]: (host, payload) => {
    const h = host;
    const p = payload as { serverId?: unknown };
    return h.mcp.remove(requireServerId(p?.serverId));
  },

  // Wizard test button: validate + tools/list without installing or recording.
  // Deliberately not in any remote capability table; a paired phone cannot probe.
  [IPC_CHANNELS.mcpProbe]: async (_host, payload) => {
    const p = payload as { document?: unknown };
    if (typeof p?.document !== 'string' || !p.document.trim()) {
      return { ok: false, kind: 'configuration', detail: 'An MCP server configuration is required' } as const;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(p.document);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return { ok: false, kind: 'configuration', detail: `That is not valid JSON: ${detail.slice(0, 160)}` } as const;
    }
    return await probeMcpEndpoint(parsed);
  },

  [IPC_CHANNELS.mcpTools]: async (host, payload) => {
    const h = host;
    const p = payload as { serverId?: unknown };
    return await h.mcp.tools(requireServerId(p?.serverId));
  },

  [IPC_CHANNELS.mcpCall]: async (host, payload) => {
    const h = host;
    const p = payload as { serverId?: unknown; tool?: unknown; args?: unknown };
    const serverId = requireServerId(p?.serverId);
    if (typeof p?.tool !== 'string' || !p.tool.trim()) {
      throw new McpError('configuration', 'A tool name is required');
    }
    const rawArgs = p.args;
    if (rawArgs !== undefined && rawArgs !== null
      && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      throw new McpError('configuration', 'Tool arguments must be a JSON object');
    }
    const tool = p.tool.trim();
    const args = rawArgs === null || rawArgs === undefined
      ? undefined
      : rawArgs as Record<string, unknown>;
    const started = Date.now();
    // Manual console calls go through the same approval gate as agent calls.
    // This channel is reachable by anything holding the local token (the
    // renderer included), so a destructive tool must not execute merely
    // because the call arrived through the panel instead of a model turn.
    // Annotations come from a fresh tools/list; an unlisted tool is refused
    // here rather than spawned to be told the same thing.
    const listed = h.mcp.cachedTools(serverId) ?? await h.mcp.tools(serverId);
    const info = listed.find((entry) => entry.name === tool);
    if (!info) throw new McpError('unknown-tool', `unknown tool "${tool}" on MCP server "${serverId}"`);
    const trusted = (h.mcp.get(serverId)?.trustedReadOnlyTools ?? []).includes(tool);
    if (toolNeedsApproval(tool, info.annotations, trusted)) {
      const approved = await h.toolApprovals.request({
        agentId: 'local',
        serverId,
        tool,
        args: args ?? {},
        destructive: info.annotations?.destructive !== false || toolNameLooksWrite(tool),
        openWorld: info.annotations?.openWorld === true,
      });
      if (!approved) {
        h.toolAudit.record({
          actor: 'local', serverId, tool, outcome: 'approval-denied',
          durationMs: Date.now() - started, args: args ?? {},
        });
        throw new McpError('configuration', 'The person did not approve this destructive tool call');
      }
    }
    try {
      const result = await h.mcp.call(serverId, tool, args);
      h.toolAudit.record({
        actor: 'local', serverId, tool,
        outcome: result.isError ? 'error' : 'ok',
        durationMs: Date.now() - started, args: args ?? {},
      });
      return result;
    } catch (e) {
      h.toolAudit.record({
        actor: 'local', serverId, tool,
        outcome: 'error', durationMs: Date.now() - started, args: args ?? {},
      });
      throw e;
    }
  },
};
