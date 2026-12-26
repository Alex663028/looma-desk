// Minimal MCP client over stdio and Streamable HTTP (JSON-RPC 2.0).
//
// One short-lived session per operation: spawn the declared command, initialize,
// perform the one request (tools/list or tools/call), then kill the child. No state
// survives between calls, so a server that hung or crashed cannot poison the next
// attempt, and disabling or shutting down the app never leaves a process behind.
//
// Like the plugin boundary, the child receives a filtered environment: an API key
// exported into the launching shell is not handed to third-party code by default.
// Anything the server needs explicitly is named in its manifest.
import { spawn as nodeSpawn } from 'node:child_process';
import { basename } from 'node:path';
import { tmpdir } from 'node:os';
import type { McpCallResult, McpServerManifestFields, McpToolAnnotations, McpToolInfo } from '../../contracts/domain.ts';
import { APP_VERSION } from '../../contracts/domain.ts';
import { isSafeArgument } from '../agents/catalog.ts';
import { childEnvironment } from '../child-env.ts';
import { killProcessTree, processGroupSpawnOptions } from '../process-tree.ts';
import { resolveSandboxedSpawn, SandboxUnavailableError } from '../sandbox.ts';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

/** Longest single line accepted from a server, so one bad write cannot blow up a parse. */
const MAX_LINE_CHARS = 1024 * 1024;
/** Total stdout accepted during one session. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Stderr is kept only to explain a failure; anything longer is not a diagnosis. */
const MAX_STDERR_BYTES = 8 * 1024;
/** Tool output is shown in the interface and fed to a model, so it is bounded. */
const MAX_RESULT_CHARS = 32 * 1024;
const MAX_TOOL_PAGES = 10;
const MAX_TOOL_NAME_LENGTH = 128;

export type McpSpawn = typeof nodeSpawn;

/** The slice of fetch the HTTP transport uses; injectable for tests. */
export type McpFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface McpClientConfig {
  /** injectable for tests; defaults to node's own spawn */
  spawn?: McpSpawn;
  /** injectable for tests; defaults to the global fetch */
  fetch?: McpFetch;
  /** extra environment for tests; merged over the filtered inherited one */
  env?: Record<string, string | undefined>;
  /** stops an in-flight session (disable, remove or shutdown) */
  signal?: AbortSignal;
  /** OS rules to apply when launching; defaults to the running platform */
  platform?: NodeJS.Platform;
}

export interface McpSpawnInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

const WINDOWS_SHIM = /\.(cmd|bat)$/i;

/**
 * Decides how a declared server is launched.
 *
 * On Windows an npm-installed server is usually a `.cmd` shim (npx.cmd, a package's
 * bin wrapper), and Node refuses to spawn a `.cmd`/`.bat` directly with EINVAL since
 * the 2024 shell-injection fix. Those go through cmd.exe with the same rule the agent
 * installer uses: an argument cmd.exe could reinterpret (`& | < > ^ % "` and newlines)
 * is refused before any process is created, because no quoting scheme holds for every
 * shim. The manifest already refuses control characters; this adds the metacharacters
 * that only matter on the cmd.exe path.
 */
