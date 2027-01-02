// Hardened remote gateway.
//
// Security properties, each enforced here and unit-tested:
//   1. Nothing listens until a person enables remote access on this computer.
//   2. Transport is TLS (self-signed, pinned by the phone during pairing).
//   3. A device must complete a mutual challenge-response before it can act.
//   4. Every request is individually signed and replay-protected.
//   5. Every request passes the permission gate; every action is audited.
//   6. A revoked device loses its session immediately.
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import type { AuditCapability, AuditRecord, RemoteCapability, Identifier } from '../contracts/domain.ts';
import { IPC_CHANNELS, type IpcChannel, type IpcRequestMap } from '../contracts/ipc.ts';
import type { AppHost } from './app-host.ts';
import { ERROR_CODES, classifyError, errorBody } from './error-format.ts';
import type { RemoteAccess } from '../core/remote/remote-access.ts';
import { ServerHandshake, HandshakeError } from '../core/remote/handshake.ts';
import { RequestVerifier, SignatureError, type SignedRequest } from '../core/remote/signed-request.ts';
import { randomToken } from '../core/remote/device-identity.ts';
import type { PrivateIdentity, PublicIdentity } from '../core/remote/device-identity.ts';
import { PairRateLimiter } from './local-auth.ts';
import { BodyTooLargeError, isInsideDir, readJsonBody } from './http-util.ts';
import { setCoreLocale } from '../core/i18n.ts';

export class SecureGatewayError extends Error {}

/** Sessions one gateway will hold before evicting the least recently used. */
const MAX_SESSIONS = 64;
/** Unauthenticated handshake attempts allowed per peer per window. */
const HANDSHAKE_LIMIT = { maxAttempts: 30, windowMs: 60_000, lockoutMs: 60_000 };
/** API paths must never fall through to the static app shell. */
const API_PATH_ROOTS = ['/invoke', '/pair', '/handshake', '/identity'];

function isApiPath(url: string): boolean {
  // Segment boundaries matter: an asset such as `/pairing.js` is not `/pair`.
  return API_PATH_ROOTS.some((root) => url === root || url.startsWith(`${root}/`));
}

/**
 * Which capability a channel requires when reached remotely.
 *
 * Only channels a phone can actually be granted access to belong here. An entry
 * naming a capability the desktop refuses to hand out (`approval.resolve`,
 * `screen.view`, `input.control`) would be unreachable in production and implies
 * an authority path that does not exist. Every entry's capability is kept inside
 * `DEFAULT_GRANTS` or the desktop's grantable set (`GRANTABLE`) by test.
 *
 * Persistent memory is deliberately local-only — reading it exposes the facts
 * just as surely as writing it changes them — so no `memory*` channel appears here.
 * Device revocation and spending caps are computer-owner actions and stay local
 * as well (`remoteRevoke`, `groupUpdateBudget`).
 */
export const CHANNEL_CAPABILITY: Partial<Record<IpcChannel, RemoteCapability>> = {
  [IPC_CHANNELS.appInfo]: 'roster.read',
  [IPC_CHANNELS.agentList]: 'roster.read',
  [IPC_CHANNELS.groupList]: 'group.read',
  [IPC_CHANNELS.groupHistory]: 'group.read',
  [IPC_CHANNELS.skillList]: 'artifact.read',
  [IPC_CHANNELS.usageSummary]: 'artifact.read',
  [IPC_CHANNELS.remoteStatus]: 'roster.read',
  [IPC_CHANNELS.remoteAudit]: 'roster.read',
  [IPC_CHANNELS.providerList]: 'roster.read',
  [IPC_CHANNELS.modelList]: 'roster.read',
  [IPC_CHANNELS.agentBindings]: 'roster.read',
  [IPC_CHANNELS.groupSubmit]: 'group.send',
  [IPC_CHANNELS.groupRunRound]: 'group.send',
  [IPC_CHANNELS.groupStop]: 'group.send',
};

