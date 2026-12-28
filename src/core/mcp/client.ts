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
import {
  createSandboxWorkdir, resolveSandboxedSpawn, SandboxUnavailableError,
  type SandboxWorkdir,
} from '../sandbox.ts';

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
/** Redirects followed per HTTP request before the endpoint is refused. */
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type McpSpawn = typeof nodeSpawn;

/**
 * The slice of fetch the HTTP transport uses; injectable for tests.
 *
 * `redirect: 'manual'` is part of the contract, not a hint: the client follows
 * redirects itself so every hop can be checked (protocol, downgrade, credential
 * stripping) instead of fetch silently re-sending declared headers — an
 * Authorization token — to whatever origin the endpoint names. `body` is the
 * response stream read under the byte ceiling; an injected fetch that omits it
 * falls back to `text()`, which only tests do.
 */
export type McpFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: 'manual';
}) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

export interface McpClientConfig {
  /** injectable for tests; defaults to node's own spawn */
  spawn?: McpSpawn;
  /** injectable for tests; defaults to the global fetch */
  fetch?: McpFetch;
  /** HTTP session concurrency limiter; defaults to the shared process-wide one */
  concurrency?: McpHttpConcurrencyLimiter;
  /** extra environment for tests; merged over the filtered inherited one */
  env?: Record<string, string | undefined>;
  /** stops an in-flight session (disable, remove or shutdown) */
  signal?: AbortSignal;
  /** OS rules to apply when launching; defaults to the running platform */
  platform?: NodeJS.Platform;
  /** base for a sandboxed server's private default workdir; defaults to the OS temp dir */
  sandboxBaseDir?: string;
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

/** Default ceilings on concurrent Streamable HTTP sessions. */
export const MCP_HTTP_CONCURRENCY = {
  /** sessions in flight across every http server */
  global: 8,
  /** sessions in flight against one server */
  perServer: 4,
  /** sessions allowed to wait for a slot; beyond this, callers are refused */
  maxQueue: 32,
} as const;

interface ConcurrencyWaiter {
  serverKey: string;
  grant: () => void;
  settled: boolean;
}

/**
 * Bounds how many HTTP sessions run at once, globally and per server.
 *
 * Every session is a short initialize/request exchange, but nothing else stops
 * a fan-out of agent turns from opening unbounded sockets (and unbounded
 * response buffers) against one endpoint. Callers beyond the ceilings queue
 * FIFO up to a bounded queue; a caller that cannot queue, or whose wait
 * outlasts its own session timeout, is refused with the classifiable `busy`
 * code instead of hanging. Cancellation while queued settles as `cancelled`,
 * like cancellation mid-session.
 */
export class McpHttpConcurrencyLimiter {
  private active = 0;
  private readonly perServerActive = new Map<string, number>();
  private queue: ConcurrencyWaiter[] = [];
  private readonly limits: { global: number; perServer: number; maxQueue: number };

  constructor(limits: { global?: number; perServer?: number; maxQueue?: number } = {}) {
    this.limits = {
      global: limits.global ?? MCP_HTTP_CONCURRENCY.global,
      perServer: limits.perServer ?? MCP_HTTP_CONCURRENCY.perServer,
      maxQueue: limits.maxQueue ?? MCP_HTTP_CONCURRENCY.maxQueue,
    };
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isInteger(value) || value < 0 || (name !== 'maxQueue' && value < 1)) {
        throw new McpError('configuration', `MCP http concurrency limit ${name} must be a positive whole number`);
      }
    }
  }

  private canRun(serverKey: string): boolean {
    return this.active < this.limits.global
      && (this.perServerActive.get(serverKey) ?? 0) < this.limits.perServer;
  }

  private take(serverKey: string): () => void {
    this.active += 1;
    this.perServerActive.set(serverKey, (this.perServerActive.get(serverKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const remaining = (this.perServerActive.get(serverKey) ?? 1) - 1;
      if (remaining <= 0) this.perServerActive.delete(serverKey);
      else this.perServerActive.set(serverKey, remaining);
      this.pump();
    };
  }

  /** Grants slots to queued waiters whose ceilings now allow it, oldest first. */
  private pump(): void {
    for (;;) {
      const index = this.queue.findIndex((waiter) => !waiter.settled && this.canRun(waiter.serverKey));
      if (index < 0) return;
      const [waiter] = this.queue.splice(index, 1);
      waiter!.grant();
    }
  }

  /**
   * Waits for a session slot against `serverKey`. Resolves with the release
   * function, which the caller must invoke when the session ends.
   */
  acquire(serverKey: string, signal: AbortSignal | undefined, waitMs: number): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new McpError('cancelled', 'the MCP session was stopped'));
    }
    // A caller that can run now does not queue behind waiters blocked only by
    // their own per-server ceiling; a caller that cannot run queues, bounded.
    // (A queued waiter's own deadline bounds any starvation this allows.)
    if (this.canRun(serverKey)) {
      return Promise.resolve(this.take(serverKey));
    }
    if (this.queue.length >= this.limits.maxQueue) {
      return Promise.reject(new McpError(
        'busy',
        `too many concurrent MCP http sessions (${this.limits.global} global, `
        + `${this.limits.perServer} per server); try again shortly`,
      ));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: ConcurrencyWaiter = {
        serverKey,
        settled: false,
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup();
          resolve(this.take(serverKey));
        },
      };
      const timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.queue = this.queue.filter((entry) => entry !== waiter);
        cleanup();
        reject(new McpError(
          'busy',
          `no MCP http session slot freed within ${waitMs} ms `
          + `(${this.limits.global} global, ${this.limits.perServer} per server)`,
        ));
      }, waitMs);
      timer.unref?.();
      const onAbort = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.queue = this.queue.filter((entry) => entry !== waiter);
        cleanup();
        reject(new McpError('cancelled', 'the MCP session was stopped'));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
      // The queue may hold only waiters blocked by their per-server ceiling;
      // this caller might still fit under both ceilings.
      this.pump();
    });
  }
}