export function resolveMcpSpawn(
  record: Pick<McpServerManifestFields, 'command' | 'args'>,
  platform: NodeJS.Platform = process.platform,
  comspec?: string,
): McpSpawnInvocation {
  if (platform !== 'win32' || !WINDOWS_SHIM.test(record.command)) {
    return { command: record.command, args: [...record.args], windowsVerbatimArguments: false };
  }
  const unsafe = [record.command, ...record.args].filter((part) => !isSafeArgument(part));
  if (unsafe.length > 0) {
    const shown = unsafe.map((part) => JSON.stringify(part)).join(' ');
    throw new McpError(
      'configuration',
      `the MCP server command or arguments contain characters cmd.exe would interpret: ${shown}`,
    );
  }
  // Each part gets its own quotes (enough for paths with spaces) and the whole line
  // gets the one outer pair that `/s` strips. windowsVerbatimArguments stops Node
  // from re-quoting a line that is already quoted the way cmd wants.
  const line = [record.command, ...record.args].map((part) => `"${part}"`).join(' ');
  return {
    command: comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * One MCP failure, classified by code.
 *
 * `safeToDisplay` is set because every message is composed here from fixed text and
 * bounded server prose: the interface may show it instead of "request failed".
 */
export class McpError extends Error {
  code: string;
  readonly safeToDisplay = true;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

/**
 * The environment an MCP server may see.
 *
 * Not a sandbox: a child process can open any file its user can. What this buys is
 * that a credential-shaped variable from the launching shell is not silently handed
 * to third-party code. Names are filtered, so it is a default rather than a guarantee.
 */
export function mcpEnvironment(
  inherited: Record<string, string | undefined> = process.env,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  return childEnvironment(inherited, extra);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface McpSession {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void | Promise<void>;
  close(): void;
}

async function withSession<T>(
  record: McpServerManifestFields & { sandboxed?: boolean },
  config: McpClientConfig,
  run: (session: McpSession) => Promise<T>,
): Promise<T> {
  if (record.transport === 'http') return await withHttpSession(record, config, run);
  return await withStdioSession(record, config, run);
}

async function withStdioSession<T>(
  record: McpServerManifestFields & { sandboxed?: boolean },
  config: McpClientConfig,
  run: (session: McpSession) => Promise<T>,
): Promise<T> {
  if (config.signal?.aborted) throw new McpError('cancelled', 'the MCP session was stopped');
  const spawnImpl = config.spawn ?? nodeSpawn;
  const env = mcpEnvironment(process.env, { ...config.env, ...record.env });
  const comspec = Object.entries(env).find(([name]) => name.toLowerCase() === 'comspec')?.[1];
  let invocation = resolveMcpSpawn(record, config.platform, comspec);
  const cwd = record.workdir ?? tmpdir();
  if (record.sandboxed) {
    try {
      invocation = {
        ...resolveSandboxedSpawn({
          command: invocation.command,
          args: invocation.args,
          workdir: cwd,
          ...(config.platform ? { platform: config.platform } : {}),
        }),
        windowsVerbatimArguments: false,
      };
    } catch (e) {
      if (e instanceof SandboxUnavailableError) throw new McpError('sandbox-unavailable', e.message);
      throw e;
    }
  }
  const child = spawnImpl(invocation.command, invocation.args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    ...processGroupSpawnOptions(config.platform),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdout = child.stdout;
  const stdin = child.stdin;
  if (!stdout || !stdin) {
    killProcessTree(child, config.platform);
    throw new McpError('configuration', 'the MCP server process has no stdio pipes');
  }

  let settled = false;
  let terminal: McpError | null = null;
  let carry = '';
  let stdoutBytes = 0;
  let stderr = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: McpError) => void }>();

  const kill = (): void => {
    // 'SIGKILL' is not a Windows signal; node maps it to TerminateProcess, which is
    // the only way to stop a child that ignores the polite one.
    killProcessTree(child, config.platform);
  };

  const timer = setTimeout(() => {
    failAll(new McpError('timeout', `the MCP server did not answer within ${record.timeoutMs} ms`));
  }, record.timeoutMs);
  timer.unref?.();

  const onAbort = (): void => failAll(new McpError('cancelled', 'the MCP session was stopped'));
  const cleanup = (): void => {
    clearTimeout(timer);
    config.signal?.removeEventListener('abort', onAbort);
  };

  function failAll(error: McpError): void {
    if (settled) return;
    settled = true;
    terminal = error;
    cleanup();
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    kill();
  }

  const sendError = (id: unknown, code: number, message: string): void => {
    try {
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
    } catch { /* the session settles through close/exit */ }
  };

  const handleMessage = (message: unknown): void => {
    if (!isPlainObject(message)) {
      failAll(new McpError('bad-response', 'the MCP server wrote a message that is not a JSON object'));
      return;
    }
    if (typeof message['method'] === 'string') {
      // A server notification has no id and is ignored. A server-initiated request is
      // answered with the JSON-RPC method-not-found error rather than left hanging.
      if (message['id'] !== undefined && message['id'] !== null) {
        sendError(message['id'], -32601, 'Method not supported');
      }
      return;
    }
    const id = message['id'];
    if (typeof id !== 'number') return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if ('error' in message && message['error'] !== undefined && message['error'] !== null) {
      const error = message['error'];
      const text = isPlainObject(error) && typeof error['message'] === 'string'
        ? error['message']
        : 'the MCP server reported an error';
      entry.reject(new McpError('server', text.slice(0, 300)));
      return;
    }
    entry.resolve(message['result'] ?? null);
  };

  const request = (method: string, params: unknown): Promise<unknown> => {
    if (settled) return Promise.reject(terminal ?? new McpError('bad-response', 'the MCP session is closed'));
    const id = nextId;
    nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (e) {
        pending.delete(id);
        reject(new McpError('bad-response', `could not write to the MCP server: ${e instanceof Error ? e.message : String(e)}`));
      }
    });
  };

  const notify = (method: string, params?: unknown): void => {
    if (settled) return;
    try {
      const message: Record<string, unknown> = { jsonrpc: '2.0', method };
      if (params !== undefined) message['params'] = params;
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch { /* the session settles through close/exit */ }
  };

  const close = (): void => failAll(new McpError('cancelled', 'the MCP session was closed'));
  const session: McpSession = { request, notify, close };

  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    if (settled) return;
    stdoutBytes += Buffer.byteLength(chunk, 'utf8');
    if (stdoutBytes > MAX_OUTPUT_BYTES) {
      failAll(new McpError('bad-response', `the MCP server wrote more than ${MAX_OUTPUT_BYTES} bytes`));
      return;
    }
    carry += chunk;
    for (;;) {
      const newline = carry.indexOf('\n');
      if (newline < 0) break;
      const line = carry.slice(0, newline).replace(/\r$/, '');
      carry = carry.slice(newline + 1);
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        failAll(new McpError('bad-response', 'the MCP server wrote a line that is not JSON'));
        return;
      }
      handleMessage(parsed);
      if (settled) return;
    }
    if (carry.length > MAX_LINE_CHARS) {
      failAll(new McpError('bad-response', `the MCP server wrote a line longer than ${MAX_LINE_CHARS} characters`));
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_BYTES);
  });

  child.on('error', (error: Error) => {
    failAll(new McpError('configuration', `could not start ${basename(record.command)}: ${error.message}`));
  });

  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    if (settled) return;
    if (carry.trim()) {
      const line = carry.replace(/\r$/, '');
      carry = '';
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        failAll(new McpError('bad-response', 'the MCP server wrote a line that is not JSON'));
        return;
      }
      handleMessage(parsed);
      if (settled) return;
    }
    const lastLine = stderr.trim().split('\n').filter((line) => line.trim()).pop() ?? '';
    const why = code === 0 || code === null
      ? `the MCP server exited${signal ? ` on ${signal}` : ''} without answering`
      : `the MCP server exited with code ${code}${lastLine ? `: ${lastLine.slice(0, 200)}` : ''}`;
    failAll(new McpError('bad-response', why));
  });

  // A server that closes its stdin early is not a failure by itself; the answer may
  // already be on its way. Record the error so no unhandled 'error' event escapes.
  stdin.on('error', () => { /* reported through close/exit */ });
  config.signal?.addEventListener('abort', onAbort);

  try {
    await handshake(session);
    return await run(session);
  } finally {
    close();
  }
}


