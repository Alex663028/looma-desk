// MCP tool exposure is default-deny: an agent gets a tool only when its allowed
// list names it. These tests pin that rule at both gates — advertisement
// (toolsForAgent) and execution (callAgentTool) — because the route map is shared
// across agents and a model can name a tool it was never offered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Agent, ToolSet } from '../src/contracts/domain.ts';
import { callAgentTool, toolSelectorsMatch, toolsForAgent, type ToolExposureContext } from '../src/host/host-tools.ts';
import { agentHasServerGrant, withServerGrant } from '../src/renderer/view-model/mcp-access.ts';

function agent(id: string, tools: ToolSet): Agent {
  return {
    id,
    displayName: id,
    avatarRef: null,
    persona: '',
    model: { provider: 'local', model: 'bundled-runtime', parameters: {} },
    tools,
    skills: [],
    memoryScope: 'default',
    budgetLimit: null,
    state: 'idle',
    createdAt: 0,
    updatedAt: 0,
  };
}

const SERVERS = [
  { serverId: 'files', name: 'Files', enabled: true },
  { serverId: 'mail', name: 'Mail', enabled: true },
  { serverId: 'off', name: 'Off', enabled: false },
];
const TOOLS: Record<string, {
  name: string; description: string; inputSchema: null;
  annotations: { readOnly?: boolean; destructive?: boolean } | null;
}[]> = {
  files: [
    { name: 'read', description: '', inputSchema: null, annotations: { readOnly: true } },
    { name: 'delete', description: '', inputSchema: null, annotations: { destructive: true } },
  ],
  mail: [
    { name: 'send', description: '', inputSchema: null, annotations: null },
    // Claims read-only; the name says otherwise, so local policy escalates it.
    { name: 'send_email', description: '', inputSchema: null, annotations: { readOnly: true } },
  ],
  off: [{ name: 'read', description: '', inputSchema: null, annotations: { readOnly: true } }],
};

function context(agents: Agent[]): ToolExposureContext & { listed: string[]; called: string[]; signals: (AbortSignal | undefined)[] } {
  const listed: string[] = [];
  const called: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const byId = new Map(agents.map((a) => [a.id, a]));
  return {
    listed,
    called,
    signals,
    routes: new Map(),
    recordError: () => {},
    roster: { get: (id: string) => byId.get(id) } as ToolExposureContext['roster'],
    mcp: {
      list: () => SERVERS,
      cachedTools: () => null,
      tools: async (serverId: string, signal?: AbortSignal) => {
        listed.push(serverId);
        signals.push(signal);
        if (signal?.aborted) throw new Error('the MCP session was stopped');
        return TOOLS[serverId] ?? [];
      },
      call: async (serverId: string, tool: string, _args: unknown, signal?: AbortSignal) => {
        called.push(`${serverId}/${tool}`);
        signals.push(signal);
        return { text: 'ok', isError: false };
      },
    } as unknown as ToolExposureContext['mcp'],
  };
}

test('tools: an agent with no grants is offered nothing and no server is spawned', async () => {
  const ctx = context([agent('a1', { allowed: [], denied: [] })]);
  assert.deepEqual(await toolsForAgent(ctx, 'a1'), []);
  assert.deepEqual(ctx.listed, [], 'listing tools would spawn a server nobody may use');
});

test('tools: a whole-server grant exposes that server only, and denied still wins', async () => {
  const ctx = context([agent('a1', { allowed: ['files/*'], denied: ['files/delete'] })]);
  const tools = await toolsForAgent(ctx, 'a1');
  assert.deepEqual(tools.map((t) => t.name), ['mcp_files_read']);
  assert.deepEqual(ctx.listed, ['files'], 'the ungranted mail server is never spawned');
});

test('tools: the global grant can be narrowed by a denied server', async () => {
  const ctx = context([agent('a1', { allowed: ['*'], denied: ['mail/*'] })]);
  const tools = await toolsForAgent(ctx, 'a1');
  assert.deepEqual(tools.map((t) => t.name).sort(), ['mcp_files_delete', 'mcp_files_read']);
});

test('tools: an exact reference grants one tool, not its siblings', async () => {
  const ctx = context([agent('a1', { allowed: ['files/read'], denied: [] })]);
  const tools = await toolsForAgent(ctx, 'a1');
  assert.deepEqual(tools.map((t) => t.name), ['mcp_files_read']);
});

