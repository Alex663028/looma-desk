// MCP over Streamable HTTP: manifest rules, the HTTP session, registry behaviour.
//
// The transport is exercised through an injected fetch, so the wire shapes a real
// remote node produces (JSON body, SSE stream, session id, 202 for notifications)
// are pinned without a network. The security rules are the same as stdio: a remote
// server starts disabled, agents get nothing until granted, and header values are
// credentials that never reach the renderer or the database row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMcpManifest, McpManifestError } from '../src/core/mcp/manifest.ts';
import { callMcpTool, listMcpTools, McpError, type McpFetch } from '../src/core/mcp/client.ts';
import { McpRegistry, mcpServerView } from '../src/core/mcp/registry.ts';
import { sealMcpEnv, unsealMcpEnv } from '../src/host/mcp-env-secrets.ts';
import type { CredentialStore } from '../src/core/models/types.ts';

const URL_OK = 'http://192.168.1.10:8765/mcp';

function httpManifest(overrides: Record<string, unknown> = {}) {
  return { id: 'home.node', name: 'Home node', transport: 'http', url: URL_OK, ...overrides };
}

function httpRecord(overrides: Record<string, unknown> = {}) {
  return parseMcpManifest(httpManifest(overrides));
}

interface SeenRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Awaited<ReturnType<McpFetch>> {
  const lowered = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (name: string) => lowered.get(name.toLowerCase()) ?? null },
    text: async () => body,
  };
}

/** A minimal Streamable HTTP MCP server behind an injected fetch. */
function fakeServer(options: {
  sse?: boolean;
  sessionId?: string;
  toolsResult?: unknown;
  callResult?: unknown;
  failStatus?: number;
} = {}): { fetchImpl: McpFetch; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const fetchImpl: McpFetch = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    seen.push({ url, headers: init.headers, body });
    const method = body['method'];
    if (method === 'notifications/initialized') return fakeResponse(202, '');
    if (options.failStatus) return fakeResponse(options.failStatus, 'nope');
    let result: unknown;
    if (method === 'initialize') {
      result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } };
    } else if (method === 'tools/list') {
      result = options.toolsResult ?? {
        tools: [{
          name: 'echo', description: 'Echoes', inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        }],
      };
    } else if (method === 'tools/call') {
      result = options.callResult ?? { content: [{ type: 'text', text: 'hello remote' }], isError: false };
    } else {
      result = {};
    }
    const message = JSON.stringify({ jsonrpc: '2.0', id: body['id'], result });
    const headers: Record<string, string> = options.sse
      ? { 'content-type': 'text/event-stream' }
      : { 'content-type': 'application/json' };
    if (options.sessionId && method === 'initialize') headers['mcp-session-id'] = options.sessionId;
    const payload = options.sse
      ? `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\ndata: ${message}\n\n`
      : message;
    return fakeResponse(200, payload, headers);
  };
  return { fetchImpl, seen };
}

// --- manifest -----------------------------------------------------------------

test('mcp http: manifest accepts an http declaration and defaults the stdio fields empty', () => {
  const parsed = httpRecord({ headers: { Authorization: 'Bearer secret' } });
  assert.equal(parsed.transport, 'http');
  assert.equal(parsed.url, URL_OK);
  assert.deepEqual(parsed.headers, { Authorization: 'Bearer secret' });
  assert.equal(parsed.command, '');
  assert.deepEqual(parsed.args, []);
  assert.deepEqual(parsed.env, {});
  // A url alone declares the transport; a stored stdio record has none of these.
  assert.equal(parseMcpManifest({ id: 'x.node', url: URL_OK }).transport, 'http');
  const stdio = parseMcpManifest({ id: 'x.local', command: process.execPath });
  assert.equal(stdio.transport, 'stdio');
  assert.equal(stdio.url, null);
  assert.deepEqual(stdio.headers, {});
});

