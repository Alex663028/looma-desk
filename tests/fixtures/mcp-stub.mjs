// A stand-in MCP server for the MCP tests.
//
// Usage: node mcp-stub.mjs <mode>
//
// Each mode exercises one rule the client has to enforce, so the tests prove the
// boundary rather than a happy path: a paginated tool list, noisy notifications, a
// broken line, a crash, a hang, and a protocol-level error.
const mode = process.argv[2] ?? 'normal';

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const TOOLS_PAGE_ONE = [
  {
    name: 'echo',
    description: 'Echo the text back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  { name: 'fail', description: 'Always reports a tool error', annotations: { destructiveHint: true } },
];
const TOOLS_PAGE_TWO = [
  { name: 'env', description: 'Report selected environment variables', annotations: { readOnlyHint: true } },
];

function handle(request) {
  const { id, method, params } = request;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mcp-stub', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    switch (mode) {
      case 'badline':
        process.stdout.write('this is not json\n');
        return;
      case 'die':
        process.stderr.write('stub crashed on purpose\n', () => process.exit(3));
        return;
      case 'slow':
        return;
      case 'error':
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'listing failed on purpose' } });
        return;
      default: {
        // A notification and a server-initiated request must not confuse the client.
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        send({ jsonrpc: '2.0', id: 9001, method: 'roots/list', params: {} });
        const cursor = params?.cursor;
        const result = cursor === 'page2'
          ? { tools: TOOLS_PAGE_TWO }
          : { tools: TOOLS_PAGE_ONE, nextCursor: 'page2' };
        send({ jsonrpc: '2.0', id, result });
      }
    }
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === 'echo') {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `echo:${String(args.text ?? '')}` }] },
      });
      return;
    }
    if (name === 'fail') {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: 'tool failed on purpose' }] },
      });
      return;
    }
    if (name === 'env') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              secret: process.env.LOOMA_TEST_SECRET ?? null,
              allowed: process.env.LOOMA_STUB_ALLOWED ?? null,
              cwd: process.cwd(),
              tmpdir: process.env.TMPDIR ?? process.env.TEMP ?? null,
              hasPath: typeof process.env.PATH === 'string' || typeof process.env.Path === 'string',
            }),
          }],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${name}` } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    // Responses to server-initiated requests carry an id and no method; ignore them.
    if (message.method) handle(message);
  }
});
