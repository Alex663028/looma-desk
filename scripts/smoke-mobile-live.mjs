// Live phone flow against a running host: enable remote access through the UI's own
// dispatch, obtain the pairing QR, then pair and act as a phone would.
//
//   node scripts/smoke-mobile-live.mjs
//
// Starts its own host on an ephemeral port with a throwaway database and TLS dir.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { SecureGateway, buildPairingOffer } from '../src/host/secure-gateway.ts';
import { loadOrCreateTls } from '../src/host/tls-context.ts';
import { pairingQrSvg } from '../src/host/qr.ts';
import { generateIdentity, serializeIdentity, deserializeIdentity } from '../src/core/remote/device-identity.ts';
import { PhoneClient } from '../src/core/remote/phone-client.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const workDir = mkdtempSync(join(tmpdir(), 'looma-mob-'));
const dataDir = join(workDir, 'data');
const tlsDir = join(dataDir, 'tls');
mkdirSync(tlsDir, { recursive: true });

const host = new AppHost({ dbPath: join(dataDir, 'state.sqlite'), pairingCodeFactory: () => 'PAIR1234' });
host.restore();

const staticDir = join(process.cwd(), 'dist', 'renderer');
const ui = new WebServer(host, { staticDir, port: 0 });
const uiAddr = await ui.start();

let gateway = null;
const identityPath = join(tlsDir, 'device-identity.json');
const identity = existsSync(identityPath)
  ? deserializeIdentity(readFileSync(identityPath, 'utf8'))
  : generateIdentity();
if (!existsSync(identityPath)) writeFileSync(identityPath, serializeIdentity(identity), 'utf8');

host.remoteController = {
  start: async () => {
    if (!gateway) {
      const tls = await loadOrCreateTls({ dir: tlsDir, extraNames: ['127.0.0.1'] });
      gateway = new SecureGateway(host, host.remote, identity, {
        host: '127.0.0.1', port: 0, tls: { cert: tls.cert, key: tls.key }, staticDir,
      });
      host.beginPairing();
      await gateway.start();
      gateway.__tls = tls;
    }
    return {
      url: `https://127.0.0.1:${gateway.status().port}`,
      fingerprint: gateway.publicIdentity().fingerprint,
      certFingerprint: gateway.__tls.fingerprint,
    };
  },
  pairingQr: async () => {
    if (!gateway) return { svg: null, code: null };
    const challenge = host.beginPairing();
    if (!challenge) return { svg: null, code: null };
    const url = `https://127.0.0.1:${gateway.status().port}`;
    const offer = buildPairingOffer({
      url,
      fingerprint: gateway.publicIdentity().fingerprint,
      serverKey: gateway.publicIdentity().publicKey,
      code: challenge.code,
      expiresAt: challenge.expiresAt,
    });
    return { svg: pairingQrSvg(offer, { moduleSize: 5 }), code: challenge.code, url };
  },
  stop: async () => { if (gateway) { await gateway.disable(); gateway = null; } },
};

const report = {};
try {
  // Seed some state so the phone has something to show.
  const a1 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'copy' });
  const a2 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Coder', persona: 'code' });
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Mobile room', agentIds: [a1.id, a2.id] });
  await host.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'seed', body: 'Start' });
  report.seeded = { agents: 2, groups: 1 };

  // The UI path: enable remote through dispatch, then get the QR.
  const started = await host.dispatch(IPC_CHANNELS.remoteStart, undefined);
  report.remoteStart = { ok: started.ok, url: started.url, deviceFingerprint: started.fingerprint };
  const qr = await host.dispatch(IPC_CHANNELS.remotePairingQr, undefined);
  report.pairingQr = {
    svgBytes: qr.svg ? qr.svg.length : 0,
    hasCode: !!qr.code,
    code: qr.code,
  };

  // The phone side, driven with the real protocol over TLS.
  const phoneUrl = `https://127.0.0.1:${gateway.status().port}`;
  const phone = new PhoneClient({ serverUrl: phoneUrl });

  // Phone loads the UI shell first, exactly as a browser would.
  const shell = await fetch(`${phoneUrl}/m`);
  report.phoneShell = { status: shell.status, isHtml: (await shell.text()).includes('<div id="root">') };

  const id = await phone.fetchIdentity();
  report.pinnedIdentity = id.fingerprint;

  await phone.pair(qr.code, 'Pixel 9');
  await phone.openSession();
  report.paired = true;

  const agents = (await phone.invoke(IPC_CHANNELS.agentList, undefined)).result;
  const groups = (await phone.invoke(IPC_CHANNELS.groupList, undefined)).result;
  const history = (await phone.invoke(IPC_CHANNELS.groupHistory, { groupId: group.id })).result;
  report.reads = { agents: agents.length, groups: groups.length, messages: history.length };

  try {
    await phone.invoke(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'x', body: 'hi' });
    report.writeRefused = false;
  } catch (e) {
    report.writeRefused = { status: e.status, message: e.message };
  }

  host.remote.grant((await phone.openSession()).deviceId, 'group.send', 60_000);
  const round = (await phone.invoke(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'phone-1', body: 'From the phone',
  })).result;
  report.writeAfterGrant = { reason: round.reason, messages: round.messages.length };

  report.audit = host.remote.auditRecords().length;

  report.qrRendered = Boolean(qr.svg);

  console.log(JSON.stringify(report, null, 2));
  console.log('\nMOBILE SMOKE: PASS');
} catch (e) {
  console.error('MOBILE SMOKE FAILED:', e instanceof Error ? e.message : e);
  console.error(e instanceof Error ? e.stack : '');
  process.exitCode = 1;
} finally {
  if (gateway) await gateway.stop();
  await ui.stop();
  host.close();
  // This run owns a throwaway directory (SQLite database, TLS certificate and
  // the device identity private key). Leaving it in the OS temp directory would
  // leak key material and accumulate across runs; the script never used any of
  // it after exit, so remove the tree here.
  rmSync(workDir, { recursive: true, force: true });
}
