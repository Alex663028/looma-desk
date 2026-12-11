import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppHost } from '../src/host/app-host.ts';
import { LocalGateway, GatewayError } from '../src/host/local-gateway.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

async function post(port: number, path: string, body: unknown, token?: string): Promise<{ code: number; json: any }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-session-token': token } : {}) },
    body: JSON.stringify(body),
  });
  return { code: r.status, json: await r.json() };
}

function setup() {
  const host = new AppHost({ pairingCodeFactory: () => 'PAIR1234' });
  const gateway = new LocalGateway(host, host.remote, { clock: host.clock });
  return { host, gateway };
}

test('F5: with remote off, no listening endpoint exists', async () => {
  const { host, gateway } = setup();
  assert.deepEqual(gateway.status(), { listening: false, address: null, port: null, sessions: 0 });
  await assert.rejects(() => gateway.start(), GatewayError);
  host.close();
});

test('F5: enabling binds loopback only and pairs a phone', async () => {
  const { host, gateway } = setup();
  const challenge = host.beginPairing();
  assert.equal(challenge?.code, 'PAIR1234');
  const s = await gateway.start();
  assert.equal(s.listening, true);
  assert.equal(s.address, '127.0.0.1');
  assert.ok(s.port && s.port > 0);

  const paired = await post(s.port!, '/pair', { code: 'PAIR1234', label: 'phone' });
  assert.equal(paired.code, 200);
  assert.ok(paired.json.deviceId);
  assert.ok(paired.json.token);
  await gateway.stop();
  host.close();
});

test('F5: wrong pairing code is rejected', async () => {
  const { host, gateway } = setup();
  host.beginPairing();
  const s = await gateway.start();
  const bad = await post(s.port!, '/pair', { code: 'WRONG', label: 'phone' });
  assert.equal(bad.code, 403);
  await gateway.stop();
  host.close();
});

test('F5: read-only device can read but cannot send; denial is audited', async () => {
  const { host, gateway } = setup();
  host.beginPairing();
  const s = await gateway.start();
  const p = await post(s.port!, '/pair', { code: 'PAIR1234', label: 'phone' });
  const token = p.json.token as string;
  const deviceId = p.json.deviceId as string;

  const ok = await post(s.port!, '/invoke', { deviceId, channel: IPC_CHANNELS.agentList, payload: undefined }, token);
  assert.equal(ok.code, 200);
  assert.ok(Array.isArray(ok.json.result));

  const denied = await post(s.port!, '/invoke', {
    deviceId, channel: IPC_CHANNELS.agentCreate, payload: { displayName: 'X', persona: 'y' },
  }, token);
  assert.equal(denied.code, 403);
  assert.ok(denied.json.auditId);
  assert.equal(host.remote.auditRecords().filter((r) => r.outcome === 'denied').length, 1);
  await gateway.stop();
  host.close();
});

test('F5: session token is required and device identity must match', async () => {
  const { host, gateway } = setup();
  host.beginPairing();
  const s = await gateway.start();
  const p = await post(s.port!, '/pair', { code: 'PAIR1234', label: 'phone' });
  const token = p.json.token as string;
  const deviceId = p.json.deviceId as string;

  assert.equal((await post(s.port!, '/invoke', { deviceId, channel: IPC_CHANNELS.agentList })).code, 401);
  const mismatch = await post(s.port!, '/invoke', { deviceId: 'someone-else', channel: IPC_CHANNELS.agentList }, token);
  assert.equal(mismatch.code, 403);
  await gateway.stop();
  host.close();
});

test('F5: disabling the gateway stops listening and clears sessions', async () => {
  const { host, gateway } = setup();
  host.beginPairing();
  const s = await gateway.start();
  const p = await post(s.port!, '/pair', { code: 'PAIR1234', label: 'phone' });
  assert.ok(p.json.token);
  await gateway.disable();
  assert.equal(gateway.status().listening, false);
  assert.equal(gateway.sessions.size, 0);
  assert.equal(host.remote.status().enabled, false);
  host.close();
});
