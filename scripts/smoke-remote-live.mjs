// Live remote-access smoke test: simulates a phone pairing with a running host
// over real TLS, completing the mutual handshake and issuing signed requests.
//
//   node scripts/smoke-remote-live.mjs
//
// Starts its own host on an ephemeral port with a throwaway database and TLS dir,
// so it never touches your real state.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { SecureGateway } from '../src/host/secure-gateway.ts';
import { PhoneClient } from '../src/core/remote/phone-client.ts';
import { loadOrCreateTls } from '../src/host/tls-context.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const workDir = mkdtempSync(join(tmpdir(), 'looma-remote-'));
const host = new AppHost({ dbPath: join(workDir, 'state.sqlite'), pairingCodeFactory: () => 'PAIR1234' });
const identity = generateIdentity();
const material = await loadOrCreateTls({ dir: join(workDir, 'tls'), extraNames: ['127.0.0.1'] });
const gateway = new SecureGateway(host, host.remote, identity, {
  host: '127.0.0.1',
  port: 0,
  tls: { cert: material.cert, key: material.key },
});

const report = {};
try {
  // Seed some state so the phone has something to read.
  const a1 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'copy' });
  const a2 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Coder', persona: 'code' });
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'Remote room', agentIds: [a1.id, a2.id],
  });
  await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'seed-1', body: 'Start',
  });

  host.beginPairing();
  const status = await gateway.start();
  const url = `https://127.0.0.1:${status.port}`;
  report.transport = { url, tls: 'self-signed', certFingerprint: material.fingerprint };

  const phone = new PhoneClient({ serverUrl: url });
  const serverIdentity = await phone.fetchIdentity();
  report.pinnedIdentity = serverIdentity.fingerprint;

  // Refuse to continue if the identity is not what we expect.
  if (serverIdentity.publicKey !== identity.publicKey) throw new Error('identity mismatch');

  const paired = await phone.pair('PAIR1234', 'Pixel 9');
  report.paired = { deviceId: paired.deviceId };

  const session = await phone.openSession();
  report.session = { deviceId: session.deviceId, expiresInMs: session.expiresAt - Date.now() };

  const agents = await phone.invoke(IPC_CHANNELS.agentList, undefined);
  report.readAgents = { count: agents.result.length, names: agents.result.map((a) => a.displayName) };

  const groups = await phone.invoke(IPC_CHANNELS.groupList, undefined);
  report.readGroups = { count: groups.result.length };

  const history = await phone.invoke(IPC_CHANNELS.groupHistory, { groupId: group.id });
  report.readHistory = { messages: history.result.length };

  // A write the baseline grant does not include: must be refused and audited.
  try {
    await phone.invoke(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'x', body: 'hi' });
    report.writeRefused = false;
  } catch (e) {
    report.writeRefused = { status: e.status, message: e.message };
  }

  // Grant send permission, then it must succeed.
  host.remote.grant(paired.deviceId, 'group.send', 60_000);
  const round = await phone.invoke(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'remote-1', body: 'From the phone',
  });
  report.writeAfterGrant = { reason: round.result.reason, messages: round.result.messages.length };

  // Revoke: the session must die immediately.
  host.remote.revokeDevice(paired.deviceId);
  try {
    await phone.invoke(IPC_CHANNELS.agentList, undefined);
    report.afterRevoke = 'UNEXPECTEDLY ALLOWED';
  } catch (e) {
    report.afterRevoke = { status: e.status, message: e.message };
  }

  const audit = host.remote.auditRecords();
  report.audit = {
    total: audit.length,
    allowed: audit.filter((r) => r.outcome === 'allowed').length,
    denied: audit.filter((r) => r.outcome === 'denied').length,
    capabilities: [...new Set(audit.map((r) => r.capability))],
  };

  console.log(JSON.stringify(report, null, 2));
  const ok = report.afterRevoke
    && typeof report.afterRevoke === 'object'
    && report.afterRevoke.status === 401
    && report.writeRefused
    && report.writeRefused.status === 403
    && report.audit.denied >= 1;
  console.log(`\nREMOTE SMOKE: ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) process.exitCode = 1;
} catch (e) {
  console.error('SMOKE FAILED:', e instanceof Error ? e.message : e);
  console.error(e instanceof Error ? e.stack : '');
  process.exitCode = 1;
} finally {
  await gateway.stop();
  host.close();
  rmSync(workDir, { recursive: true, force: true });
}