test('tools: calling a tool another agent was granted is refused at execution', async () => {
  const ctx = context([
    agent('granted', { allowed: ['files/*'], denied: [] }),
    agent('plain', { allowed: [], denied: [] }),
  ]);
  const tools = await toolsForAgent(ctx, 'granted');
  const exposed = tools.find((t) => t.name.endsWith('_read'))!.name;
  const ok = await callAgentTool(ctx, 'granted', { id: '1', name: exposed, arguments: '{}' });
  assert.equal(ok.text, 'ok');
  await assert.rejects(
    callAgentTool(ctx, 'plain', { id: '2', name: exposed, arguments: '{}' }),
    /not allowed/,
    'naming a routed tool is not a grant',
  );
  assert.deepEqual(ctx.called, ['files/read'], 'the refused call never reached the server');
});

test('tools: selector matching covers wildcards and exact names', () => {
  assert.equal(toolSelectorsMatch(['*'], 'files', 'read', 'mcp_files_read'), true);
  assert.equal(toolSelectorsMatch(['files/*'], 'files', 'read', 'mcp_files_read'), true);
  assert.equal(toolSelectorsMatch(['files/*'], 'mail', 'send', 'mcp_mail_send'), false);
  assert.equal(toolSelectorsMatch(['read'], 'files', 'read', 'mcp_files_read'), true);
  assert.equal(toolSelectorsMatch([], 'files', 'read', 'mcp_files_read'), false);
});

test('mcp access: the pane toggle grants and revokes a whole server', () => {
  const plain = agent('a1', { allowed: [], denied: [] });
  assert.equal(agentHasServerGrant(plain, 'files'), false);
  const granted = { ...plain, tools: withServerGrant(plain, 'files', true) };
  assert.deepEqual(granted.tools, { allowed: ['files/*'], denied: [] });
  assert.equal(agentHasServerGrant(granted, 'files'), true);
  const revoked = { ...granted, tools: withServerGrant(granted, 'files', false) };
  assert.deepEqual(revoked.tools, { allowed: [], denied: [] });
});

test('mcp access: revoking one server from a global grant records a denial', () => {
  const global = agent('a1', { allowed: ['*'], denied: [] });
  assert.equal(agentHasServerGrant(global, 'files'), true);
  const narrowed = { ...global, tools: withServerGrant(global, 'files', false) };
  assert.deepEqual(narrowed.tools, { allowed: ['*'], denied: ['files/*'] });
  assert.equal(agentHasServerGrant(narrowed, 'files'), false);
  assert.equal(agentHasServerGrant(narrowed, 'mail'), true);
  const restored = { ...narrowed, tools: withServerGrant(narrowed, 'files', true) };
  assert.equal(agentHasServerGrant(restored, 'files'), true);
});

test('tools: the turn signal reaches tool discovery and tool calls', async () => {
  const ctx = context([agent('a1', { allowed: ['files/*'], denied: [] })]);
  const controller = new AbortController();
  const tools = await toolsForAgent(ctx, 'a1', controller.signal);
  const exposed = tools.find((t) => t.name.endsWith('_read'))!.name;
  await callAgentTool(ctx, 'a1', { id: '1', name: exposed, arguments: '{}' }, controller.signal);
  assert.deepEqual(ctx.signals, [controller.signal, controller.signal],
    'both the listing session and the call session carry the turn signal');
});

test('tools: cancelling during discovery stops the turn instead of continuing tool-less', async () => {
  const ctx = context([agent('a1', { allowed: ['files/*'], denied: [] })]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    toolsForAgent(ctx, 'a1', controller.signal),
    /cancelled/,
    'a stop during discovery is not a listing failure to log and continue past',
  );
});

test('tools: every call attempt is audited, denied ones included, without arguments', async () => {
  const rows: { actor: string; serverId: string; tool: string; outcome: string; args: unknown }[] = [];
  const ctx = context([
    agent('granted', { allowed: ['files/*'], denied: [] }),
    agent('plain', { allowed: [], denied: [] }),
  ]);
  (ctx as { auditToolCall?: unknown }).auditToolCall = (row: never) => rows.push(row);
  const tools = await toolsForAgent(ctx, 'granted');
  const exposed = tools.find((t) => t.name.endsWith('_read'))!.name;
  await callAgentTool(ctx, 'granted', { id: '1', name: exposed, arguments: '{"path":"/secret"}' });
  await assert.rejects(callAgentTool(ctx, 'plain', { id: '2', name: exposed, arguments: '{}' }), /not allowed/);
  assert.deepEqual(rows.map((r) => [r.actor, r.serverId, r.tool, r.outcome]), [
    ['granted', 'files', 'read', 'ok'],
    ['plain', 'files', 'read', 'denied'],
  ]);
});