test('mcp http: manifest refuses bad urls and transport conflicts, reporting all at once', () => {
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ url: 'ftp://example.com/mcp' }, /url must use http or https/],
    [{ url: 'http://user:pass@192.168.1.10/mcp' }, /url must not carry credentials/],
    [{ url: 'not a url' }, /url is not a valid URL/],
    [{ url: `http://example.com/${'a'.repeat(2100)}` }, /url is longer than/],
    [{ url: undefined }, /url is required/],
    [{ command: process.execPath }, /command must not be given for an http server/],
    [{ args: ['--x'] }, /args must not be given for an http server/],
    [{ workdir: '/tmp' }, /workdir must not be given for an http server/],
    [{ env: { TOKEN: 'x' } }, /env must not be given for an http server/],
    [{ headers: { 'Bad Header': 'x' } }, /not a valid header name/],
    [{ headers: { 'Mcp-Session-Id': 'spoof' } }, /set by the client/],
    [{ headers: { Authorization: 'a\r\nInjected: 1' } }, /control character/],
    [{ headers: { Authorization: 42 } }, /must be a string/],
    [{ transport: 'websocket' }, /transport must be/],
  ];
  for (const [overrides, pattern] of bad) {
    assert.throws(
      () => parseMcpManifest(httpManifest(overrides)),
      (error: unknown) => error instanceof McpManifestError && pattern.test(error.message),
      JSON.stringify(overrides),
    );
  }
  // The mirror image: http fields on a stdio declaration.
  assert.throws(
    () => parseMcpManifest({ id: 'x.local', transport: 'stdio', command: process.execPath, url: URL_OK }),
    /url must not be given for a stdio server/,
  );
  assert.throws(
    () => parseMcpManifest({ id: 'x.local', command: process.execPath, headers: { Authorization: 'x' } }),
    /headers must not be given for a stdio server/,
  );
});

// --- client -------------------------------------------------------------------

test('mcp http: tools/list and tools/call run over JSON responses with headers and session id', async () => {
  const { fetchImpl, seen } = fakeServer({ sessionId: 'sess-1' });
  const record = httpRecord({ headers: { Authorization: 'Bearer secret' } });
  const tools = await listMcpTools(record, { fetch: fetchImpl });
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.name, 'echo');
  assert.equal(tools[0]?.annotations?.readOnly, true);
  const result = await callMcpTool(record, 'echo', { text: 'hi' }, { fetch: fetchImpl });
  assert.deepEqual(result, { text: 'hello remote', isError: false });

  const methods = seen.map((entry) => entry.body['method']);
  assert.deepEqual(methods, [
    'initialize', 'notifications/initialized', 'tools/list',
    'initialize', 'notifications/initialized', 'tools/call',
  ]);
  for (const entry of seen) {
    assert.equal(entry.url, URL_OK);
    assert.equal(entry.headers['authorization'] ?? entry.headers['Authorization'], 'Bearer secret');
    assert.match(entry.headers['accept'] ?? '', /text\/event-stream/);
    assert.equal(entry.headers['mcp-protocol-version'], '2025-06-18');
  }
  // The session id from initialize rides on the requests after it.
  assert.equal(seen[0]?.headers['mcp-session-id'], undefined);
  assert.equal(seen[1]?.headers['mcp-session-id'], 'sess-1');
  assert.equal(seen[2]?.headers['mcp-session-id'], 'sess-1');
});

test('mcp http: SSE responses are read and notifications inside them ignored', async () => {
  const { fetchImpl } = fakeServer({ sse: true });
  const tools = await listMcpTools(httpRecord(), { fetch: fetchImpl });
  assert.equal(tools[0]?.name, 'echo');
});

