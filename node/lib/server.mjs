// looma-node HTTP server: Streamable HTTP MCP with bearer authentication.
//
// Wire shape matches looma's HTTP client (src/core/mcp/client.ts): POST
// JSON-RPC to /mcp, plain JSON responses, an Mcp-Session-Id assigned at
// initialize and echoed by the client afterwards, notifications answered
// 202 with no body. Authentication and the optional IP allowlist are
// checked before the body is read, and every rejection is audited without
// revealing which check failed.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { AuditLog, hashArguments } from './audit.mjs';
import { Scheduler, ToolError, buildTools } from './tools.mjs';

export const NODE_VERSION = '0.1.0';
export const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set([PROTOCOL_VERSION, '2025-03-26', '2024-11-05']);
const MAX_BODY_BYTES = 262144;
const REQUEST_TIMEOUT_MS = 30000;

function tokenMatches(provided, expected) {
  // Hash both sides so timingSafeEqual always compares equal-length values
  // and the comparison leaks neither length nor prefix.
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function normalizeIp(ip) {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/**
 * Creates (but does not start) the node server. Returns the http server
 * plus close() for graceful shutdown; tests listen on an ephemeral port.
 */
export function createNodeServer(config) {
  const audit = new AuditLog(config.dataDir, config.audit.maxBytes);
  const scheduler = new Scheduler(config, audit);
  const tools = buildTools(config, scheduler);
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

  const sendJson = (res, status, payload, extraHeaders = {}) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extraHeaders });
    res.end(body);
  };

  const rpcError = (res, status, id, code, message) => {
    sendJson(res, status, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  };

  async function handleToolCall(res, id, params, remoteIp) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    const tool = typeof name === 'string' ? toolsByName.get(name) : undefined;
    if (!tool) {
      audit.record({ event: 'tool-call', tool: String(name).slice(0, 80), ip: remoteIp, result: 'unknown-tool' });
      rpcError(res, 200, id, -32602, `unknown tool: ${String(name).slice(0, 80)}`);
      return;
    }
    const started = Date.now();
    try {
      const result = await tool.run(args);
      audit.record({
        event: 'tool-call',
        tool: tool.name,
        ip: remoteIp,
        argsHash: hashArguments(args),
        result: 'ok',
        durationMs: Date.now() - started,
      });
      sendJson(res, 200, { jsonrpc: '2.0', id, result });
    } catch (error) {
      const message = error instanceof ToolError ? error.message : 'tool execution failed';
      audit.record({
        event: 'tool-call',
        tool: tool.name,
        ip: remoteIp,
        argsHash: hashArguments(args),
        result: 'error',
        error: message.slice(0, 200),
        durationMs: Date.now() - started,
      });
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: message }], isError: true },
      });
    }
  }

  const server = createServer((req, res) => {
    const remoteIp = normalizeIp(req.socket.remoteAddress ?? '');
    const reject = (status, reason) => {
      audit.record({ event: 'reject', ip: remoteIp, result: reason });
      // One generic body for every auth failure: which check failed, and
      // whether the endpoint exists at all, is not the caller's business.
      sendJson(res, status, { error: status === 401 ? 'unauthorized' : 'forbidden' });
    };

    if (config.ipAllowlist.length > 0 && !config.ipAllowlist.includes(remoteIp)) {
      reject(403, 'ip-not-allowed');
      return;
    }
    const authorization = req.headers.authorization ?? '';
    const provided = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!provided || !tokenMatches(provided, config.token)) {
      reject(401, 'bad-token');
      return;
    }
    if (req.method !== 'POST' || (req.url !== '/mcp' && req.url !== '/')) {
      rpcError(res, 404, null, -32601, 'not found: POST JSON-RPC to /mcp');
      return;
    }

    const chunks = [];
    let bodyBytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      bodyBytes += chunk.length;
      if (bodyBytes > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        audit.record({ event: 'reject', ip: remoteIp, result: 'body-too-large' });
        rpcError(res, 413, null, -32600, `request body over ${MAX_BODY_BYTES} bytes`);
        return;
      }
      let message;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        rpcError(res, 400, null, -32700, 'parse error: body is not JSON');
        return;
      }
      if (typeof message !== 'object' || message === null || Array.isArray(message)) {
        rpcError(res, 400, null, -32600, 'invalid request: expected one JSON-RPC object');
        return;
      }
      const { id, method, params } = message;
      if (typeof method !== 'string') {
        rpcError(res, 400, id ?? null, -32600, 'invalid request: method is required');
        return;
      }
      if (id === undefined || id === null) {
        // Notification (for example notifications/initialized): accepted.
        res.writeHead(202);
        res.end();
        return;
      }
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const negotiated = SUPPORTED_PROTOCOLS.has(requested) ? requested : PROTOCOL_VERSION;
        audit.record({ event: 'initialize', ip: remoteIp, result: 'ok' });
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: {} },
            serverInfo: { name: 'looma-node', version: NODE_VERSION },
          },
        }, { 'mcp-session-id': randomUUID() });
        return;
      }
      if (method === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
          },
        });
        return;
      }
      if (method === 'tools/call') {
        handleToolCall(res, id, params, remoteIp).catch(() => {
          if (!res.headersSent) rpcError(res, 500, id, -32603, 'internal error');
        });
        return;
      }
      rpcError(res, 200, id, -32601, `method not supported: ${method.slice(0, 80)}`);
    });
    req.on('error', () => { /* client went away; nothing to answer */ });
  });

  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;

  return {
    server,
    scheduler,
    audit,
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(config.listen.port, config.listen.host, () => {
          scheduler.start();
          resolveListen(server.address());
        });
      });
    },
    close() {
      scheduler.stop();
      return new Promise((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}
