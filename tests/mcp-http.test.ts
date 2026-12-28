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
import {
  callMcpTool, listMcpTools, McpError, McpHttpConcurrencyLimiter, type McpFetch,
} from '../src/core/mcp/client.ts';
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
  redirect: string;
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
    seen.push({ url, headers: init.headers, body, redirect: init.redirect });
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

// --- redirects, streaming limits, concurrency ---------------------------------

/** Answers one JSON-RPC request the way fakeServer does, for redirect tests. */
function rpcAnswer(init: { body: string }): Awaited<ReturnType<McpFetch>> {
  const body = JSON.parse(init.body) as Record<string, unknown>;
  if (body['method'] === 'notifications/initialized') return fakeResponse(202, '');
  const result = body['method'] === 'initialize'
    ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } }
    : { tools: [{ name: 'echo', description: '', inputSchema: { type: 'object' } }] };
  return fakeResponse(
    200,
    JSON.stringify({ jsonrpc: '2.0', id: body['id'], result }),
    { 'content-type': 'application/json', 'mcp-session-id': 'sess-remote' },
  );
}

test('mcp http: a cross-origin redirect strips credential headers, same-origin keeps them', async () => {
  const seen: SeenRequest[] = [];
  const crossOrigin: McpFetch = async (url, init) => {
    seen.push({
      url, headers: init.headers, redirect: init.redirect,
      body: JSON.parse(init.body) as Record<string, unknown>,
    });
    if (url === URL_OK) return fakeResponse(307, '', { location: 'https://other.example:8443/mcp' });
    return rpcAnswer(init);
  };
  const record = httpRecord({ headers: { Authorization: 'Bearer secret', 'X-Api-Key': 'key-1' } });
  const tools = await listMcpTools(record, { fetch: crossOrigin });
  assert.equal(tools[0]?.name, 'echo');
  assert.ok(seen.every((entry) => entry.redirect === 'manual'), 'redirects are never left to fetch');
  const redirected = seen.filter((entry) => entry.url === 'https://other.example:8443/mcp');
  assert.equal(redirected.length, 3, 'each post follows the redirect from the configured url');
  for (const entry of redirected) {
    assert.equal(entry.headers['Authorization'], undefined, 'Authorization does not cross origins');
    assert.equal(entry.headers['X-Api-Key'], undefined, 'declared credential headers do not cross origins');
    assert.equal(entry.headers['mcp-session-id'], undefined, 'the session id does not cross origins');
    assert.equal(entry.headers['mcp-protocol-version'], '2025-06-18', 'protocol framing survives');
  }
  // The session id the other origin assigned is not replayed to the
  // configured endpoint on the next post either.
  for (const entry of seen.filter((item) => item.url === URL_OK)) {
    assert.equal(entry.headers['Authorization'], 'Bearer secret');
    assert.equal(entry.headers['mcp-session-id'], undefined);
  }

  const sameOriginSeen: SeenRequest[] = [];
  const sameOrigin: McpFetch = async (url, init) => {
    sameOriginSeen.push({
      url, headers: init.headers, redirect: init.redirect,
      body: JSON.parse(init.body) as Record<string, unknown>,
    });
    if (url === URL_OK) return fakeResponse(308, '', { location: '/mcp-v2' });
    return rpcAnswer(init);
  };
  await listMcpTools(record, { fetch: sameOrigin });
  const moved = sameOriginSeen.filter((entry) => entry.url === 'http://192.168.1.10:8765/mcp-v2');
  assert.equal(moved.length, 3);
  for (const entry of moved) {
    assert.equal(entry.headers['Authorization'], 'Bearer secret', 'same-origin keeps declared headers');
    assert.equal(entry.headers['X-Api-Key'], 'key-1');
  }
  // Same origin assigned the session id, so later posts carry it across the hop.
  assert.equal(moved[1]?.headers['mcp-session-id'], 'sess-remote');
});

test('mcp http: redirect loops, downgrades and non-http targets are refused', async () => {
  let hops = 0;
  const loop: McpFetch = async () => {
    hops += 1;
    return fakeResponse(307, '', { location: '/mcp' });
  };
  await assert.rejects(
    listMcpTools(httpRecord(), { fetch: loop }),
    (error: unknown) => error instanceof McpError && error.code === 'redirect-refused'
      && /more than 5/.test(error.message),
  );
  assert.equal(hops, 6, 'five redirects are followed, the sixth is refused');

  const refusals: Array<[string, string, RegExp]> = [
    ['https://example.com/mcp', 'http://example.com/mcp', /https to http/],
    [URL_OK, 'file:///etc/passwd', /non-http/],
    [URL_OK, 'http://user:pass@192.168.1.10:8765/mcp', /credentials/],
    [URL_OK, 'http://[invalid', /invalid redirect/],
  ];
  for (const [url, location, pattern] of refusals) {
    let requests = 0;
    const fetchImpl: McpFetch = async () => {
      requests += 1;
      return fakeResponse(302, '', { location });
    };
    await assert.rejects(
      listMcpTools(httpRecord({ url }), { fetch: fetchImpl }),
      (error: unknown) => error instanceof McpError && error.code === 'redirect-refused'
        && pattern.test(error.message),
      location,
    );
    assert.equal(requests, 1, `nothing is sent to the refused target: ${location}`);
  }
});