interface AuditContext {
  deviceId: Identifier;
  capability: AuditCapability;
  target: string;
}

export interface SecureSession {
  deviceId: Identifier;
  devicePublicKey: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface SecureGatewayConfig {
  host: string;
  port: number;
  tls: { cert: string; key: string };
  clock?: () => number;
  sessionTtlMs?: number;
  /**
   * Directory of the built renderer. When set, the gateway also serves the phone UI
   * so a paired device loads the app from the same origin it talks to.
   */
  staticDir?: string;
}

export interface SecureGatewayStatus {
  listening: boolean;
  address: string | null;
  port: number | null;
  sessions: number;
  pendingHandshakes: number;
}

export class SecureGateway {
  host: AppHost;
  remote: RemoteAccess;
  identity: PrivateIdentity;
  handshake: ServerHandshake;
  verifier: RequestVerifier;
  config: SecureGatewayConfig;
  clock: () => number;
  sessionTtlMs: number;
  sessions = new Map<string, SecureSession>();
  server: Server | null = null;
  /** Pairing codes are short and human-typable, so attempts are rate limited. */
  pairLimiter: PairRateLimiter;
  /** The same idea for the unauthenticated handshake endpoints. */
  handshakeLimiter: PairRateLimiter;
  private lastLimiterPruneAt = Number.NEGATIVE_INFINITY;

  constructor(
    host: AppHost,
    remote: RemoteAccess,
    identity: PrivateIdentity,
    config: SecureGatewayConfig,
  ) {
    this.host = host;
    this.remote = remote;
    this.identity = identity;
    this.config = config;
    this.clock = config.clock ?? (() => Date.now());
    this.sessionTtlMs = config.sessionTtlMs ?? 30 * 60_000;
    this.handshake = new ServerHandshake(identity, this.clock);
    this.verifier = new RequestVerifier({ clock: this.clock });
    this.pairLimiter = new PairRateLimiter({}, this.clock);
    this.handshakeLimiter = new PairRateLimiter(HANDSHAKE_LIMIT, this.clock);
  }

