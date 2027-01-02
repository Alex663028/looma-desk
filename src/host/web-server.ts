// Local UI server: serves the built renderer and a narrow JSON API bound to the
// same AppHost.dispatch used by the desktop window. Loopback only.
//
// Three properties are enforced here rather than documented and hoped for:
//
//   1. The per-launch API token never appears in a document body. A document is
//      served to anyone who asks, so anything inside it is readable by every
//      process on the machine — inlining the token there made it decorative. The
//      renderer receives it in the URL *fragment* instead, which browsers never
//      transmit to a server, so an unauthenticated GET cannot recover it.
//   2. `Host` and `Origin` must name this loopback server. Binding to 127.0.0.1
//      stops a remote peer opening the socket; it does not stop a page on the
//      internet from resolving its own name to 127.0.0.1 and driving the API from
//      the victim's browser (DNS rebinding). Checking the headers closes that.
//   3. The API surface is written out channel by channel, but it is NOT a
//      minimal subset: the renderer itself is a client of this API, so today
//      the list covers the whole IPC contract (see LOCAL_API_EXCLUSIONS).
//      The honest trust model is that the token holder has the local user's
//      full authority over the app — the token, the loopback bind and the
//      Host/Origin checks are the boundary, not the channel list. What the
//      list still buys is that a new contract channel gets no HTTP exposure
//      until someone writes it here (the partition test enforces the
//      decision), and the most sensitive channels additionally demand an
//      explicit `{ confirm: true }` (LOCAL_API_CONFIRM_CHANNELS) so a stray
//      or replayed request cannot fire them.
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { IpcChannel, IpcRequestMap } from '../contracts/ipc.ts';
import { IPC_CHANNELS } from '../contracts/ipc.ts';
import type { AppHost } from './app-host.ts';
import { ERROR_CODES, classifyError, errorBody, errorCodeForStatus } from './error-format.ts';
import { authorizeLocalRequest, PairRateLimiter, TOKEN_HEADER } from './local-auth.ts';
import { BodyTooLargeError, isInsideDir, readJsonBody } from './http-util.ts';
import { setCoreLocale } from '../core/i18n.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * The channels this HTTP surface may dispatch, and nothing else.
 *
 * Written out rather than derived from IPC_CHANNELS on purpose: adding a
 * channel to the API must be a deliberate edit here too, and the partition
 * test fails until every contract channel is placed here or in
 * LOCAL_API_EXCLUSIONS with a reason.
 *
 * Be clear about what this list is today: it covers the entire contract,
 * because the renderer reaches the host only through this API — excluding a
 * channel the UI calls breaks the UI (mcpProbe in v0.7.0). So this is not a
 * least-privilege surface and must not be described as one. Whoever holds
 * the per-launch token can do anything the person at the keyboard can do in
 * the app; the token's secrecy (fragment delivery, never in a document),
 * the loopback bind and the Host/Origin checks are the actual boundary.
 * The narrower boundary for a paired phone lives in secure-gateway.ts,
 * whose capability table excludes the sensitive channels below entirely.
 *
 * The three remote-control channels are included but are only reachable behind the
 * token AND the `Host` allow-list in `isSameOrigin()` below. That is a real boundary
 * now: the token is no longer recoverable from an unauthenticated `GET /`, so a
 * passing request proves the caller holds the token. Before that fix these three were
 * reachable by any local process, which meant anything on the machine could bring up
 * a 0.0.0.0 listener and take a pairing code.
 *
 * The old `looma:desktop.*` names (remote-start, pairing-qr, remote-stop) are not
 * contract channels: they only ever existed as `ipcMain` handlers that nothing could
 * call. The one `desktop:*` channel the contract does define, `desktop.window`, is
 * listed below.
 */
