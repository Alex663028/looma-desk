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
import type { AuditCapability, RemoteCapability, Identifier } from '../contracts/domain.ts';
import { IPC_CHANNELS, type IpcChannel } from '../contracts/ipc.ts';
import type { AppHost } from './app-host.ts';
import { PersistenceError } from './persistence-error.ts';
import type { RemoteAccess } from '../core/remote/remote-access.ts';
import { ServerHandshake, HandshakeError } from '../core/remote/handshake.ts';
import { RequestVerifier, SignatureError, type SignedRequest } from '../core/remote/signed-request.ts';
import { randomToken } from '../core/remote/device-identity.ts';
import type { PrivateIdentity, PublicIdentity } from '../core/remote/device-identity.ts';
import { PairRateLimiter } from './local-auth.ts';
import { BodyTooLargeError, isInsideDir, readJsonBody } from './http-util.ts';

export class SecureGatewayError extends Error {}

/** Sessions one gateway will hold before evicting the least recently used. */
const MAX_SESSIONS = 64;
/** Unauthenticated handshake attempts allowed per peer per window. */
const HANDSHAKE_LIMIT = { maxAttempts: 30, windowMs: 60_000, lockoutMs: 60_000 };

// Which capability a channel requires when reached remotely.
export const CHANNEL_CAPABILITY: Partial<Record<IpcChannel, RemoteCapability>> = {
  [IPC_CHANNELS.appInfo]: 'roster.read',
  [IPC_CHANNELS.agentList]: 'roster.read',
  [IPC_CHANNELS.groupList]: 'group.read',
  [IPC_CHANNELS.groupHistory]: 'group.read',
  [IPC_CHANNELS.skillList]: 'artifact.read',
  [IPC_CHANNELS.memoryList]: 'roster.read',
  [IPC_CHANNELS.usageSummary]: 'artifact.read',
  [IPC_CHANNELS.remoteStatus]: 'roster.read',
  [IPC_CHANNELS.remoteAudit]: 'roster.read',
  [IPC_CHANNELS.providerList]: 'roster.read',
  [IPC_CHANNELS.modelList]: 'roster.read',
  [IPC_CHANNELS.agentBindings]: 'roster.read',
  [IPC_CHANNELS.groupSubmit]: 'group.send',
  [IPC_CHANNELS.groupRunRound]: 'group.send',
  [IPC_CHANNELS.groupStop]: 'group.send',
  // Raising a cap changes what the computer owner is willing to spend. Talking
  // permission alone must never grant that authority.
  [IPC_CHANNELS.groupUpdateBudget]: 'approval.resolve',
  [IPC_CHANNELS.memoryWrite]: 'group.send',
  [IPC_CHANNELS.remoteRevoke]: 'approval.resolve',
};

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
    return readJsonBody(req, limit);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.remote.enabled) { this.send(res, 503, { error: 'remote disabled' }); return; }
      this.pruneSessions();
      let url = (req.url ?? '/').split('?')[0] ?? '/';
      try {
        url = decodeURIComponent(url);
      } catch {
        this.send(res, 400, { error: 'invalid URL encoding' });
        return;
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
        const verdict = this.pairLimiter.check(clientKey);
        if (!verdict.allowed) {
          this.send(res, 429, { error: verdict.reason, retryAfterMs: verdict.retryAfterMs });
          return;
        }
        const body = (await this.readJson(req)) as { code?: string; label?: string; publicKey?: string };
        const result = this.remote.completePairing(
          String(body.code ?? ''),
          String(body.label ?? 'phone'),
          String(body.publicKey ?? ''),
        );
        if (!result.ok || !result.deviceId) {
          // Every failed attempt counts against the bucket, and a denied pairing is
          // security-relevant: the audit trail claimed to record every allowed and
          // denied action, but failures here were only counted in memory.
          this.pairLimiter.recordFailure(clientKey);
          this.audit('unpaired', 'device.pair', 'pairing', 'denied', result.reason);
          this.send(res, 403, { error: result.reason });
          return;
        }
        this.pairLimiter.recordSuccess(clientKey);
        this.send(res, 200, { deviceId: result.deviceId });
        return;
      }

      if (req.method === 'POST' && url === '/handshake/hello') {
        // This endpoint must be reachable before any session exists, so it is the
        // one place an unauthenticated peer can make the server sign and remember.
        // Rate limit it per peer, and cap the pending table separately in the core.
        const clientKey = req.socket.remoteAddress ?? 'unknown';
        const verdict = this.handshakeLimiter.check(clientKey);
        if (!verdict.allowed) {
          this.send(res, 429, { error: verdict.reason, retryAfterMs: verdict.retryAfterMs });
          return;
        }
        this.handshakeLimiter.recordFailure(clientKey);
        const body = (await this.readJson(req)) as { clientPublicKey?: string; clientNonce?: string };
        const { challenge, handle: hsHandle } = this.handshake.acceptHello({
          clientPublicKey: String(body.clientPublicKey ?? ''),
          clientNonce: String(body.clientNonce ?? ''),
        });
        this.send(res, 200, { handle: hsHandle, challenge });
        return;
      }

      if (req.method === 'POST' && url === '/handshake/proof') {
        const body = (await this.readJson(req)) as { handle?: string; clientSignature?: string };
        const verified = this.handshake.verifyProof(String(body.handle ?? ''), {
          clientSignature: String(body.clientSignature ?? ''),
        });
        // The proven key must belong to a paired, non-revoked device.
        const device = this.remote.devices.findByPublicKey(verified.clientPublicKey);
        if (!device || device.revoked) {
          this.audit(
            device?.id ?? 'unpaired',
            'group.read',
            'handshake',
            'denied',
            device ? 'device was revoked' : 'device is not paired',
          );
          this.send(res, 403, { error: device ? 'device was revoked' : 'device is not paired' });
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
        if (!session) { this.send(res, 401, { error: 'no valid session; complete the handshake first' }); return; }
        if (!this.remote.devices.isTrusted(session.deviceId)) {
          this.sessions.delete(token);
          this.send(res, 401, { error: 'device was revoked' });
          return;
        }

        const body = (await this.readJson(req)) as {
          channel?: string; payload?: unknown; request?: SignedRequest;
        };
        const channel = String(body.channel ?? '');
        const signature = body.request;
        if (!signature) { this.send(res, 401, { error: 'request is not signed' }); return; }

        const capability = CHANNEL_CAPABILITY[channel as IpcChannel];
        if (!capability) {
          // The remote surface is deliberately narrower than the local one. Still
          // record the attempt: a device probing unexposed channels is signal.
          this.audit(session.deviceId, 'group.read', channel, 'denied', 'channel is not remotely exposed');
          this.send(res, 400, { error: 'channel not remotely exposed' });
          return;
        }

        const expectedDigest = digestOf(channel, body.payload);
        try {
          this.verifier.verify(signature, channel, expectedDigest, (deviceId) => {
            const device = this.remote.devices.get(deviceId);
            return device && !device.revoked ? device.publicKey : null;
          });
        } catch (e) {
          const reason = e instanceof SignatureError ? e.message : 'signature verification failed';
          this.audit(session.deviceId, capability, channel, 'denied', reason);
          this.send(res, 401, { error: reason });
          return;
        }

        const gate = this.remote.authorize(session.deviceId, capability, channel);
        if (!gate.decision.allowed) {
          this.send(res, 403, { error: gate.decision.reason, auditId: gate.audit.id });
          return;
        }

        session.lastUsedAt = this.clock();
        const result = await this.host.dispatch(channel as IpcChannel, body.payload);
        this.send(res, 200, { result, auditId: gate.audit.id });
        return;
      }

      this.send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof BodyTooLargeError) {
        // Answer first, then drop the socket: an oversized client must not keep
        // trickling bytes into a request the gateway has already refused.
        res.on('finish', () => req.socket.end(() => req.destroy()));
        this.send(res, 413, { error: 'request body too large' });
        return;
      }
      if (e instanceof PersistenceError) {
        // The remote device is told the truth in fixed words, not with a SQL error.
        console.error(`[secure-gateway] persist failed after ${e.channel}: ${e.detail}`);
        this.send(res, 507, { error: e.message });
        return;
      }
      // JSON syntax and handshake errors are caller mistakes; a host/registry
      // failure is not. SecureGatewayError retains its established 400 mapping.
      const isCaller = e instanceof HandshakeError || e instanceof SecureGatewayError || e instanceof SyntaxError;
      // The detail stays in the log. A message can name a file path or a SQL
      // fragment, and a remote caller has no business seeing either.
      if (!isCaller) {
        console.error('[secure-gateway] request failed:', e instanceof Error ? e.message : String(e));
      }
      this.send(res, isCaller ? 400 : 500, {
        error: isCaller ? (e instanceof Error ? e.message : String(e)) : 'request failed',
      });
    }
  }

  private audit(
    deviceId: Identifier,
    capability: AuditCapability,
    target: string,
    outcome: 'allowed' | 'denied',
    detail: string,
  ): void {
    this.remote.audit.append({ deviceId, capability, target, outcome, detail });
  }

  /**
   * Serves the built renderer for any non-API path, always selecting the phone
   * surface. Returns false when the path belongs to the API.
   */
  private async serveStatic(url: string, res: ServerResponse, headOnly: boolean): Promise<boolean> {
    const apiPrefixes = ['/invoke', '/pair', '/handshake', '/identity'];
    if (apiPrefixes.some((p) => url.startsWith(p))) return false;

    const root = normalize(this.config.staticDir!);
    const requested = url.replace(/^\/+/, '');
    const target = normalize(join(root, requested));
    if (!isInsideDir(root, target)) {
      this.send(res, 403, { error: 'forbidden' });
      return true;
    }

    // Both / and the phone route use the same shell; the renderer selects its
    // surface from the pathname. Assets remain ordinary files under the root.
    //
    // The prefix is `/m` or `/m/…`, not `startsWith('/m')`: the latter also rewrote
    // a real asset such as `/models.js` (or any future one) into the shell.
    let filePath = url === '/' || url === '/m' || url.startsWith('/m/') ? join(root, 'index.html') : target;
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch {
      // Unknown path: hand back the app shell so client routing can take over.
      filePath = join(root, 'index.html');
      try {
        data = await readFile(filePath);
      } catch {
        this.send(res, 404, { error: 'UI bundle not installed' });
        return true;
      }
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

export function parsePairingOffer(raw: string): PairingOffer {
  const parsed = JSON.parse(raw) as Partial<PairingOffer>;
  if (parsed.v !== 1) throw new SecureGatewayError('unsupported pairing offer version');
  if (!parsed.url || !parsed.serverKey || !parsed.code) {
    throw new SecureGatewayError('pairing offer is incomplete');
  }
  return parsed as PairingOffer;
}