  async start(): Promise<SecureGatewayStatus> {
    if (!this.remote.enabled) {
      throw new SecureGatewayError('remote access is disabled; nothing will listen');
    }
    if (this.server) return this.status();
    const srv = createHttpsServer({ cert: this.config.tls.cert, key: this.config.tls.key }, (req, res) => {
      // A rejected promise here would end the process on Node 24, and this listener
      // is reachable from the network before any pairing. Every failure must become
      // a response, not a crash.
      this.handle(req, res).catch((e: unknown) => {
        console.error('[secure-gateway] unhandled request failure:', e instanceof Error ? e.message : String(e));
        if (!res.headersSent) {
          try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); } catch { /* socket gone */ }
        }
        try { res.end(); } catch { /* socket gone */ }
      });
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.config.port, this.config.host, () => resolve());
    });
    this.server = srv;
    return this.status();
  }

  status(): SecureGatewayStatus {
    if (!this.server) {
      return { listening: false, address: null, port: null, sessions: this.sessions.size, pendingHandshakes: this.handshake.pendingCount() };
    }
    const a = this.server.address() as AddressInfo | null;
    return {
      listening: true,
      address: a?.address ?? this.config.host,
      port: a?.port ?? this.config.port,
      sessions: this.sessions.size,
      pendingHandshakes: this.handshake.pendingCount(),
    };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((r) => srv.close(() => r()));
  }

  /** Emergency stop: drop every session and stop listening. */
  async disable(): Promise<void> {
    this.sessions.clear();
    await this.stop();
    this.remote.disable();
  }

  /** Public identity the phone pins during pairing. */
  publicIdentity(): PublicIdentity {
    return { publicKey: this.identity.publicKey, fingerprint: this.identity.fingerprint };
  }

  private pruneSessions(): void {
    const cutoff = this.clock() - this.sessionTtlMs;
    // Only expiry prunes here. A revoked device keeps its session entry so the
    // request path can answer "device was revoked" rather than a vague "no session".
    for (const [token, s] of this.sessions) {
      if (s.lastUsedAt < cutoff) this.sessions.delete(token);
    }
  }

  private send(res: ServerResponse, code: number, body: unknown): void {
    // See the same guard in web-server.ts: `writeHead` on an already-started
    // response throws, and the request handler is a bare `void this.handle(...)`,
    // so that throw would surface as an unhandled rejection. This server listens on
    // 0.0.0.0, so the request that triggers it need not even be authenticated.
    if (res.headersSent || res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
    });
    res.end(text);
  }

  private async readJson(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
    let value: Record<string, unknown>;
    try {
      value = await readJsonBody(req, limit);
    } catch (e) {
      if (e instanceof SyntaxError) throw new SecureGatewayError('request body must be valid JSON');
      throw e;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new SecureGatewayError('request body must be a JSON object');
    }
    return value;
  }

  /** Bound per-peer bookkeeping even when traffic never touches the same peer twice. */
  private pruneRateLimits(): void {
    const now = this.clock();
    if (now - this.lastLimiterPruneAt < 60_000) return;
    this.pairLimiter.pruneAll();
    this.handshakeLimiter.pruneAll();
    this.lastLimiterPruneAt = now;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The session header is available before reading any body, so an absent bearer
    // credential can be recorded against a stable audit target.
    const invokeSession = this.sessions.get(String(req.headers['x-session-token'] ?? ''));
    let lastAuditContext: AuditContext | null = invokeSession ? {
      deviceId: invokeSession.deviceId,
      capability: 'session.handshake',
      target: 'session',
    } : null;
    try {
      if (!this.remote.enabled) {
        this.send(res, 503, errorBody(ERROR_CODES.SERVICE_UNAVAILABLE, 'remote disabled'));
        return;
      }
      const acceptLanguage = req.headers['accept-language'];
      setCoreLocale(Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage);
      this.pruneSessions();
      this.pruneRateLimits();
      let url = (req.url ?? '/').split('?')[0] ?? '/';
      try {
        url = decodeURIComponent(url);
      } catch {
        this.send(res, 400, errorBody(ERROR_CODES.BAD_REQUEST, 'invalid URL encoding'));
        return;
      }
      if (req.method === 'POST' && url === '/invoke') {
        lastAuditContext = {
          deviceId: invokeSession?.deviceId ?? 'unpaired',
          capability: 'session.handshake',
          target: 'session',
        };
      }

      if (req.method === 'GET' && url === '/identity') {
        this.send(res, 200, { identity: this.publicIdentity() });
        return;
      }

      // Phone UI: served from the same origin so its requests need no CORS and the
      // pairing code is entered on the page that will use the session.
      if ((req.method === 'GET' || req.method === 'HEAD') && this.config.staticDir) {
        const served = await this.serveStatic(url, res, req.method === 'HEAD');
        if (served) return;
      }

      if (req.method === 'POST' && url === '/pair') {
        // Identify the caller for limiting; a peer behind a proxy still shares one
        // bucket, which is the safe direction to err.
        const clientKey = req.socket.remoteAddress ?? 'unknown';
        const context: AuditContext = { deviceId: 'unpaired', capability: 'device.pair', target: 'pairing' };
        lastAuditContext = context;
        const verdict = this.pairLimiter.check(clientKey);
        if (!verdict.allowed) {
          this.audit(context, 'denied', verdict.reason);
          this.send(res, 429, errorBody(ERROR_CODES.RATE_LIMITED, verdict.reason, { retryAfterMs: verdict.retryAfterMs }));
          return;
        }
        // Consume the allowance before the first await. The old check-then-record
        // gap let concurrent slow requests all pass the five-attempt check and then
        // run the code comparison concurrently.
        this.pairLimiter.recordAttempt(clientKey);
        let result: ReturnType<RemoteAccess['completePairing']>;
        try {
          const body = await this.readJson(req) as { code?: unknown; label?: unknown; publicKey?: unknown };
          result = this.remote.completePairing(
            typeof body.code === 'string' ? body.code : '',
            typeof body.label === 'string' ? body.label : 'phone',
            typeof body.publicKey === 'string' ? body.publicKey : '',
          );
        } catch (e) {
          // The attempt was already consumed before reading the body, so a malformed
          // request or an oversized body cannot be used for a free rate-limit slot.
          // The outer handler owns oversized-body auditing, including its 413
          // response. Recording it here as well would duplicate the security event.
          if (!(e instanceof BodyTooLargeError)) this.audit(context, 'denied', requestErrorDetail(e));
          throw e;
        }
        if (!result.ok || !result.deviceId) {
          this.audit(context, 'denied', result.reason);
          this.send(res, 403, errorBody(ERROR_CODES.PAIRING_REJECTED, result.reason));
          return;
        }
        this.pairLimiter.recordSuccess(clientKey);
        // Pairing and its audit row must be on disk before the phone is told it is
        // paired. This route bypasses AppHost.dispatch, so it owns that durability.
        this.host.save();
        this.send(res, 200, { deviceId: result.deviceId });
        return;
      }

      if (req.method === 'POST' && url === '/handshake/hello') {
        // This endpoint must be reachable before any session exists, so it is the
        // one place an unauthenticated peer can make the server sign and remember.
        // Every hello consumes budget even when it succeeds: valid, freshly generated
        // client keys are free to an attacker and must not reset the limiter.
        const clientKey = req.socket.remoteAddress ?? 'unknown';
        const context: AuditContext = { deviceId: 'unpaired', capability: 'session.handshake', target: 'hello' };
        lastAuditContext = context;
        const verdict = this.handshakeLimiter.check(clientKey);
        if (!verdict.allowed) {
          this.audit(context, 'denied', verdict.reason);
          this.send(res, 429, errorBody(ERROR_CODES.RATE_LIMITED, verdict.reason, { retryAfterMs: verdict.retryAfterMs }));
          return;
        }
        this.handshakeLimiter.recordAttempt(clientKey);
        let challenge: ReturnType<ServerHandshake['acceptHello']>['challenge'];
        let hsHandle: string;
        try {
          const body = await this.readJson(req) as { clientPublicKey?: unknown; clientNonce?: unknown };
          if (typeof body.clientPublicKey !== 'string' || typeof body.clientNonce !== 'string') {
            throw new HandshakeError('hello requires clientPublicKey and clientNonce');
          }
          ({ challenge, handle: hsHandle } = this.handshake.acceptHello({
            clientPublicKey: body.clientPublicKey,
            clientNonce: body.clientNonce,
          }));
        } catch (e) {
          if (!(e instanceof BodyTooLargeError)) this.audit(context, 'denied', requestErrorDetail(e));
          throw e;
        }
        this.audit(context, 'allowed', 'challenge issued');
        this.send(res, 200, { handle: hsHandle, challenge });
        return;
      }

      if (req.method === 'POST' && url === '/handshake/proof') {
        const clientKey = req.socket.remoteAddress ?? 'unknown';
        const context: AuditContext = { deviceId: 'unpaired', capability: 'session.handshake', target: 'proof' };
        lastAuditContext = context;
        const verdict = this.handshakeLimiter.check(clientKey);
        if (!verdict.allowed) {
          this.audit(context, 'denied', verdict.reason);
          this.send(res, 429, errorBody(ERROR_CODES.RATE_LIMITED, verdict.reason, { retryAfterMs: verdict.retryAfterMs }));
          return;
        }
        this.handshakeLimiter.recordAttempt(clientKey);
        let verified: ReturnType<ServerHandshake['verifyProof']>;
        try {
          const body = await this.readJson(req) as { handle?: unknown; clientSignature?: unknown };
          if (typeof body.handle !== 'string' || typeof body.clientSignature !== 'string') {
            throw new HandshakeError('proof requires handle and clientSignature');
          }
          verified = this.handshake.verifyProof(body.handle, { clientSignature: body.clientSignature });
        } catch (e) {
          if (!(e instanceof BodyTooLargeError)) this.audit(context, 'denied', requestErrorDetail(e));
          throw e;
        }
        // The proven key must belong to a paired, non-revoked device.
        const device = this.remote.devices.findByPublicKey(verified.clientPublicKey);
        if (!device || device.revoked) {
          const deviceContext: AuditContext = { ...context, deviceId: device?.id ?? 'unpaired' };
          this.audit(deviceContext, 'denied', device ? 'device was revoked' : 'device is not paired');
          this.send(res, 403, errorBody(ERROR_CODES.FORBIDDEN, device ? 'device was revoked' : 'device is not paired'));
          return;
        }
        const token = randomToken(32);
        // Bound the session table: an unbounded map grew with every handshake and
        // was scanned on every request. Evict the least recently used entry.
        if (this.sessions.size >= MAX_SESSIONS) {
          this.pruneSessions();
          if (this.sessions.size >= MAX_SESSIONS) {
            let oldestToken: string | null = null;
            let oldestAt = Number.POSITIVE_INFINITY;
            for (const [candidate, s] of this.sessions) {
              if (s.lastUsedAt < oldestAt) { oldestAt = s.lastUsedAt; oldestToken = candidate; }
            }
            if (oldestToken !== null) this.sessions.delete(oldestToken);
          }
        }
        this.sessions.set(token, {
          deviceId: device.id,
          devicePublicKey: verified.clientPublicKey,
          createdAt: this.clock(),
          lastUsedAt: this.clock(),
        });
        this.remote.devices.touch(device.id);
        this.audit({ ...context, deviceId: device.id }, 'allowed', 'session established');
        lastAuditContext = { deviceId: device.id, capability: 'session.handshake', target: 'proof' };
        // Touch/lastSeen and the allowed handshake audit are state worth keeping even
        // if no invoke follows before a crash.
        this.host.save();
        this.send(res, 200, {
          deviceId: device.id,
          sessionToken: token,
          expiresInMs: this.sessionTtlMs,
          capabilities: this.remote.effectiveCapabilities(device.id),
        });
        return;
      }

      if (req.method === 'POST' && url === '/invoke') {
        const token = String(req.headers['x-session-token'] ?? '');
        const session = this.sessions.get(token);
        const sessionContext: AuditContext = {
          deviceId: session?.deviceId ?? 'unpaired',
          capability: 'session.handshake',
          target: 'session',
        };
        if (!session) {
          this.audit(sessionContext, 'denied', 'missing or invalid session');
          this.send(res, 401, errorBody(ERROR_CODES.UNAUTHORIZED, 'no valid session; complete the handshake first'));
          return;
        }
        if (!this.remote.devices.isTrusted(session.deviceId)) {
          this.sessions.delete(token);
          this.audit(sessionContext, 'denied', 'device was revoked');
          this.send(res, 401, errorBody(ERROR_CODES.UNAUTHORIZED, 'device was revoked'));
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await this.readJson(req);
        } catch (e) {
          lastAuditContext = { ...sessionContext, target: 'invoke' };
          if (!(e instanceof BodyTooLargeError)) this.audit(lastAuditContext, 'denied', requestErrorDetail(e));
          throw e;
        }
        const channel = typeof body.channel === 'string' ? body.channel : '';
        const signature = body.request;
        if (!signature || typeof signature !== 'object' || Array.isArray(signature)) {
          this.audit(
            { ...sessionContext, target: channel || 'invoke' },
            'denied',
            'request is not signed',
          );
          this.send(res, 401, errorBody(ERROR_CODES.UNAUTHORIZED, 'request is not signed'));
          return;
        }

        const capability = CHANNEL_CAPABILITY[channel as IpcChannel];
        if (!capability) {
          // The remote surface is deliberately narrower than the local one. Still
          // record the attempt: a device probing unexposed channels is signal.
          this.audit(
            { deviceId: session.deviceId, capability: 'group.read', target: channel },
            'denied',
            'channel is not remotely exposed',
          );
          this.send(res, 400, errorBody(ERROR_CODES.BAD_REQUEST, 'channel not remotely exposed'));
          return;
        }

        const requestContext: AuditContext = { deviceId: session.deviceId, capability, target: channel };
        lastAuditContext = requestContext;
        // The session is a capability issued to one device. A second paired device
        // must not be able to borrow it merely by signing its own requests.
        if ((signature as SignedRequest).deviceId !== session.deviceId) {
          this.audit(requestContext, 'denied', 'request signer does not match session device');
          this.send(res, 401, errorBody(ERROR_CODES.UNAUTHORIZED, 'request signer does not match session device'));
          return;
        }

        const expectedDigest = digestOf(channel, body.payload);
        try {
          this.verifier.verify(signature as SignedRequest, channel, expectedDigest, (deviceId) => {
            const device = this.remote.devices.get(deviceId);
            return device && !device.revoked ? device.publicKey : null;
          });
        } catch (e) {
          const reason = e instanceof SignatureError ? e.message : 'signature verification failed';
          this.audit(requestContext, 'denied', reason);
          this.send(res, 401, errorBody(ERROR_CODES.UNAUTHORIZED, reason));
          return;
        }

        const gate = this.remote.authorize(session.deviceId, capability, channel);
        if (!gate.decision.allowed) {
          this.send(res, 403, errorBody(ERROR_CODES.CAPABILITY_NOT_GRANTED, gate.decision.reason, {
            auditId: gate.audit.id,
          }));
          return;
        }

        session.lastUsedAt = this.clock();
        try {
          // Same untrusted-wire cast as the local API: runtime validation in
          // dispatch/handle is the actual gate, not this assertion.
          const result = await this.host.dispatch(channel as IpcChannel, body.payload as IpcRequestMap[IpcChannel]);
          this.send(res, 200, { result, auditId: gate.audit.id });
        } catch (e) {
          // Authorization succeeded, but the action did not. Do not leave an
          // "allowed" row that a later audit would read as a completed operation.
          this.remote.audit.update(gate.audit.id, {
            outcome: 'denied',
            detail: requestErrorDetail(e),
          });
          // The allowed row was persisted by dispatch only after success. A failed
          // dispatch has to correct it on disk too, otherwise a restart resurrects
          // an "allowed" record for an action that failed.
          this.host.save();
          throw e;
        }
        return;
      }

      this.send(res, 404, errorBody(ERROR_CODES.NOT_FOUND, 'not found'));
    } catch (e) {
      const classified = classifyError(e, {
        // JSON syntax, handshake and gateway parse errors are caller mistakes whose
        // message was already composed for the caller. HostError is a known request
        // error and stays generic through the central classification.
        isCallerError: (error) => error instanceof HandshakeError
          || error instanceof SecureGatewayError
          || error instanceof SyntaxError,
      });
      if (classified.code === ERROR_CODES.PAYLOAD_TOO_LARGE) {
        this.audit(
          lastAuditContext ?? { deviceId: 'unpaired', capability: 'session.handshake', target: 'request' },
          'denied',
          'request body too large',
        );
        // Answer first, then drop the socket: an oversized client must not keep
        // trickling bytes into a request the gateway has already refused.
        res.on('finish', () => req.socket.end(() => req.destroy()));
      } else if (classified.code === ERROR_CODES.PERSISTENCE_FAILED) {
        // The remote device is told the truth in fixed words, not with a SQL error.
        console.error(`[secure-gateway] persist failed after ${classified.logDetail}`);
      } else if (classified.withheld) {
        // The detail stays in the log. A message can name a file path or a SQL
        // fragment, and a remote caller has no business seeing either.
        console.error('[secure-gateway] request failed:', classified.logDetail);
      }
      this.send(res, classified.status, errorBody(classified.code, classified.message));
    }
  }

  private audit(
    context: AuditContext,
    outcome: 'allowed' | 'denied',
    detail: string,
  ): AuditRecord {
    return this.remote.audit.append({
      deviceId: context.deviceId,
      capability: context.capability,
      target: context.target,
      outcome,
      detail,
    });
  }

  /**
   * Serves the built renderer's real files and the phone shell on `/` and `/m…`.
   * Returns false when the path belongs to the API. Missing paths are not rewritten
   * to the shell: unknown routes (including API typos) stay unknown.
   */
  private async serveStatic(url: string, res: ServerResponse, headOnly: boolean): Promise<boolean> {
    if (isApiPath(url)) return false;

    const root = normalize(this.config.staticDir!);
    const requested = url.replace(/^\/+/, '');
    const target = normalize(join(root, requested));
    if (!isInsideDir(root, target)) {
      this.send(res, 403, errorBody(ERROR_CODES.FORBIDDEN, 'forbidden'));
      return true;
    }

    // Both / and the phone route use the same shell; the renderer selects its
    // surface from the pathname. Assets remain ordinary files under the root.
    //
    // The prefix is `/m` or `/m/…`, not `startsWith('/m')`: the latter also rewrote
    // a real asset such as `/models.js` (or any future one) into the shell.
    const filePath = url === '/' || url === '/m' || url.startsWith('/m/') ? join(root, 'index.html') : target;
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch {
      this.send(res, 404, errorBody(ERROR_CODES.NOT_FOUND, 'not found'));
      return true;
    }
    res.writeHead(200, {
      'content-type': MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-store',
      // The phone loads the app once; these keep it offline-tolerant afterwards.
      'x-content-type-options': 'nosniff',
      // The phone page is served over the same TLS origin it talks to, and a
      // paired session token is a bearer credential: without a policy, any script
      // that reached the document could read it. The local server already ships
      // this; the remote one did not.
      'content-security-policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; '),
      'referrer-policy': 'no-referrer',
    });
    res.end(headOnly ? undefined : data);
    return true;
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * Canonical body digest. Hashing the exact bytes the client signed means a
 * man-in-the-middle cannot swap the payload while keeping the signature.
 */
