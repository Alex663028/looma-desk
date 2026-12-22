// Minimal MCP client over stdio (JSON-RPC 2.0, one message per line).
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

export interface McpClientConfig {
  /** injectable for tests; defaults to node's own spawn */
  spawn?: McpSpawn;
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
  notify(method: string, params?: unknown): void;
  close(): void;
}

async function withSession<T>(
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

async function handshake(session: McpSession): Promise<void> {
  const result = await session.request('initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'looma-desk', version: APP_VERSION },
  });
  if (!isPlainObject(result)) {
    throw new McpError('bad-response', 'the MCP server returned an invalid initialize result');
  }
  session.notify('notifications/initialized');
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