export const LOCAL_API_CHANNELS: ReadonlySet<string> = new Set<string>([
  IPC_CHANNELS.appInfo,
  IPC_CHANNELS.agentList,
  IPC_CHANNELS.agentActivity,
  IPC_CHANNELS.agentStatus,
  IPC_CHANNELS.agentCreate,
  IPC_CHANNELS.agentUpdate,
  IPC_CHANNELS.agentDuplicate,
  IPC_CHANNELS.agentArchive,
  IPC_CHANNELS.agentRemove,
  IPC_CHANNELS.agentExport,
  IPC_CHANNELS.agentImport,
  IPC_CHANNELS.agentTransition,
  IPC_CHANNELS.groupList,
  IPC_CHANNELS.groupCreate,
  IPC_CHANNELS.groupUpdate,
  IPC_CHANNELS.groupHistory,
  IPC_CHANNELS.groupSubmit,
  IPC_CHANNELS.groupRunRound,
  IPC_CHANNELS.groupStop,
  IPC_CHANNELS.groupUpdateBudget,
  // Read-only live text, scoped to a group the caller can already read.
  IPC_CHANNELS.groupStream,
  IPC_CHANNELS.skillList,
  IPC_CHANNELS.skillInstall,
  IPC_CHANNELS.skillBindings,
  IPC_CHANNELS.skillBind,
  IPC_CHANNELS.skillUnbind,
  IPC_CHANNELS.skillEnable,
  IPC_CHANNELS.skillRemove,
  IPC_CHANNELS.memoryList,
  IPC_CHANNELS.memoryWrite,
  IPC_CHANNELS.memoryForget,
  IPC_CHANNELS.memoryEdit,
  IPC_CHANNELS.memoryClear,
  IPC_CHANNELS.memoryExport,
  IPC_CHANNELS.memoryInjections,
  IPC_CHANNELS.usageSummary,
  IPC_CHANNELS.remoteStatus,
  IPC_CHANNELS.remotePair,
  IPC_CHANNELS.remoteRevoke,
  IPC_CHANNELS.remoteAudit,
  IPC_CHANNELS.remoteDevices,
  IPC_CHANNELS.remoteGrant,
  // Bringing the TLS gateway up and minting a pairing code. Gated by the token and
  // by the `Host` allow-list; see the note above.
  IPC_CHANNELS.remoteStart,
  IPC_CHANNELS.remotePairingQr,
  IPC_CHANNELS.remoteStop,
  IPC_CHANNELS.providerList,
  IPC_CHANNELS.providerAdd,
  IPC_CHANNELS.providerRemove,
  IPC_CHANNELS.providerTest,
  IPC_CHANNELS.modelList,
  IPC_CHANNELS.modelAdd,
  IPC_CHANNELS.modelRemove,
  // Reaches only the URL the person typed; stores nothing. Token-gated like the rest.
  IPC_CHANNELS.modelDiscover,
  // Read-only. The same rows the failover path consults, so a script can explain why a
  // turn was answered by the fallback — and so a monitor can watch a provider go quiet.
  IPC_CHANNELS.modelRateWindows,
  IPC_CHANNELS.credentialStatus,
  IPC_CHANNELS.credentialSet,
  IPC_CHANNELS.credentialClear,
  IPC_CHANNELS.agentBindModel,
  IPC_CHANNELS.agentBindFallback,
  IPC_CHANNELS.agentBindings,
  IPC_CHANNELS.worktreeList,
  IPC_CHANNELS.worktreeCreate,
  IPC_CHANNELS.worktreeRemove,
  IPC_CHANNELS.worktreeStatus,
  IPC_CHANNELS.worktreeDiff,
  IPC_CHANNELS.pluginList,
  IPC_CHANNELS.pluginInstall,
  IPC_CHANNELS.pluginEnable,
  IPC_CHANNELS.pluginSetSandbox,
  IPC_CHANNELS.pluginRemove,
  IPC_CHANNELS.pluginBind,
  IPC_CHANNELS.mcpList,
  IPC_CHANNELS.mcpAudit,
  IPC_CHANNELS.mcpApprovals,
  IPC_CHANNELS.mcpApprovalDecide,
  IPC_CHANNELS.mcpInstall,
  IPC_CHANNELS.mcpEnable,
  IPC_CHANNELS.mcpSetSandbox,
  IPC_CHANNELS.mcpRemove,
  IPC_CHANNELS.mcpTools,
  IPC_CHANNELS.mcpCall,
  // The add-node wizard's connection test. The renderer reaches the host only
  // through this token-gated local API, so excluding probe made the wizard fail
  // with "channel is not available on the local API" on a real machine (v0.7.0).
  // Probe only runs tools/list against the endpoint the caller typed — it
  // installs nothing and records nothing — so it is no riskier than mcpInstall
  // and mcpCall above, which persist servers and invoke tools. It stays off the
  // remote gateway capability table (secure-gateway.ts): a paired phone must
  // never aim this computer at an arbitrary endpoint with supplied credentials.
  IPC_CHANNELS.mcpProbe,
  IPC_CHANNELS.taskList,
  IPC_CHANNELS.taskCreate,
  IPC_CHANNELS.taskUpdate,
  IPC_CHANNELS.taskRemove,
  IPC_CHANNELS.taskDispatch,
  IPC_CHANNELS.taskRun,
  IPC_CHANNELS.taskComplete,
  IPC_CHANNELS.taskBlock,
  IPC_CHANNELS.taskUnblock,
  IPC_CHANNELS.taskDispatches,
  // Triggers are configuration, not conversation: listing them and editing them is the
  // same kind of action as editing a task. Firing one is included because a script on
  // this machine driving a round is exactly what the local API is for.
  IPC_CHANNELS.triggerList,
  IPC_CHANNELS.triggerCreate,
  IPC_CHANNELS.triggerUpdate,
  IPC_CHANNELS.triggerRemove,
  IPC_CHANNELS.triggerRun,
  IPC_CHANNELS.modelPresets,
  IPC_CHANNELS.agentCatalogList,
  IPC_CHANNELS.agentCatalogInstall,
  IPC_CHANNELS.agentCatalogUpdate,
  IPC_CHANNELS.agentCatalogRemove,
  IPC_CHANNELS.agentCatalogPlan,
  IPC_CHANNELS.agentCatalogPreflight,
  IPC_CHANNELS.runtimeStatus,
  IPC_CHANNELS.runtimeInstall,
  IPC_CHANNELS.runtimeRemove,
  IPC_CHANNELS.toolchainStatus,
  IPC_CHANNELS.toolchainSetDirs,
  IPC_CHANNELS.backupExport,
  // In-client updates: the renderer is a client of this token-gated local API,
  // so excluding these would break the update card exactly as excluding mcpProbe
  // broke the add-node wizard. They stay off the remote gateway capability
  // table (secure-gateway.ts): a paired phone must never download or install a
  // replacement binary, and download/install require explicit confirmation.
  IPC_CHANNELS.updateStatus,
  IPC_CHANNELS.updateCheck,
  IPC_CHANNELS.updateDownload,
  IPC_CHANNELS.updateInstall,
  IPC_CHANNELS.updateSetAutoCheck,
  // Window chrome for the app menu behind the rail's menu button (the replacement
  // for the native File/Edit/View/Window bar): reload, zoom, full screen, DevTools,
  // minimize, close, quit. The renderer is a client of this API like every other
  // action, so excluding it would make every one of those menu items fail. It stays
  // off the remote gateway capability table (secure-gateway.ts): a paired phone
  // must never reload, close or quit this window. Quit needs `{ confirm: true }`.
  IPC_CHANNELS.desktopWindow,
]);