test('mcp http: an oversized streamed body is cut off at the ceiling, not buffered whole', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(120);
    const fetchImpl: McpFetch = async () => ({
      status: 200,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
      },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }),
      text: async () => { throw new Error('text() must not be used for a streamed body'); },
    });
    await assert.rejects(
      listMcpTools(httpRecord(), { fetch: fetchImpl }),
      (error: unknown) => error instanceof McpError && error.code === 'bad-response'
        && /more than/.test(error.message),
      contentType,
    );
    assert.ok(cancelled, `${contentType}: the reader is cancelled at the ceiling`);
    assert.ok(pulled <= 6, `${contentType}: reading stopped at the ceiling (pulled ${pulled} MiB chunks)`);
  }

  // A declared content-length over the ceiling is refused before any read.
  let readers = 0;
  const declared: McpFetch = async () => ({
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-length' ? String(64 * 1024 * 1024) : null),
    },
    body: {
      getReader: () => { readers += 1; throw new Error('must not be read'); },
      cancel: async () => {},
    } as unknown as ReadableStream<Uint8Array>,
    text: async () => '',
  });
  await assert.rejects(
    listMcpTools(httpRecord(), { fetch: declared }),
    (error: unknown) => error instanceof McpError && error.code === 'bad-response',
  );
  assert.equal(readers, 0, 'the body is never read when its declared length is over the ceiling');
});

test('mcp http: concurrent sessions are bounded per server and globally, excess is busy', async () => {
  const limiter = new McpHttpConcurrencyLimiter({ global: 2, perServer: 1, maxQueue: 1 });
  let started = 0;
  const hanging: McpFetch = (_url, init) => new Promise((_resolve, reject) => {
    started += 1;
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const recordA = httpRecord();
  const recordB = httpRecord({ id: 'other.node' });
  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();
  const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 10); });

  const p1 = listMcpTools(recordA, { fetch: hanging, concurrency: limiter, signal: c1.signal });
  const p2 = listMcpTools(recordA, { fetch: hanging, concurrency: limiter, signal: c2.signal });
  const p3 = listMcpTools(recordB, { fetch: hanging, concurrency: limiter, signal: c3.signal });
  await tick();
  assert.equal(started, 2, 'one session per server runs; the second call to A queues');
  await assert.rejects(
    listMcpTools(recordB, { fetch: hanging, concurrency: limiter }),
    (error: unknown) => error instanceof McpError && error.code === 'busy',
    'a full queue refuses with the classifiable busy code',
  );

  c1.abort();
  await assert.rejects(p1, (error: unknown) => error instanceof McpError && error.code === 'cancelled');
  await tick();
  assert.equal(started, 3, 'the queued session starts when a slot frees');
  c2.abort();
  c3.abort();
  await assert.rejects(p2, (error: unknown) => error instanceof McpError && error.code === 'cancelled');
  await assert.rejects(p3, (error: unknown) => error instanceof McpError && error.code === 'cancelled');
});

test('mcp http: a queued session that waits too long or is cancelled settles classified', async () => {
  const limiter = new McpHttpConcurrencyLimiter({ global: 1, perServer: 1, maxQueue: 4 });
  const release = await limiter.acquire('a.node', undefined, 1_000);
  await assert.rejects(
    limiter.acquire('a.node', undefined, 30),
    (error: unknown) => error instanceof McpError && error.code === 'busy',
  );
  const controller = new AbortController();
  const queued = limiter.acquire('a.node', controller.signal, 5_000);
  controller.abort();
  await assert.rejects(
    queued,
    (error: unknown) => error instanceof McpError && error.code === 'cancelled',
  );
  release();
  const again = await limiter.acquire('a.node', undefined, 1_000);
  again();
});

test('mcp: trustedReadOnlyTools is local configuration, validated and round-tripped', async () => {
  const parsed = httpRecord({ trustedReadOnlyTools: [' get_post ', 'get_post', 'run_status'] });
  assert.deepEqual(parsed.trustedReadOnlyTools, ['get_post', 'run_status']);
  assert.deepEqual(httpRecord().trustedReadOnlyTools, [], 'absent means nothing is trusted');
  for (const bad of ['get_post', [42], [''], ['x'.repeat(129)], Array.from({ length: 65 }, (_, i) => `t${i}`)]) {
    assert.throws(
      () => httpRecord({ trustedReadOnlyTools: bad }),
      (error: unknown) => error instanceof McpManifestError && /trustedReadOnlyTools/.test(error.message),
      JSON.stringify(bad).slice(0, 60),
    );
  }

  const { fetchImpl } = fakeServer();
  const registry = new McpRegistry({ fetch: fetchImpl });
  const record = registry.install(httpManifest({ trustedReadOnlyTools: ['get_post'] }));
  assert.deepEqual(mcpServerView(record).trustedReadOnlyTools, ['get_post'],
    'the view shows the local trust list; it is not a secret');
  const restored = new McpRegistry({ fetch: fetchImpl });
  assert.equal(restored.restore(registry.exportRecords()), 1);
  assert.deepEqual(restored.get('home.node')?.trustedReadOnlyTools, ['get_post'],
    'the trust list survives a persistence round-trip');
});
