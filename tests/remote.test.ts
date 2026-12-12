import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteAccess } from '../src/core/remote/remote-access.ts';
import { CollectingEventSink } from '../src/core/events.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';

// Stable per-fixture identities keep repeated calls within a test on the same key.
const deviceKeys = Array.from({ length: 4 }, () => generateIdentity(() => 0).publicKey);
const deviceKey = (n: number): string => deviceKeys[n]!;

function harness() {
  let t = 1_000_000;
  const clock = () => t;
  const advance = (ms: number) => { t += ms; };
  const sink = new CollectingEventSink();
  const remote = new RemoteAccess({ clock, sink, pairingTtlMs: 60_000, sessionTtlMs: 30_000, codeFactory: () => 'CODE1234' });
  return { remote, advance, sink };
}

test('F5: remote is off by default; enable is an explicit action', () => {
  const { remote } = harness();
  assert.equal(remote.status().enabled, false);
  assert.equal(remote.startPairing(), null, 'no pairing material while disabled');
  const r = remote.completePairing('CODE1234', 'phone', deviceKey(0));
  assert.equal(r.ok, false);
  assert.match(r.reason, /disabled/i);
});

test('F5: pairing code is single-use and expires', () => {
  const { remote, advance } = harness();
  remote.enable();
  remote.startPairing();
  const first = remote.completePairing('CODE1234', 'phone-1', deviceKey(1));
  assert.equal(first.ok, true);
  assert.equal(remote.completePairing('CODE1234', 'phone-2', deviceKey(2)).ok, false, 'code cannot be reused');

  remote.startPairing();
  advance(61_000);
  const expired = remote.completePairing('CODE1234', 'phone-3', deviceKey(3));
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, 'pairing code expired');
});

test('F5: wrong code is denied and pairing produces no device', () => {
  const { remote } = harness();
  remote.enable();
  remote.startPairing();
  const bad = remote.completePairing('WRONG', 'phone', 'key');
  assert.equal(bad.ok, false);
  assert.equal(remote.devices.list().length, 0);
  assert.equal(remote.auditRecords().length, 0, 'a failed pairing writes no audit record');
});

test('F5: baseline grants are read-only; sends are denied and recorded', () => {
  const { remote } = harness();
  remote.enable();
  remote.startPairing();
  const p = remote.completePairing('CODE1234', 'phone', deviceKey(0));
  const id = p.deviceId!;

  assert.equal(remote.authorize(id, 'roster.read', 'roster').decision.allowed, true);
  const denied = remote.authorize(id, 'group.send', 'g1');
  assert.equal(denied.decision.allowed, false);
  assert.equal(denied.audit.outcome, 'denied');
  assert.equal(remote.auditRecords().filter((r) => r.outcome === 'denied').length, 1);
});

test('F5: input control requires an explicit time-limited session grant', () => {
  const { remote, advance } = harness();
  remote.enable();
  remote.startPairing();
  const id = remote.completePairing('CODE1234', 'phone', deviceKey(0)).deviceId!;
  assert.equal(remote.authorize(id, 'input.control', 'screen').decision.allowed, false);
  assert.equal(remote.grant(id, 'input.control', 10_000).allowed, true);
  assert.equal(remote.authorize(id, 'input.control', 'screen').decision.allowed, true);
  advance(11_000);
  assert.equal(remote.authorize(id, 'input.control', 'screen').decision.allowed, false, 'grant auto-expires');
});

test('F5: revoking a device immediately invalidates it', () => {
  const { remote } = harness();
  remote.enable();
  remote.startPairing();
  const id = remote.completePairing('CODE1234', 'phone', deviceKey(0)).deviceId!;
  assert.equal(remote.authorize(id, 'roster.read', 'roster').decision.allowed, true);
  assert.equal(remote.revokeDevice(id), true);
  assert.equal(remote.authorize(id, 'roster.read', 'roster').decision.allowed, false);
  assert.equal(remote.status().pairedDevices, 0);
});

test('F5: emergency disconnect all revokes devices and grants', () => {
  const { remote } = harness();
  remote.enable();
  remote.startPairing();
  const id = remote.completePairing('CODE1234', 'phone', deviceKey(0)).deviceId!;
  remote.grant(id, 'screen.view', 60_000);
  assert.ok(remote.status().activeGrants > 0);
  remote.disable();
  assert.equal(remote.status().enabled, false);
  assert.equal(remote.status().pairedDevices, 0);
  assert.equal(remote.status().activeGrants, 0);
  assert.equal(remote.authorize(id, 'roster.read', 'roster').decision.allowed, false);
});

test('F5: every remote action appears in the exported audit log', () => {
  const { remote } = harness();
  remote.enable();
  remote.startPairing();
  const id = remote.completePairing('CODE1234', 'phone', deviceKey(0)).deviceId!;
  remote.authorize(id, 'roster.read', 'roster');
  remote.authorize(id, 'approval.resolve', 'a1');
  remote.authorize(id, 'input.control', 'screen');
  const log = remote.auditRecords();
  assert.equal(log.filter((r) => r.capability !== 'device.pair').length, 3,
    'every capability action is audited');
  assert.deepEqual(
    log.filter((r) => r.capability !== 'device.pair').map((r) => r.outcome),
    ['allowed', 'denied', 'denied'],
  );
  assert.equal(log.filter((r) => r.capability === 'device.pair').length, 1,
    'pairing itself is audited');
  assert.ok(log.every((r) => r.deviceId === id && r.at > 0));
});