/**
 * Channels deliberately kept off the local HTTP API, each with the reason.
 *
 * `LOCAL_API_CHANNELS` and this map must partition `IPC_CHANNELS`; the test in
 * `tests/local-api-surface.test.ts` fails when a contract channel appears in neither
 * or in both. Adding a channel therefore forces a deliberate exposure decision here
 * rather than silently inheriting one.
 */
export const LOCAL_API_EXCLUSIONS: Readonly<Partial<Record<IpcChannel, string>>> = {
  // Empty today: every contract channel is reachable over the token-gated local
  // API, because the renderer itself is a client of that API — excluding a
  // channel the UI calls breaks the UI, as mcpProbe proved in v0.7.0. The map
  // stays so the partition test keeps forcing a deliberate decision for each
  // new channel instead of silent inheritance.
};

/**
 * Channels that additionally require an explicit `{ confirm: true }` in the
 * payload when called over this HTTP surface.
 *
 * `confirm` is not authentication — a token holder can always send it, and
 * the trust model above says the token holder is the local user. What it
 * stops is the accidental or replayed request: a stray fetch, a retried
 * script, a CSRF-shaped call that somehow carries the token but was never a
 * deliberate press. The renderer sends it from the same click handlers that
 * already ask the person (or are the asking), exactly as the update and
 * catalog channels already did in their handlers.
 *
 * The set is the channels whose effect leaves the app's own state:
 * opening a network listener or minting pairing material, granting a paired
 * device a capability, writing or clearing a stored credential, installing
 * code (plugin, MCP server, catalog agent, private runtime) or pointing the
 * toolchain at new directories, approving a destructive tool call,
 * exporting the whole dataset, and downloading/installing a replacement
 * binary. `desktopWindow` is not here because only its `quit` action needs
 * confirmation and its handler already demands it for that action.
 *
 * Enforced here, at the HTTP boundary, rather than in each handler: the
 * remote gateway never dispatches these channels at all (they are absent
 * from its capability table), so this surface is the only network path to
 * them. A test pins both halves of that statement.
 */