/**
 * One short-lived Streamable HTTP session against a remote MCP endpoint.
 *
 * Same shape as the stdio session: initialize, one operation, done; no state
 * survives between calls. The endpoint may answer a POST with a plain JSON body
 * or an SSE stream carrying the response among notifications; both are read
 * under the same byte ceiling as stdio output. A session id the server assigns
 * is echoed back on every later request, as the transport requires.
 */
async function withHttpSession<T>(
  record: McpServerManifestFields & { sandboxed?: boolean },
  config: McpClientConfig,
  run: (session: McpSession) => Promise<T>,
): Promise<T> {
  if (config.signal?.aborted) throw new McpError('cancelled', 'the MCP session was stopped');
  if (!record.url) throw new McpError('configuration', 'the MCP server has no url');
  const url = record.url;
  const host = (() => { try { return new URL(url).host; } catch { return 'the remote MCP server'; } })();
  const fetchImpl: McpFetch = config.fetch ?? ((u, init) => fetch(u, init));
  const controller = new AbortController();
  let timedOut = false;
  let closed = false;
  let nextId = 1;
  let sessionId: string | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, record.timeoutMs);
  timer.unref?.();
  const onAbort = (): void => controller.abort();
  config.signal?.addEventListener('abort', onAbort);

  const classify = (error: unknown): McpError => {
    if (error instanceof McpError) return error;
    if (timedOut) return new McpError('timeout', `the MCP server did not answer within ${record.timeoutMs} ms`);
    if (closed || config.signal?.aborted || controller.signal.aborted) {
      return new McpError('cancelled', 'the MCP session was stopped');
    }
    const detail = error instanceof Error ? error.message : String(error);
    return new McpError('unreachable', `could not reach the MCP server at ${host}: ${detail.slice(0, 200)}`);
  };

  const post = async (payload: Record<string, unknown>): Promise<{ status: number; contentType: string; body: string }> => {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          ...record.headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MCP_PROTOCOL_VERSION,
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error) {
      throw classify(error);
    }
    const assigned = response.headers.get('mcp-session-id');
    if (assigned) sessionId = assigned;
    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      throw classify(error);
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_OUTPUT_BYTES) {
      throw new McpError('bad-response', `the MCP server wrote more than ${MAX_OUTPUT_BYTES} bytes`);
    }
    return {
      status: response.status,
      contentType: (response.headers.get('content-type') ?? '').toLowerCase(),
      body,
    };
  };

  /** Finds the JSON-RPC response for `id` in a JSON or SSE body. */
  const extractResponse = (contentType: string, body: string, id: number): Record<string, unknown> => {
    const candidates: unknown[] = [];
    if (contentType.includes('text/event-stream')) {
      for (const line of body.split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          candidates.push(JSON.parse(data));
        } catch {
          throw new McpError('bad-response', 'the MCP server sent an SSE event that is not JSON');
        }
      }
    } else if (body.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new McpError('bad-response', 'the MCP server sent a response that is not JSON');
      }
      if (Array.isArray(parsed)) candidates.push(...parsed);
      else candidates.push(parsed);
    }
    for (const candidate of candidates) {
      if (!isPlainObject(candidate)) continue;
      if (typeof candidate['method'] === 'string') continue; // notification or server request
      if (candidate['id'] === id) return candidate;
    }
    throw new McpError('bad-response', 'the MCP server response carried no answer to the request');
  };

  const session: McpSession = {
    async request(method: string, params: unknown): Promise<unknown> {
      const id = nextId;
      nextId += 1;
      const { status, contentType, body } = await post({ jsonrpc: '2.0', id, method, params });
      if (status < 200 || status >= 300) {
        const snippet = body.trim().slice(0, 200);
        throw new McpError('server', `the MCP server at ${host} answered HTTP ${status}${snippet ? `: ${snippet}` : ''}`);
      }
      const message = extractResponse(contentType, body, id);
      if ('error' in message && message['error'] !== undefined && message['error'] !== null) {
        const error = message['error'];
        const text = isPlainObject(error) && typeof error['message'] === 'string'
          ? error['message']
          : 'the MCP server reported an error';
        throw new McpError('server', text.slice(0, 300));
      }
      return message['result'] ?? null;
    },
    async notify(method: string, params?: unknown): Promise<void> {
      const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
      if (params !== undefined) payload['params'] = params;
      const { status } = await post(payload);
      // 202 Accepted with no body is the transport's answer to a notification;
      // any 2xx is fine, anything else means the session is not established.
      if (status < 200 || status >= 300) {
        throw new McpError('server', `the MCP server at ${host} answered HTTP ${status} to a notification`);
      }
    },
    close(): void {
      closed = true;
      controller.abort();
    },
  };

  try {
    await handshake(session);
    return await run(session);
  } catch (error) {
    throw classify(error);
  } finally {
    closed = true;
    clearTimeout(timer);
    config.signal?.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

async function handshake(session: McpSession): Promise<void> {
  const result = await session.request('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'looma-desk', version: APP_VERSION },
  });
  if (!isPlainObject(result)) {
    throw new McpError('bad-response', 'the MCP server returned an invalid initialize result');
  }
  await session.notify('notifications/initialized');
}