/** The limiter every HTTP session shares unless a caller injects its own. */
const sharedHttpConcurrency = new McpHttpConcurrencyLimiter();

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
  if (record.transport === 'http') {
    // The slot is held for the whole session and released however it ends, so
    // a hung endpoint occupies its share of the ceiling until its timeout.
    const limiter = config.concurrency ?? sharedHttpConcurrency;
    const release = await limiter.acquire(record.serverId, config.signal, record.timeoutMs);
    try {
      return await withHttpSession(record, config, run);
    } finally {
      release();
    }
  }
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
  // A sandboxed server with no declared workdir runs in a private
  // per-instance directory, never the temp root: the sandbox grants its
  // working directory read-write (FullControl on Windows), so defaulting to
  // tmpdir() would grant the whole shared temp area. An unsandboxed server
  // already runs as the user, so its historical temp cwd grants nothing.
  let sandboxWorkdir: SandboxWorkdir | null = null;
  let cwd = record.workdir ?? tmpdir();
  if (record.sandboxed) {
    try {
      if (!record.workdir) {
        sandboxWorkdir = createSandboxWorkdir(
          `mcp-${record.serverId}`,
          ...(config.sandboxBaseDir ? [config.sandboxBaseDir] : []),
        );
        cwd = sandboxWorkdir.path;
      }
      // Scratch files belong in the one granted directory. Redirecting the
      // temp variables (over any manifest value) keeps a well-behaved server
      // working without reopening the shared temp area.
      env['TEMP'] = cwd;
      env['TMP'] = cwd;
      env['TMPDIR'] = cwd;
      invocation = {
        ...resolveSandboxedSpawn({
          command: invocation.command,
          args: invocation.args,
          workdir: cwd,
          ownerId: `mcp-${record.serverId}`,
          ...(config.platform ? { platform: config.platform } : {}),
        }),
        windowsVerbatimArguments: false,
      };
    } catch (e) {
      sandboxWorkdir?.dispose();
      if (e instanceof SandboxUnavailableError) throw new McpError('sandbox-unavailable', e.message);
      throw e;
    }
  }
  let child;
  try {
    child = spawnImpl(invocation.command, invocation.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      ...processGroupSpawnOptions(config.platform),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    sandboxWorkdir?.dispose();
    throw e;
  }
  const stdout = child.stdout;
  const stdin = child.stdin;
  if (!stdout || !stdin) {
    killProcessTree(child, config.platform);
    sandboxWorkdir?.dispose();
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
    // The session is over and the child is being killed; its private
    // directory goes with it (dispose retries while the process exits).
    sandboxWorkdir?.dispose();
  };

  function failAll(error: McpError): void {
    if (settled) return;
    settled = true;
    terminal = error;
    // Kill before cleanup disposes the private workdir: a still-running
    // child locks its cwd on Windows and the removal would have to retry.
    kill();
    cleanup();
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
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
 * incrementally under the same byte ceiling as stdio output, and cut off the
 * moment they cross it. A session id the server assigns is echoed back on
 * every later request to the origin that assigned it, as the transport
 * requires. Redirects are followed manually with per-hop checks (see `post`),
 * and concurrent sessions are bounded by McpHttpConcurrencyLimiter.
 */
async function withHttpSession<T>(
  record: McpServerManifestFields & { sandboxed?: boolean },
  config: McpClientConfig,
  run: (session: McpSession) => Promise<T>,
): Promise<T> {
  if (config.signal?.aborted) throw new McpError('cancelled', 'the MCP session was stopped');
  if (!record.url) throw new McpError('configuration', 'the MCP server has no url');
  const url = record.url;
  let endpoint: URL;
  try {
    endpoint = new URL(url);
  } catch {
    throw new McpError('configuration', 'the MCP server url is not a valid URL');
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new McpError('configuration', 'the MCP server url must use http or https');
  }
  const host = endpoint.host;
  const fetchImpl: McpFetch = config.fetch ?? ((u, init) => fetch(u, init));
  const controller = new AbortController();
  let timedOut = false;
  let closed = false;
  let nextId = 1;
  let sessionId: string | null = null;
  // The origin that assigned the session id. A session id is a credential for
  // that origin; it is never replayed to a different one after a redirect.
  let sessionOrigin: string | null = null;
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

  /** Drops a response body unread; a redirect's body is never the answer. */
  const discardBody = async (response: Awaited<ReturnType<McpFetch>>): Promise<void> => {
    try {
      await response.body?.cancel();
    } catch { /* the connection settles through the abort signal */ }
  };

  /**
   * Reads a response body under the byte ceiling, counting as bytes arrive.
   *
   * The whole body is never buffered first and measured after: a hostile or
   * broken endpoint streaming without end is cut off at the ceiling — reader
   * cancelled, session aborted — having held at most the ceiling in memory.
   * JSON and SSE answers share this path, so both are bounded the same way.
   */
  const readBodyLimited = async (response: Awaited<ReturnType<McpFetch>>): Promise<string> => {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_OUTPUT_BYTES) {
      await discardBody(response);
      controller.abort();
      throw new McpError('bad-response', `the MCP server wrote more than ${MAX_OUTPUT_BYTES} bytes`);
    }
    if (response.body === null) return '';
    if (response.body === undefined) {
      // An injected fetch without a stream (tests only); the real fetch
      // always provides one. The ceiling still applies to what it returns.
      let body: string;
      try {
        body = await response.text();
      } catch (error) {
        throw classify(error);
      }
      if (Buffer.byteLength(body, 'utf8') > MAX_OUTPUT_BYTES) {
        controller.abort();
        throw new McpError('bad-response', `the MCP server wrote more than ${MAX_OUTPUT_BYTES} bytes`);
      }
      return body;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let body = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_OUTPUT_BYTES) {
          await reader.cancel().catch(() => { /* already failing the session */ });
          controller.abort();
          throw new McpError('bad-response', `the MCP server wrote more than ${MAX_OUTPUT_BYTES} bytes`);
        }
        body += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      throw classify(error);
    } finally {
      reader.releaseLock();
    }
    return body + decoder.decode();
  };

  // Header names that must not cross to another origin on a redirect: every
  // manifest-declared header (values are credentials), plus the well-known
  // credential headers and the session id, whatever case they were written in.
  const sensitiveHeaders = new Set([
    ...Object.keys(record.headers).map((name) => name.toLowerCase()),
    'authorization', 'proxy-authorization', 'cookie', 'mcp-session-id',
  ]);

  const post = async (payload: Record<string, unknown>): Promise<{ status: number; contentType: string; body: string }> => {
    const body = JSON.stringify(payload);
    let current = endpoint;
    let headers: Record<string, string> = {
      ...record.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...(sessionId && sessionOrigin === endpoint.origin
        ? { 'mcp-session-id': sessionId }
        : {}),
    };
    // Redirects are followed by hand, at most MAX_REDIRECTS hops, re-POSTing
    // the same JSON-RPC body (a browser's 301/302/303 method rewrite to GET
    // would break an endpoint that merely moved its path). Every hop is
    // checked before anything is sent to it: http/https only, no credentials
    // in the URL, no https-to-http downgrade, and crossing to another origin
    // strips every credential header — the declared token belongs to the
    // configured endpoint, not to wherever it points. Each post starts again
    // at the configured URL, so a redirect target never becomes the endpoint
    // the credentials are attached to.
    for (let hop = 0; ; hop += 1) {
      let response: Awaited<ReturnType<McpFetch>>;
      try {
        response = await fetchImpl(current.toString(), {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          redirect: 'manual',
        });
      } catch (error) {
        throw classify(error);
      }
      const location = response.headers.get('location');
      if (!REDIRECT_STATUSES.has(response.status) || !location) {
        const assigned = response.headers.get('mcp-session-id');
        if (assigned) {
          sessionId = assigned;
          sessionOrigin = current.origin;
        }
        return {
          status: response.status,
          contentType: (response.headers.get('content-type') ?? '').toLowerCase(),
          body: await readBodyLimited(response),
        };
      }
      await discardBody(response);
      if (hop >= MAX_REDIRECTS) {
        throw new McpError(
          'redirect-refused',
          `the MCP server at ${host} redirected more than ${MAX_REDIRECTS} times`,
        );
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new McpError('redirect-refused', `the MCP server at ${host} sent an invalid redirect location`);
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new McpError(
          'redirect-refused',
          `the MCP server at ${host} redirected to a non-http(s) address, which is refused`,
        );
      }
      if (next.username || next.password) {
        throw new McpError(
          'redirect-refused',
          `the MCP server at ${host} redirected to an address carrying credentials, which is refused`,
        );
      }
      if (current.protocol === 'https:' && next.protocol === 'http:') {
        throw new McpError(
          'redirect-refused',
          `the MCP server at ${host} redirected from https to http, which is refused`,
        );
      }
      if (next.origin !== current.origin) {
        headers = Object.fromEntries(
          Object.entries(headers).filter(([name]) => !sensitiveHeaders.has(name.toLowerCase())),
        );
      }
      current = next;
    }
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