export const LOCAL_API_CONFIRM_CHANNELS: ReadonlySet<string> = new Set<string>([
  // Network exposure and pairing material.
  IPC_CHANNELS.remoteStart,
  IPC_CHANNELS.remotePairingQr,
  IPC_CHANNELS.remoteGrant,
  // Stored credentials.
  IPC_CHANNELS.credentialSet,
  IPC_CHANNELS.credentialClear,
  // Installing code, or approving its execution.
  IPC_CHANNELS.pluginInstall,
  IPC_CHANNELS.mcpInstall,
  IPC_CHANNELS.mcpApprovalDecide,
  // Invoking a tool by hand can execute a destructive call; deliberate only.
  IPC_CHANNELS.mcpCall,
  IPC_CHANNELS.agentCatalogInstall,
  IPC_CHANNELS.agentCatalogUpdate,
  IPC_CHANNELS.agentCatalogRemove,
  IPC_CHANNELS.runtimeInstall,
  IPC_CHANNELS.toolchainSetDirs,
  // The whole dataset in one document.
  IPC_CHANNELS.backupExport,
  // Replacing this binary (also enforced in the update handler).
  IPC_CHANNELS.updateDownload,
  IPC_CHANNELS.updateInstall,
]);

/**
 * Content-Security-Policy for the app shell.
 *
 * The bundle is a single script plus inline styles; nothing loads from a CDN, so
 * everything is pinned to 'self'. `style-src` keeps 'unsafe-inline' because React
 * writes element styles inline, which is a far smaller risk than script execution.
 * `frame-ancestors 'none'` and `object-src 'none'` remove the embedding and plugin
 * surfaces the app never uses.
 *
 * `script-src` carries a per-document nonce because the host injects one inline
 * script into the shell (the startup notice). `'self'` alone does not permit an
 * inline block, so without the nonce the browser refuses to run it and the notice —
 * "your data folder was substituted", "the renderer sandbox is off" — silently never
 * appears. The nonce is generated per response and never reused, so it re-permits
 * exactly the one script this server writes and nothing else. Note the order of the
 * directives below: a bare `'self'` with no nonce would be the regression, so the
 * nonce is injected at build time rather than appended to a constant.
 */
function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/** Headers every response carries. The CSP is added per response with its nonce. */
const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

/**
 * Whether a missing path should receive the app shell.
 *
 * Only navigation routes do: the root, the phone route under `/m`, or an
 * extension-less path. A missing asset such as `/assets/app.js` must answer 404
 * rather than HTML with status 200 — the latter hides a broken bundle behind what
 * looks like a successful response and makes a missing file look like an endpoint.
 */
function isShellRoute(url: string): boolean {
  // An extension means an asset request, even under /m: `/m/missing.js` is a broken
  // script, not the phone route.
  return extname(url) === '';
}

/** A fresh CSP nonce: 128 bits, base64, unique for every document served. */
function newNonce(): string {
  return randomBytes(16).toString('base64');
}

/** The header an inbound webhook presents its secret in. */
export const HOOK_SECRET_HEADER = 'x-looma-hook-secret';

/** Largest body an inbound webhook may send. It carries a message, not a document. */
const HOOK_BODY_LIMIT = 8 * 1024;

/**
 * The trigger id in `POST /api/hooks/<id>`, or null when the path is not one.
 *
 * The id is generated by the host, so anything outside the generated shape is not a
 * route worth serving. Checking the shape here also keeps a percent-decoded slash or a
 * `..` from ever reaching the store.
 */
export function hookTarget(url: string): string | null {
  const prefix = '/api/hooks/';
  if (!url.startsWith(prefix)) return null;
  const id = url.slice(prefix.length);
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : null;
}