export function digestOf(channel: string, payload: unknown): string {
  const canonical = JSON.stringify({ channel, payload: payload ?? null });
  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

/** QR payload contents. Kept small so it fits a scannable code. */
export interface PairingOffer {
  v: 1;
  url: string;
  fingerprint: string;
  serverKey: string;
  code: string;
  expiresAt: number;
}

export function buildPairingOffer(input: {
  url: string;
  fingerprint: string;
  serverKey: string;
  code: string;
  expiresAt: number;
}): string {
  const offer: PairingOffer = {
    v: 1,
    url: input.url,
    fingerprint: input.fingerprint,
    serverKey: input.serverKey,
    code: input.code,
    expiresAt: input.expiresAt,
  };
  return JSON.stringify(offer);
}

/** The scannable URL form. The JSON offer travels in the fragment, never a log. */
export function pairingOfferUrl(url: string, offer: string): string {
  const safe = Buffer.from(offer, 'utf8').toString('base64url');
  return `${url.replace(/\/+$/, '')}/m#offer=${safe}`;
}

export function parsePairingOffer(raw: string): PairingOffer {
  const parsed = JSON.parse(raw) as Partial<PairingOffer>;
  if (parsed.v !== 1) throw new SecureGatewayError('unsupported pairing offer version');
  if (!parsed.url || !parsed.serverKey || !parsed.code) {
    throw new SecureGatewayError('pairing offer is incomplete');
  }
  return parsed as PairingOffer;
}

/** Keep host error details out of audit rows; the fixed response owns that data. */
function requestErrorDetail(error: unknown): string {
  if (error instanceof BodyTooLargeError) return 'request body too large';
  if (error instanceof HandshakeError || error instanceof SecureGatewayError || error instanceof SyntaxError) {
    return error.message;
  }
  return 'request failed';
}