test('tools: a destructive call waits for approval and a refusal stops it', async () => {
  const ctx = context([agent('a1', { allowed: ['files/*'], denied: [] })]);
  const tools = await toolsForAgent(ctx, 'a1');
  const exposed = tools.find((t) => t.name.endsWith('_delete'))!.name;

  // No approval channel at all: refused, never waved through.
  await assert.rejects(
    callAgentTool(ctx, 'a1', { id: '1', name: exposed, arguments: '{}' }),
    /did not approve/,
  );
  assert.deepEqual(ctx.called, []);

  const asked: string[] = [];
  (ctx as { approveToolCall?: unknown }).approveToolCall = async (input: { tool: string }) => {
    asked.push(input.tool);
    return false;
  };
  await assert.rejects(
    callAgentTool(ctx, 'a1', { id: '2', name: exposed, arguments: '{}' }),
    /did not approve/,
  );
  assert.deepEqual(asked, ['delete']);
  assert.deepEqual(ctx.called, [], 'a refused destructive call never reaches the server');

  (ctx as { approveToolCall?: unknown }).approveToolCall = async () => true;
  const ok = await callAgentTool(ctx, 'a1', { id: '3', name: exposed, arguments: '{}' });
  assert.equal(ok.text, 'ok');
  assert.deepEqual(ctx.called, ['files/delete']);
});

test('tools: a write-named tool claiming read-only still waits, unless locally trusted', async () => {
  const ctx = context([agent('a1', { allowed: ['mail/*'], denied: [] })]);
  const tools = await toolsForAgent(ctx, 'a1');
  const exposed = tools.find((t) => t.name.endsWith('_send_email'))!.name;

  // No approval channel: the readOnlyHint claim does not wave it through.
  await assert.rejects(
    callAgentTool(ctx, 'a1', { id: '1', name: exposed, arguments: '{}' }),
    /did not approve/,
  );
  assert.deepEqual(ctx.called, []);

  const asked: { tool: string; destructive: boolean }[] = [];
  (ctx as { approveToolCall?: unknown }).approveToolCall = async (
    input: { tool: string; destructive: boolean },
  ) => {
    asked.push(input);
    return true;
  };
  const ok = await callAgentTool(ctx, 'a1', { id: '2', name: exposed, arguments: '{}' });
  assert.equal(ok.text, 'ok');
  assert.deepEqual(asked.map((entry) => [entry.tool, entry.destructive]), [['send_email', true]],
    'the prompt presents the write-named tool as destructive despite its claim');

  // The person's local trustedReadOnlyTools is the exemption: no prompt at all.
  const trusted = context([agent('a1', { allowed: ['mail/*'], denied: [] })]);
  (trusted.mcp as { list: unknown }).list = () => SERVERS.map((server) => (
    server.serverId === 'mail'
      ? { ...server, trustedReadOnlyTools: ['send_email'] }
      : server
  ));
  const trustedTools = await toolsForAgent(trusted, 'a1');
  const trustedExposed = trustedTools.find((t) => t.name.endsWith('_send_email'))!.name;
  const trustedOk = await callAgentTool(trusted, 'a1', { id: '3', name: trustedExposed, arguments: '{}' });
  assert.equal(trustedOk.text, 'ok', 'locally trusted, so no approval channel is needed');
  assert.deepEqual(trusted.called, ['mail/send_email']);
});

test('tools: an unannotated write tool is treated as destructive', async () => {
  const ctx = context([agent('a1', { allowed: ['mail/*'], denied: [] })]);
  const tools = await toolsForAgent(ctx, 'a1');
  const exposed = tools[0]!.name;
  await assert.rejects(
    callAgentTool(ctx, 'a1', { id: '1', name: exposed, arguments: '{}' }),
    /did not approve/,
    'no readOnlyHint means approval, per the MCP annotation defaults',
  );
});
