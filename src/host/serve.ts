// Runnable entry point.
//   node src/host/serve.ts                 local UI on 127.0.0.1:4310
//   node src/host/serve.ts --remote        also start the TLS remote gateway
//
// The remote gateway stays off unless explicitly enabled here or from the UI.
//
// `./preflight.ts` must stay the first import: it verifies that this runtime carries
// `node:sqlite` before `app-host.ts` (which needs it) is even linked.
import './preflight.ts';
import { setCoreLocale } from '../core/i18n.ts';
import { APP_VERSION } from '../contracts/domain.ts';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { AppHost } from './app-host.ts';
import { WebServer } from './web-server.ts';
import { SecureGateway, buildPairingOffer, pairingOfferUrl } from './secure-gateway.ts';
import { loadOrCreateTls } from './tls-context.ts';
import { pairingQrSvg } from './qr.ts';
import { generateIdentity, serializeIdentity, deserializeIdentity } from '../core/remote/device-identity.ts';
import { generateLocalToken, TOKEN_FRAGMENT_KEY } from './local-auth.ts';
import { deriveCodec, type SecretsCodec } from '../core/models/credentials.ts';
import { credentialKeysFromEnv, loadOrCreateKeyFile, rotateCredentialsFile } from './credentials-key.ts';
import { acquireInstanceLock, InstanceLockError, type InstanceLock } from './instance-lock.ts';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const hasFlag = (flag: string): boolean => process.argv.includes(flag);
// Headless runs have no renderer to send Accept-Language; LOOMA_LOCALE covers them.
setCoreLocale(process.env['LOOMA_LOCALE']);

const port = Number(arg('--port') ?? 4310);
const staticDir = arg('--static') ?? join(repoRoot, 'dist', 'renderer');
const dataDir = arg('--data') ?? join(repoRoot, 'data');
const dbPath = arg('--db') ?? join(dataDir, 'state.sqlite');
const remoteRequested = hasFlag('--remote');

if (!existsSync(staticDir)) {
  console.error(`UI bundle not found at ${staticDir}`);
  console.error('Build it first:  pnpm run build:ui');
  process.exit(1);
}

mkdirSync(dataDir, { recursive: true });

