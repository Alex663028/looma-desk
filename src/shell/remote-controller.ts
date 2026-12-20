// TLS remote gateway controller for the desktop main process.
//
// Extracted from `main.ts` so the gateway lifecycle can be read (and changed)
// without scrolling through window, tray and startup diagnostics. It implements the
// host's `RemoteController` interface, the same one `serve.ts` provides for the
// headless path.
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AppHost, RemoteController } from '../host/app-host.ts';
import { SecureGateway, buildPairingOffer, pairingOfferUrl } from '../host/secure-gateway.ts';
import { loadOrCreateTls } from '../host/tls-context.ts';
import { pairingQrSvg } from '../host/qr.ts';
import { generateIdentity, serializeIdentity, deserializeIdentity } from '../core/remote/device-identity.ts';

export interface DesktopRemoteControllerOptions {
  /** Directory that owns `tls/device-identity.json` and the cached certificate. */
  dataDir: string;
  host: AppHost;
  /** Built renderer, also served to a paired phone by the gateway. */
  staticDir: string;
  /** Non-internal IPv4 addresses, read on each use so a new LAN address is picked up. */
  lanAddresses: () => string[];
  note: (step: string, detail?: string) => void;
  trace: (line: string) => void;
  /** Keeps the app context's `gateway` field in sync with the live gateway. */
  onGatewayChange?: (gateway: SecureGateway | null) => void;
}

/**
 * The remote gateway as a host-level controller.
 *
 * Generate or reuse an Ed25519 identity, mint a self-signed TLS context, then start
 * the gateway on first use. Port 4311 is the documented one; if something else owns
 * it the gateway falls back to an ephemeral port and reports the URL it actually
 * bound, rather than failing with no way forward.
 */
export function createRemoteController(options: DesktopRemoteControllerOptions): RemoteController {
  const { dataDir, host, staticDir, lanAddresses, note, trace, onGatewayChange } = options;
  const tlsDir = join(dataDir, 'tls');
  const identityPath = join(tlsDir, 'device-identity.json');
  let gateway: SecureGateway | null = null;

  const setGateway = (next: SecureGateway | null): void => {
    gateway = next;
    onGatewayChange?.(next);
  };

  async function ensureGateway(): Promise<SecureGateway> {
    if (gateway) return gateway;
    mkdirSync(tlsDir, { recursive: true });
    const identity = existsSync(identityPath)
      ? deserializeIdentity(readFileSync(identityPath, 'utf8'))
      : generateIdentity();
    if (!existsSync(identityPath)) {
      // The private key is what a paired phone pins. Keep it out of other users'
      // reach on POSIX; on Windows the profile ACL is the boundary.
      writeFileSync(identityPath, serializeIdentity(identity), { encoding: 'utf8', mode: 0o600 });
    }
    const tls = await loadOrCreateTls({ dir: tlsDir, extraNames: lanAddresses() });
    const startOn = async (port: number): Promise<SecureGateway> => {
      const g = new SecureGateway(host, host.remote, identity, {
        host: '0.0.0.0',
        port,
        tls: { cert: tls.cert, key: tls.key },
        staticDir,
      });
      host.beginPairing();
      await g.start();
      return g;
    };
    let started: SecureGateway;
    try {
      started = await startOn(4311);
    } catch (e) {
      note('remote gateway 4311 unavailable', e instanceof Error ? e.message : String(e));
      started = await startOn(0);
    }
    setGateway(started);
    trace(`remote gateway listening on ${started.status().port}`);
    return started;
  }

  const lanUrl = (g: SecureGateway): string => {
    const lan = lanAddresses()[0] ?? '127.0.0.1';
    return `https://${lan}:${g.status().port}`;
  };

  return {
    async start() {
      const g = await ensureGateway();
      const fingerprint = existsSync(join(tlsDir, 'gateway.json'))
        ? (JSON.parse(readFileSync(join(tlsDir, 'gateway.json'), 'utf8')) as { fingerprint: string }).fingerprint
        : '';
      return {
        url: lanUrl(g),
        fingerprint: g.publicIdentity().fingerprint,
        certFingerprint: fingerprint,
      };
    },
    async pairingQr() {
      // Asking for a code is itself a request to be reachable: start on demand so
      // the command palette and the pane behave the same way.
      const g = await ensureGateway();
      const challenge = host.beginPairing();
      if (!challenge) return { svg: null, code: null };
      const offer = buildPairingOffer({
        url: lanUrl(g),
        fingerprint: g.publicIdentity().fingerprint,
        serverKey: g.publicIdentity().publicKey,
        code: challenge.code,
        expiresAt: challenge.expiresAt,
      });
      return {
        svg: pairingQrSvg(pairingOfferUrl(lanUrl(g), offer), { moduleSize: 6 }),
        code: challenge.code,
        url: lanUrl(g),
        fingerprint: g.publicIdentity().fingerprint,
      };
    },
    async stop() {
      if (gateway) {
        await gateway.disable();
        setGateway(null);
      }
    },
  };
}