/** The secret a caller presented, from the dedicated header or a bearer token. */
function hookSecret(req: IncomingMessage): string | null {
  const direct = req.headers[HOOK_SECRET_HEADER];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const authorization = req.headers['authorization'];
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1]!.trim();
  }
  return null;
}

export interface WebServerConfig {
  staticDir: string;
  host?: string;
  port?: number;
  /**
   * Bearer token required on the JSON API. Loopback is not an authorisation
   * boundary: another local process could otherwise drive paid model calls.
   */
  localToken?: string;
  /**
   * A one-time message for the UI, e.g. that the data folder was substituted.
   * It travels with the document because it exists before any request is made.
   */
  startupNotice?: string | null;
}

export class WebServer {
  server: Server | null = null;
  host: AppHost;
  staticDir: string;
  bindHost: string;
  port: number;
  localToken: string;
  startupNotice: string | null;
  /**
   * Inbound webhooks are the one surface a caller reaches without the local token, so
   * they get their own limiter. Thirty a minute is far above a real sender's rate and
   * far below what guessing a 256-bit secret would need.
   */
  hookLimiter: PairRateLimiter;
  /** Last time expired limiter entries were swept; see pruneHookLimiter(). */
  private hookLimiterPrunedAt = Number.NEGATIVE_INFINITY;

  /**
   * Drops stale rate-limit keys at most once a minute.
   *
   * `check()` only prunes the key it looks up, so an address that stops calling
   * would otherwise stay in both maps forever. Sweeping inside the request path
   * avoids a background timer whose lifetime would have to be tied to the server.
   */
  private pruneHookLimiter(): void {
    const now = this.host.clock();
    if (now - this.hookLimiterPrunedAt < 60_000) return;
    this.hookLimiterPrunedAt = now;
    this.hookLimiter.pruneAll();
  }

  constructor(host: AppHost, config: WebServerConfig) {
    this.host = host;
    this.staticDir = config.staticDir;
    this.bindHost = config.host ?? '127.0.0.1';
    this.port = config.port ?? 0;
    this.localToken = config.localToken ?? '';
    this.startupNotice = config.startupNotice ?? null;
    this.hookLimiter = new PairRateLimiter(
      { maxAttempts: 30, windowMs: 60_000, lockoutMs: 60_000 },
      () => this.host.clock(),
    );
  }