function parseAnnotations(raw: unknown): McpToolAnnotations | null {
  if (!isPlainObject(raw)) return null;
  const hint = (key: string): boolean | undefined =>
    typeof raw[key] === 'boolean' ? raw[key] as boolean : undefined;
  const annotations: McpToolAnnotations = {
    ...(hint('readOnlyHint') !== undefined ? { readOnly: hint('readOnlyHint') } : {}),
    ...(hint('destructiveHint') !== undefined ? { destructive: hint('destructiveHint') } : {}),
    ...(hint('idempotentHint') !== undefined ? { idempotent: hint('idempotentHint') } : {}),
    ...(hint('openWorldHint') !== undefined ? { openWorld: hint('openWorldHint') } : {}),
  };
  return Object.keys(annotations).length > 0 ? annotations : null;
}

/** Lists every tool the server advertises, following `nextCursor` pages. */
export async function listMcpTools(
  record: McpServerManifestFields & { sandboxed?: boolean },
  config: McpClientConfig = {},
): Promise<McpToolInfo[]> {
  return await withSession(record, config, async (session) => {
    const tools: McpToolInfo[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await session.request('tools/list', cursor ? { cursor } : {});
      if (!isPlainObject(result)) {
        throw new McpError('bad-response', 'the MCP server returned an invalid tools/list result');
      }
      const list = result['tools'];
      if (!Array.isArray(list)) {
        throw new McpError('bad-response', 'tools/list did not return a tools array');
      }
      for (const raw of list) {
        if (!isPlainObject(raw)) continue;
        const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
        if (!name || name.length > MAX_TOOL_NAME_LENGTH || seen.has(name)) continue;
        seen.add(name);
        const description = typeof raw['description'] === 'string' ? raw['description'].trim().slice(0, 500) : '';
        const schema = isPlainObject(raw['inputSchema']) ? raw['inputSchema'] : null;
        tools.push({ name, description, inputSchema: schema, annotations: parseAnnotations(raw['annotations']) });
      }
      const next = result['nextCursor'];
      if (typeof next !== 'string' || !next) break;
      cursor = next;
    }
    return tools;
  });
}