test('mcp http: server errors, HTTP failures and oversized bodies are classified', async () => {
  const failing = fakeServer({ failStatus: 503 });
  await assert.rejects(
    listMcpTools(httpRecord(), { fetch: failing.fetchImpl }),
    (error: unknown) => error instanceof McpError && error.code === 'server' && /HTTP 503/.test(error.message),
  );

  const rpcError: McpFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (body['method'] === 'notifications/initialized') return fakeResponse(202, '');
    const payload = body['method'] === 'initialize'
      ? { jsonrpc: '2.0', id: body['id'], result: { protocolVersion: '2025-06-18' } }
      : { jsonrpc: '2.0', id: body['id'], error: { code: -32000, message: 'tool exploded' } };
    return fakeResponse(200, JSON.stringify(payload), { 'content-type': 'application/json' });
  };
  await assert.rejects(
    callMcpTool(httpRecord(), 'echo', {}, { fetch: rpcError }),
    (error: unknown) => error instanceof McpError && error.code === 'server' && /tool exploded/.test(error.message),
  );

  const huge: McpFetch = async () => fakeResponse(
    200, 'x'.repeat(4 * 1024 * 1024 + 1), { 'content-type': 'application/json' },
  );
  await assert.rejects(
    listMcpTools(httpRecord(), { fetch: huge }),
    (error: unknown) => error instanceof McpError && error.code === 'bad-response',
  );

  const unreachable: McpFetch = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(
    listMcpTools(httpRecord(), { fetch: unreachable }),
    (error: unknown) => error instanceof McpError && error.code === 'unreachable'
      && /192\.168\.1\.10:8765/.test(error.message),
  );
});

test('mcp http: timeout and caller cancellation stop the session', async () => {
  const hanging: McpFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  await assert.rejects(
    listMcpTools(httpRecord({ timeoutMs: 1000 }), { fetch: hanging }),
    (error: unknown) => error instanceof McpError && error.code === 'timeout',
  );

  const controller = new AbortController();
  const pending = listMcpTools(httpRecord(), { fetch: hanging, signal: controller.signal });
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof McpError && error.code === 'cancelled',
  );
});

// --- registry -----------------------------------------------------------------

test('mcp http: registry installs disabled, refuses sandbox, round-trips and withholds header values', async () => {
  const { fetchImpl } = fakeServer();
  const registry = new McpRegistry({ fetch: fetchImpl });
  const record = registry.install(httpManifest({ headers: { Authorization: 'Bearer secret' } }));
  assert.equal(record.enabled, false);
  assert.equal(record.commandPin, null);
  await assert.rejects(registry.tools('home.node'), /disabled/);
  assert.throws(() => registry.setSandboxed('home.node', true), /does not apply to an http/);
  assert.throws(
    () => new McpRegistry().install(httpManifest({ id: 'other.node', sandboxed: true })),
    /does not apply to an http/,
  );

  const view = mcpServerView(record);
  assert.equal(view.transport, 'http');
  assert.equal(view.url, URL_OK);
  assert.deepEqual(view.headerKeys, ['Authorization']);
  assert.ok(!JSON.stringify(view).includes('secret'));

  registry.setEnabled('home.node', true);
  const tools = await registry.tools('home.node');
  assert.equal(tools[0]?.name, 'echo');

  // Persistence round-trip: exported records restore with headers intact, and a
  // legacy stdio row without transport/url/headers still restores as stdio.
  const restored = new McpRegistry({ fetch: fetchImpl });
  assert.equal(restored.restore(registry.exportRecords()), 1);
  assert.deepEqual(restored.get('home.node')?.headers, { Authorization: 'Bearer secret' });
  assert.equal(restored.restore([{
    serverId: 'legacy', name: 'Legacy', command: process.execPath, args: [],
    workdir: null, env: {}, timeoutMs: 5000, enabled: false,
    installedAt: 1, updatedAt: 1, commandPin: null, sandboxed: false,
  }]), 1);
  assert.equal(restored.get('legacy')?.transport, 'stdio');
});

test('mcp http: header values seal into the credential store, not the database row', () => {
  const entries = new Map<string, string>();
  const credentials: CredentialStore = {
    persistent: true,
    get: (ref) => entries.get(ref) ?? null,
    set: (ref, value) => { entries.set(ref, value); },
    remove: (ref) => { entries.delete(ref); },
    list: () => [...entries.keys()],
  };
  const registry = new McpRegistry();
  registry.install(httpManifest({ headers: { Authorization: 'Bearer secret' } }));
  const stored = sealMcpEnv(registry.exportRecords(), credentials);
  assert.deepEqual(stored[0]?.headers, {});
  assert.deepEqual(stored[0]?.headerKeys, ['Authorization']);
  assert.ok(!JSON.stringify(stored).includes('secret'));
  const back = unsealMcpEnv(stored, credentials, () => {});
  assert.deepEqual(back[0]?.headers, { Authorization: 'Bearer secret' });
});