// One process per data directory. The lock is taken before the database or any
// credential file is touched, so a second launch exits with a clear message instead
// of racing the first one's writes.
let instanceLock: InstanceLock;
try {
  instanceLock = acquireInstanceLock(dataDir);
} catch (e) {
  console.error(e instanceof InstanceLockError ? e.message : `Could not lock data directory: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
process.on('exit', () => instanceLock.release());

/**
 * Chooses the credential codec for a headless run.
 *
 * `LOOMA_CREDENTIAL_KEY` (hex or base64url) keeps the key out of the data directory;
 * `--credential-key <path>` does the same with a file. Without either, the key file
 * still lives beside the database for compatibility. Pass `--no-persist-keys` to go
 * back to memory-only.
 */
function buildCredentialSetup(): { credentialsPath: string; codec: SecretsCodec; detail: string } | null {
  if (hasFlag('--no-persist-keys')) return null;
  const credentialsPath = join(dirname(dbPath), 'credentials.json');
  const envKeys = credentialKeysFromEnv(process.env);
  if (envKeys) {
    const codec = deriveCodec(envKeys.current, envKeys.previous);
    let detail = 'key from environment';
    if (envKeys.previous.length > 0) {
      try {
        const rotated = rotateCredentialsFile(credentialsPath, codec);
        detail += `; previous keys: ${envKeys.previous.length}`;
        if (rotated) detail += `; re-sealed ${rotated.rotated}, kept ${rotated.skipped}`;
        if (rotated && rotated.skipped > 0) {
          console.error(`Warning: ${rotated.skipped} credential(s) could not be opened and were kept unchanged`);
        }
      } catch (error) {
        console.error('Credential rotation failed:', error instanceof Error ? error.message : String(error));
      }
    }
    return { credentialsPath, codec, detail };
  }
  const keyPath = arg('--credential-key') ?? join(dirname(dbPath), 'credentials.key');
  return { credentialsPath, codec: deriveCodec(loadOrCreateKeyFile(keyPath)), detail: `key file ${keyPath}` };
}

const credentialSetup = buildCredentialSetup();
if (credentialSetup) {
  console.log(`Credentials: ${credentialSetup.credentialsPath} sealed (${credentialSetup.detail})`);
}

const host = new AppHost({
  dbPath,
  appVersion: APP_VERSION,
  // A private runtime beside the database, matching the desktop shell.
  runtimeDir: join(dirname(dbPath), 'runtime'),
  catalogPath: join(dirname(dbPath), 'agent-catalog.json'),
  ...(credentialSetup ? {
    credentialsPath: credentialSetup.credentialsPath,
    secretsCodec: credentialSetup.codec,
  } : {}),
  log: (step, detail) => console.log(`[catalog] ${step}${detail ? ` ${detail}` : ''}`),
});
host.restore();
void host.syncInstalledCatalogAgents().catch((e: unknown) => {
  console.log(`[catalog] agent sync failed: ${e instanceof Error ? e.message : String(e)}`);
});
// Schedules start with the host, not with the window: a headless run and a desktop
// run must fire the same triggers on the same cadence.
host.startTriggers();

// A fresh token each launch: a stale one cannot be replayed across restarts.
const localToken = generateLocalToken();
const server = new WebServer(host, { staticDir, port, localToken, startupNotice: null });
const addr = await server.start();
const baseUrl = `http://${addr.address}:${addr.port}`;
// The token travels in the URL fragment. A fragment is never sent to the server, so
// the served document carries no credential and an unauthenticated GET cannot
// recover one. Print it once, here, where the person starting the server can see it.
const uiUrl = `${baseUrl}/#${TOKEN_FRAGMENT_KEY}=${encodeURIComponent(localToken)}`;
console.log(`Looma Desk is running at ${baseUrl}`);
console.log(`Open this URL (it carries the API token): ${uiUrl}`);
console.log(`Database: ${dbPath}`);

// --- optional remote gateway -------------------------------------------------
let gateway: SecureGateway | null = null;
/** Files that held live pairing material, removed on shutdown. */
const cleanupPaths: string[] = [];

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

async function startRemote(): Promise<void> {
  const tlsDir = join(dataDir, 'tls');
  const identityPath = join(tlsDir, 'device-identity.json');
  mkdirSync(tlsDir, { recursive: true });

  // A stable device identity is what the phone pins; losing it would force repair.
  let identity;
  if (existsSync(identityPath)) {
    identity = deserializeIdentity(readFileSync(identityPath, 'utf8'));
  } else {
    identity = generateIdentity();
    writeFileSync(identityPath, serializeIdentity(identity), { encoding: 'utf8', mode: 0o600 });
  }

  const tls = await loadOrCreateTls({ dir: tlsDir, extraNames: lanAddresses() });
  gateway = new SecureGateway(host, host.remote, identity, {
    host: '0.0.0.0',
    port: Number(arg('--remote-port') ?? 4311),
    tls: { cert: tls.cert, key: tls.key },
    staticDir,
  });

  host.beginPairing();
  const status = await gateway.start();
  const lan = lanAddresses()[0] ?? '127.0.0.1';
  const url = `https://${lan}:${status.port}`;

  console.log('');
  console.log('Remote access is ON (TLS).');
  console.log(`  Listen address : https://0.0.0.0:${status.port}`);
  console.log(`  Phone should use: ${url}`);
  console.log(`  Certificate    : ${tls.fingerprint}`);
  console.log(`  Device identity: ${identity.fingerprint}`);
  console.log('');
  showPairing();
}

function showPairing(): void {
  if (!gateway) return;
  const challenge = host.beginPairing();
  if (!challenge) return;
  const lan = lanAddresses()[0] ?? '127.0.0.1';
  const offer = buildPairingOffer({
    url: `https://${lan}:${gateway.status().port}`,
    fingerprint: gateway.publicIdentity().fingerprint,
    serverKey: gateway.publicIdentity().publicKey,
    code: challenge.code,
    expiresAt: challenge.expiresAt,
  });
  const scanUrl = pairingOfferUrl(`https://${lan}:${gateway.status().port}`, offer);
  console.log(`Pairing code: ${challenge.code}  (expires in ${Math.round((challenge.expiresAt - Date.now()) / 1000)}s)`);
  console.log(`Scan or open: ${scanUrl}`);
  // Writing the QR or the code to disk puts live pairing material in a file that
  // outlives the code. It is opt-in, written owner-only, and the files are removed
  // when the process shuts down.
  if (hasFlag('--write-pairing')) {
    const svgPath = join(dataDir, 'pairing.svg');
    const offerPath = join(dataDir, 'pairing.json');
    try {
      writeFileSync(svgPath, pairingQrSvg(scanUrl, { moduleSize: 5 }), { encoding: 'utf8', mode: 0o600 });
      writeFileSync(offerPath, offer, { encoding: 'utf8', mode: 0o600 });
      console.log(`QR SVG saved to: ${svgPath}`);
    } catch (e) {
      console.error('Could not write pairing files:', e instanceof Error ? e.message : e);
    }
    cleanupPaths.push(svgPath, offerPath);
  }
  console.log('');
}

// Let the UI drive remote access: the same dispatch path works in the browser and
// in the desktop window.
host.remoteController = {
  start: async () => {
    if (!gateway) await startRemote();
    const lan = lanAddresses()[0] ?? '127.0.0.1';
    const tlsFingerprint = existsSync(join(dataDir, 'tls', 'gateway.json'))
      ? (JSON.parse(readFileSync(join(dataDir, 'tls', 'gateway.json'), 'utf8')) as { fingerprint: string }).fingerprint
      : '';
    return {
      url: `https://${lan}:${gateway!.status().port}`,
      fingerprint: gateway!.publicIdentity().fingerprint,
      certFingerprint: tlsFingerprint,
    };
  },
  pairingQr: async () => {
    if (!gateway) return { svg: null, code: null };
    const challenge = host.beginPairing();
    if (!challenge) return { svg: null, code: null };
    const lan = lanAddresses()[0] ?? '127.0.0.1';
    const url = `https://${lan}:${gateway.status().port}`;
    const offer = buildPairingOffer({
      url,
      fingerprint: gateway.publicIdentity().fingerprint,
      serverKey: gateway.publicIdentity().publicKey,
      code: challenge.code,
      expiresAt: challenge.expiresAt,
    });
    return {
      svg: pairingQrSvg(pairingOfferUrl(url, offer), { moduleSize: 5 }),
      code: challenge.code,
      url,
      fingerprint: gateway.publicIdentity().fingerprint,
    };
  },
  stop: async () => {
    if (gateway) {
      await gateway.disable();
      gateway = null;
    }
  },
};

if (remoteRequested) {
  await startRemote();
}

// --- shutdown ----------------------------------------------------------------
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nSaving state…');
  try {
    host.save();
  } catch (e) {
    console.error('Save failed:', e instanceof Error ? e.message : e);
  }
  // Each teardown step is guarded on its own: a failing stop must not skip the
  // remaining ones, and — because this runs from a signal handler — must not become
  // an unhandled rejection, which terminates the process with a non-zero code on
  // Node 24 and 26 alike. State is already saved above, so the worst case here is a
  // socket that outlives the process by a moment.
  try {
    if (gateway) await gateway.stop();
  } catch (e) {
    console.error('Gateway stop failed:', e instanceof Error ? e.message : e);
  }
  try {
    await server.stop();
  } catch (e) {
    console.error('Server stop failed:', e instanceof Error ? e.message : e);
  }
  try {
    host.close();
  } catch (e) {
    console.error('Database close failed:', e instanceof Error ? e.message : e);
  }
  instanceLock.release();
  // Live pairing material must not survive the process that issued it.
  for (const file of cleanupPaths) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch { /* best effort */ }
  }
  process.exit(0);
}

// The signal handlers below are handed a promise they cannot await. `shutdown()`
// already catches every step, but a throw from outside those guards would otherwise
// surface as an unhandled rejection and turn a clean Ctrl-C into a crash report.
process.on('SIGINT', () => { void shutdown().catch(() => process.exit(1)); });
process.on('SIGTERM', () => { void shutdown().catch(() => process.exit(1)); });