  async start(): Promise<{ address: string; port: number }> {
    if (this.server) return this.address();
    // `handle` catches its own errors, but a failure *inside* that catch — or one
    // thrown after the headers went out — would otherwise be an unhandled rejection,
    // which ends the process on Node 24. One bad request must never take the server
    // down, so the last line of defence is here.
    const srv = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        console.error('[web-server] unhandled request failure:', e instanceof Error ? e.message : String(e));
        if (!res.headersSent) {
          try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); } catch { /* socket gone */ }
        }
        try { res.end(); } catch { /* socket gone */ }
      });
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.port, this.bindHost, () => resolve());
    });
    this.server = srv;
    return this.address();
  }

  address(): { address: string; port: number } {
    const a = this.server?.address() as AddressInfo | null;
    return { address: a?.address ?? this.bindHost, port: a?.port ?? this.port };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((r) => srv.close(() => r()));
  }

  private send(res: ServerResponse, code: number, body: unknown): void {
    // Once a response has started, `writeHead` throws ERR_HTTP_HEADERS_SENT. The
    // caller in `createServer` is a bare `void this.handle(...)`, so that throw
    // becomes an unhandled rejection and Node 24 terminates the process — a
    // client could kill the app with one request that happened to fail midway
    // through a response. Nothing can be added to a finished response, so drop it.
    if (res.headersSent || res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    res.end(text);
  }

  private async readJson(req: IncomingMessage, limit = 512 * 1024): Promise<Record<string, unknown>> {
    const value: unknown = await readJsonBody(req, limit);
    // `readJsonBody` returns whatever JSON parses to. A body of `null`, a list or a
    // bare string used to reach `body.channel` and throw a TypeError the classifier
    // reported as a 500; the remote gateway already rejects non-objects with a 400.
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new SyntaxError('request body must be a JSON object');
    }
    return value as Record<string, unknown>;
  }

  /**
   * Serves one inbound webhook.
   *
   * The body may carry `text`, which is appended to the trigger's own instruction as
   * quoted data. Nothing else in it is read, and nothing about the conversation is
   * returned: the caller learns whether the round ran, not what it said.
   */
  private async handleHook(req: IncomingMessage, res: ServerResponse, triggerId: string): Promise<void> {
    this.pruneHookLimiter();
    // Keyed by where the request came from, not by which hook it names. Per-trigger
    // budgets let one caller probe every id with a fresh allowance, and let any
    // stranger exhaust a legitimate sender's budget by hammering that trigger. One
    // source address gets one shared budget across all hooks; a real git host or
    // automation script sends far fewer than thirty requests a minute.
    const source = (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
    const verdict = this.hookLimiter.check(source);
    if (!verdict.allowed) {
      this.send(res, 429, errorBody(ERROR_CODES.RATE_LIMITED, verdict.reason, { retryAfterMs: verdict.retryAfterMs }));
      return;
    }
    // Counted before the secret is checked, so wrong guesses consume the allowance
    // too; counting only successes would make the limit decorative for an attacker.
    this.hookLimiter.recordAttempt(source);

    const auth = this.host.triggers.verifyWebhook(triggerId, hookSecret(req));
    if (!auth.ok) {
      this.send(res, auth.status, errorBody(errorCodeForStatus(auth.status), auth.reason));
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      body = await this.readJson(req, HOOK_BODY_LIMIT);
    } catch (e) {
      if (e instanceof BodyTooLargeError) throw e;
      this.send(res, 400, errorBody(ERROR_CODES.BAD_REQUEST, 'the body is not a JSON object'));
      return;
    }
    const text = typeof body['text'] === 'string' ? body['text'] : '';
    const rawDelivery = req.headers['idempotency-key'] ?? req.headers['x-github-delivery'];
    const deliveryId = typeof rawDelivery === 'string' ? rawDelivery.trim() : null;
    const result = await this.host.fireTrigger(triggerId, text.trim() || null, deliveryId);
    if (result.reason === 'busy') {
      // Do not answer 202 for work that was not queued. A busy webhook is a
      // retryable refusal: the sender must keep the delivery and try again, rather
      // than believing the event was accepted and losing it permanently.
      this.send(res, 503, errorBody(ERROR_CODES.SERVICE_UNAVAILABLE, 'a round is already running', { retryAfterMs: 15_000 }));
      return;
    }
    if (result.reason !== 'completed') {
      // The detail goes to the log, not to the caller: it can name a provider, a key or
      // a path, and this response is readable by whoever holds the secret.
      console.error(`[web-server] webhook round did not complete for ${triggerId}: ${result.detail ?? result.reason}`);
      this.send(res, 502, errorBody(ERROR_CODES.UPSTREAM_FAILED, 'the round did not complete', { ok: false, ran: true }));
      return;
    }
    this.send(res, 200, { ok: true, ran: true });
  }

  /**
   * True when the request names this server.
   *
   * The real boundary is the `Host` allow-list: `Host` must be a loopback name with
   * the port actually being served. That is what blocks DNS rebinding — a page on
   * `evil.example.com` resolved to 127.0.0.1 still sends `Host: evil.example.com:PORT`,
   * which is not in the list.
   *
   * `Origin`, when present, must match too, which blocks a cross-site `fetch`. It is
   * not the primary defence: a request with no `Origin` at all (any non-browser
   * client) is allowed through, because forbidding it would break the CLI and the
   * smoke scripts while adding nothing — such a caller still has to present the
   * token, and the token exists only in the URL fragment, which is never sent to a
   * server and never rendered into the served document. An `Origin: null` (a sandboxed
   * iframe, a `file://` page) is a value, not an absent header, so it falls through to
   * the mismatch check and is refused.
   */
  private isSameOrigin(req: IncomingMessage): { ok: boolean; reason: string } {
    const port = this.address().port;
    const allowedHosts = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
    ]);
    const rawHost = req.headers['host'];
    const host = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : '';
    if (!host) return { ok: false, reason: 'missing Host header' };
    if (!allowedHosts.has(host)) return { ok: false, reason: 'unexpected Host header' };

    const rawOrigin = req.headers['origin'];
    if (rawOrigin !== undefined) {
      const origin = String(rawOrigin).trim().toLowerCase();
      const allowed = new Set([...allowedHosts].map((h) => `http://${h}`));
      if (!allowed.has(origin)) return { ok: false, reason: 'unexpected Origin header' };
    }
    return { ok: true, reason: 'same origin' };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // The renderer sends its interface language on every call; unknown or absent
      // values leave the default (Chinese) in place.
      const acceptLanguage = req.headers['accept-language'];
      setCoreLocale(Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage);
      const url = (req.url ?? '/').split('?')[0] ?? '/';

      // The health probe is deliberately open — a supervisor cannot present a
      // secret — but it still has to come from this machine, or a rebinding page
      // could use it to fingerprint the app.
      if (req.method === 'GET' && url === '/api/health') {
        if (!this.isSameOrigin(req).ok) { this.send(res, 403, errorBody(ERROR_CODES.FORBIDDEN, 'forbidden')); return; }
        this.send(res, 200, { ok: true });
        return;
      }

      // An inbound webhook. Deliberately NOT behind the local token: the caller is a
      // script, a git host or a tunnel on the other side of the world, and it cannot
      // read a token that only exists in this process. Its own secret is the credential
      // — 256 bits, compared in constant time — and the answer carries no conversation
      // text, so the endpoint can only ever put work in, never take it out.
      const hookId = hookTarget(url);
      if (hookId !== null && req.method === 'POST') {
        await this.handleHook(req, res, hookId);
        return;
      }

      if (req.method === 'POST' && url === '/api/invoke') {
        const origin = this.isSameOrigin(req);
        if (!origin.ok) {
          this.send(res, 403, errorBody(ERROR_CODES.FORBIDDEN, `request rejected: ${origin.reason}`));
          return;
        }
        const decision = authorizeLocalRequest(
          this.localToken,
          req.headers[TOKEN_HEADER] as string | undefined,
          url,
          ['/api/health'],
        );
        if (!decision.allowed) {
          this.send(res, decision.status, errorBody(errorCodeForStatus(decision.status), decision.reason));
          return;
        }
        const body = (await this.readJson(req)) as { channel?: string; payload?: unknown };
        const channel = String(body.channel ?? '');
        if (!LOCAL_API_CHANNELS.has(channel)) {
          // Not "unknown": the channel may exist and simply is not exposed here.
          this.send(res, 404, errorBody(ERROR_CODES.NOT_FOUND, 'channel is not available on the local API'));
          return;
        }
        if (LOCAL_API_CONFIRM_CHANNELS.has(channel)) {
          const payload = body.payload;
          const confirmed = typeof payload === 'object' && payload !== null
            && (payload as Record<string, unknown>)['confirm'] === true;
          if (!confirmed) {
            this.send(res, 400, errorBody(
              ERROR_CODES.BAD_REQUEST,
              `channel ${channel} requires explicit confirmation`,
            ));
            return;
          }
        }
        // Wire data is untrusted: this cast is the one place it enters the typed
        // dispatch, and validateChannelPayload + handler field checks judge it.
        const result = await this.host.dispatch(channel as IpcChannel, body.payload as IpcRequestMap[IpcChannel]);
        this.send(res, 200, { result });
        return;
      }

      // Anything else under /api is not an API route.
      //
      // Without this the SPA fallback below answers `GET /api/invoke` and
      // `GET /api/xevil` with 200 and the app shell, which reads as "that endpoint
      // exists" to a client, a monitor or an attacker mapping the surface. The remote
      // gateway already refuses paths that are not exposed; the local surface should
      // not disagree with it about what an API path is.
      if (url === '/api' || url.startsWith('/api/')) {
        const known = url === '/api/health' || url === '/api/invoke' || hookTarget(url) !== null;
        this.send(
          res,
          known ? 405 : 404,
          known
            ? errorBody(ERROR_CODES.METHOD_NOT_ALLOWED, 'method not allowed')
            : errorBody(ERROR_CODES.NOT_FOUND, 'not found'),
        );
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        await this.serveStatic(url, res, req.method === 'HEAD');
        return;
      }

      this.send(res, 404, errorBody(ERROR_CODES.NOT_FOUND, 'not found'));
    } catch (e) {
      const classified = classifyError(e, {
        // JSON parse errors are caller mistakes whose own message stays in the log;
        // HostError and known domain validation errors are classified centrally.
        isRequestError: (error) => error instanceof SyntaxError,
      });
      if (classified.code === ERROR_CODES.PAYLOAD_TOO_LARGE) {
        // Answer first, then drop the socket: leaving it open lets the client keep
        // sending into a request the server has already refused.
        res.on('finish', () => req.destroy());
      } else if (classified.code === ERROR_CODES.PERSISTENCE_FAILED) {
        // The mutation reached memory but not the disk. 507 is the honest status: the
        // server could not store what it was asked to store. The fixed message is
        // safe to show; the SQLite detail is not.
        console.error(`[web-server] persist failed after ${classified.logDetail}`);
      } else if (classified.withheld) {
        // The detail goes to the log, not to the caller: a message can name a file
        // path or a SQL fragment, and this response may be read by any local client.
        console.error('[web-server] request failed:', classified.logDetail);
      }
      this.send(res, classified.status, errorBody(classified.code, classified.message));
    }
  }

  /**
   * Escapes a string for safe embedding inside a `<script>` element.
   *
   * `JSON.stringify` alone is not enough: it does not escape `</`, so a value
   * containing `</script>` closes the block and turns the rest into markup. Every
   * `<`, `>` and `&` becomes a Unicode escape, which JSON parses back unchanged.
   */
  private static scriptSafe(value: string): string {
    return JSON.stringify(value)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      // U+2028/U+2029 are valid JSON but break a JavaScript string literal.
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  /**
   * Adds the startup notice to the app shell.
   *
   * The API token is deliberately NOT here. It is delivered in the URL fragment by
   * the desktop window and by `serve.ts` printout, because a document is served to
   * any unauthenticated caller and would otherwise hand out the credential.
   *
   * The script carries the document's CSP nonce. Without it the policy's
   * `script-src 'self'` refuses an inline block, which is a silent failure: the HTML
   * test passes because the tag is present, while the browser never runs it and the
   * warning never reaches the person.
   */
  private injectBootstrap(html: string, nonce: string): string {
    if (!this.startupNotice) return html;
    const script = `<script nonce="${nonce}">window.__LOOMA_STARTUP_NOTICE__=${WebServer.scriptSafe(this.startupNotice)};</script>`;
    return html.includes('</head>')
      ? html.replace('</head>', `${script}</head>`)
      : `${script}${html}`;
  }

  private async serveStatic(url: string, res: ServerResponse, headOnly: boolean): Promise<void> {
    const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
    // Reject traversal: resolved path must stay inside the static root.
    const target = normalize(join(this.staticDir, rel));
    const root = normalize(this.staticDir);
    if (!isInsideDir(root, target)) { this.send(res, 403, errorBody(ERROR_CODES.FORBIDDEN, 'forbidden')); return; }

    let filePath = target;
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch {
      // Missing assets stay missing; only navigation routes get the app shell.
      if (!isShellRoute(url)) {
        this.send(res, 404, errorBody(ERROR_CODES.NOT_FOUND, 'not found'));
        return;
      }
      filePath = join(root, 'index.html');
      try {
        data = await readFile(filePath);
      } catch {
        this.send(res, 404, errorBody(ERROR_CODES.NOT_FOUND, 'not built yet: run `pnpm run build:ui`'));
        return;
      }
    }
    const ext = extname(filePath).toLowerCase();
    const isHtml = (MIME[ext] ?? '').includes('text/html');
    // One nonce per document, shared by the policy header and the script it permits.
    const nonce = newNonce();
    if (isHtml) data = Buffer.from(this.injectBootstrap(data.toString('utf8'), nonce), 'utf8');
    // Vite writes content-hashed names under /assets/, so those bytes never change
    // for a given URL and can skip revalidation. Everything else — index.html, the
    // SPA shell and unhashed files — must stay no-store or a rebuilt UI would be
    // served stale from the browser cache.
    const immutableAsset = !isHtml && rel.startsWith('assets/');
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': data.length,
      ...SECURITY_HEADERS,
      'cache-control': immutableAsset ? 'public, max-age=31536000, immutable' : 'no-store',
      'content-security-policy': contentSecurityPolicy(nonce),
    });
    res.end(headOnly ? undefined : data);
  }
}