/** Calls one tool and flattens the MCP content array into displayable text. */
export async function callMcpTool(
  record: McpServerManifestFields & { sandboxed?: boolean },
  tool: string,
  args: Record<string, unknown> | undefined,
  config: McpClientConfig = {},
): Promise<McpCallResult> {
  const name = tool.trim();
  if (!name) throw new McpError('configuration', 'A tool name is required');
  return await withSession(record, config, async (session) => {
    const result = await session.request('tools/call', { name, arguments: args ?? {} });
    if (!isPlainObject(result)) {
      throw new McpError('bad-response', 'the MCP server returned an invalid tools/call result');
    }
    const isError = result['isError'] === true;
    const parts: string[] = [];
    const content = result['content'];
    if (Array.isArray(content)) {
      for (const item of content) {
        if (!isPlainObject(item)) continue;
        if (item['type'] === 'text' && typeof item['text'] === 'string') {
          parts.push(item['text']);
        } else if (typeof item['type'] === 'string') {
          parts.push(`[${item['type']}]`);
        }
      }
    }
    if (parts.length === 0 && result['structuredContent'] !== undefined) {
      try {
        parts.push(JSON.stringify(result['structuredContent']));
      } catch { /* not serialisable; report empty output */ }
    }
    const text = parts.join('\n').slice(0, MAX_RESULT_CHARS);
    return { text, isError };
  });
}
