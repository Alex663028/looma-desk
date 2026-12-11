// Loopback-only remote gateway (F5 foundation, M2).
// - Nothing listens until the desktop user explicitly enables remote access.
// - Binds 127.0.0.1 only; no public exposure in M1–M4.
// - Every request goes through the SAME permission gate as local UI requests.
// - Real mutual device-key challenge/TLS is M4; M2 proves the control flow.
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RemoteCapability, Identifier } from '../contracts/domain.ts';
import { IPC_CHANNELS, type IpcChannel } from '../contracts/ipc.ts';
import type { AppHost } from './app-host.ts';
import { newId } from '../core/util.ts';
import { RemoteAccess } from '../core/remote/remote-access.ts';

export class GatewayError extends Error {}

// Maps a narrow IPC channel to the capability a remote device must hold.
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
  [IPC_CHANNELS.agentCreate]: 'group.send',
  [IPC_CHANNELS.agentTransition]: 'group.send',
  [IPC_CHANNELS.groupCreate]: 'group.send',
  [IPC_CHANNELS.groupSubmit]: 'group.send',
  [IPC_CHANNELS.groupRunRound]: 'group.send',
  [IPC_CHANNELS.groupStop]: 'group.send',
  [IPC_CHANNELS.skillInstall]: 'group.send',
  [IPC_CHANNELS.memoryWrite]: 'group.send',
  [IPC_CHANNELS.memoryForget]: 'group.send',
  [IPC_CHANNELS.remotePair]: 'group.send',
  [IPC_CHANNELS.remoteRevoke]: 'approval.resolve',
};

export interface GatewayConfig {
  host?: string;
  port?: number;
  clock?: () => number;
}

export interface GatewayStatus {
  listening: boolean;
  address: string | null;
  port: number | null;
  sessions: number;
}

interface PairBody { code: string; label: string }
interface InvokeBody { deviceId: Identifier; channel: IpcChannel; payload: unknown }

export class LocalGateway {
  server: Server | null = null;
  host: AppHost;
  remote: RemoteAccess;
  bindHost: string;
  port: number;
  clock: () => number;
  sessions = new Map<string, Identifier>(); // token -> deviceId

  constructor(host: AppHost, remote: RemoteAccess, config: GatewayConfig = {}) {
    this.host = host;
    this.remote = remote;
    this.bindHost = config.host ?? '127.0.0.1';
    this.port = config.port ?? 0;
    this.clock = config.clock ?? (() => Date.now());
  }

  // Explicit desktop action. Throws if remote access is off.
  async start(): Promise<GatewayStatus> {
    if (!this.remote.enabled) throw new GatewayError('remote access is disabled; nothing will listen');
    if (this.server) return this.status();
    const srv = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.port, this.bindHost, () => resolve());
    });
    this.server = srv;
    return this.status();
  }

  status(): GatewayStatus {
    if (!this.server) return { listening: false, address: null, port: null, sessions: this.sessions.size };
    const addr = this.server.address() as AddressInfo | null;
    return {
      listening: true,
      address: addr?.address ?? null,
      port: addr?.port ?? null,
      sessions: this.sessions.size,
    };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  disable(): void {
    this.sessions.clear();
    void this.stop();
    this.remote.disable();
  }

  private send(res: ServerResponse, code: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  private async readJson(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const b = Buffer.from(chunk as Uint8Array);
      size += b.length;
      if (size > limit) throw new GatewayError('request body too large');
      chunks.push(b);
    }
    if (size === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!this.remote.enabled) { this.send(res, 503, { error: 'remote disabled' }); return; }
      const url = (req.url ?? '/').split('?')[0] ?? '/';

      if (req.method === 'POST' && url === '/pair') {
        const body = (await this.readJson(req)) as unknown as PairBody;
        const r = this.remote.completePairing(String(body.code ?? ''), String(body.label ?? ''), `key-${newId('k')}`);
        if (!r.ok || !r.deviceId) { this.send(res, 403, { error: r.reason }); return; }
        const token = newId('tok');
        this.sessions.set(token, r.deviceId);
        this.send(res, 200, { deviceId: r.deviceId, token });
        return;
      }

      if (req.method === 'GET' && url === '/status') {
        this.send(res, 200, { enabled: true, devices: this.remote.status().pairedDevices });
        return;
      }

      if (req.method === 'POST' && url === '/invoke') {
        const token = String(req.headers['x-session-token'] ?? '');
        const deviceId = this.sessions.get(token);
        if (!deviceId) { this.send(res, 401, { error: 'no valid session' }); return; }
        const body = (await this.readJson(req)) as unknown as InvokeBody;
        if (body.deviceId !== deviceId) { this.send(res, 403, { error: 'device mismatch' }); return; }
        const capability = CHANNEL_CAPABILITY[body.channel];
        if (!capability) { this.send(res, 400, { error: 'channel not remotely exposed' }); return; }

        const gate = this.remote.authorize(deviceId, capability, String(body.channel));
        if (!gate.decision.allowed) {
          this.send(res, 403, { error: gate.decision.reason, auditId: gate.audit.id });
          return;
        }
        const result = await this.host.dispatch(body.channel, body.payload);
        this.send(res, 200, { result, auditId: gate.audit.id });
        return;
      }

      this.send(res, 404, { error: 'not found' });
    } catch (e) {
      this.send(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}
