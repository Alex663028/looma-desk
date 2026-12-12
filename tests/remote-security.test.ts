import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { TrustedDevice } from '../src/contracts/domain.ts';
import { CollectingEventSink } from '../src/core/events.ts';
import {
  exportSpki,
  generateIdentity,
  isEd25519PublicKey,
  signBytes,
} from '../src/core/remote/device-identity.ts';
import { DeviceRegistry, DeviceRegistryError } from '../src/core/remote/device-registry.ts';
import { buildProof, ServerHandshake } from '../src/core/remote/handshake.ts';
import { RemoteAccess } from '../src/core/remote/remote-access.ts';
import {
  RequestVerifier,
  SignatureError,
  signRequest,
  signingPayload,
  type SignedRequest,
} from '../src/core/remote/signed-request.ts';

const NOW = 1_000_000;

function registryHarness() {
  const sink = new CollectingEventSink();
  const registry = new DeviceRegistry(sink, () => NOW);
  return { registry, sink };
}

function trustedDevice(publicKey: string, overrides: Partial<TrustedDevice> = {}): TrustedDevice {
  return {
    id: 'dev-default',
    label: 'phone',
    publicKey,
    pairedAt: NOW,
    lastSeenAt: NOW,
    revoked: false,
    grants: ['roster.read'],
    ...overrides,
  };
}

test('remote: canonical SPKI validation rejects padding, alternate encodings and non-Ed25519 keys', () => {
  const identity = generateIdentity(() => 0);
  const canonical = identity.publicKey;
  const der = Buffer.from(canonical, 'base64url');
  assert.equal(isEd25519PublicKey(canonical), true, 'the generated control key is accepted');

  // Same DER bytes, but standard base64 padding is not the canonical wire form.
  const padded = `${canonical}=`;
  assert.equal(Buffer.from(padded, 'base64url').equals(der), true);

  // A different final base64url character can carry nonzero unused padding bits
  // while decoding to exactly the same DER. The decoder must not normalise it.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastIndex = alphabet.indexOf(canonical.at(-1)!);
  assert.ok(lastIndex >= 0);
  const padBitVariant = `${canonical.slice(0, -1)}${alphabet[lastIndex | 1]!}`;
  assert.notEqual(padBitVariant, canonical);
  assert.equal(Buffer.from(padBitVariant, 'base64url').equals(der), true);

  // BER's indefinite-length outer sequence is an alternate encoding of the same
  // generated Ed25519 SPKI, not the canonical DER envelope used on the wire.
  const alternateDer = Buffer.concat([
    Buffer.from([der[0]!, 0x80]),
    der.subarray(2),
    Buffer.from([0x00, 0x00]),
  ]);
  assert.equal(alternateDer.subarray(2, -2).equals(der.subarray(2)), true);

  const ecKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
  assert.equal(ecKey.asymmetricKeyType, 'ec');
  const invalidKeys = new Map<string, string>([
    ['padded base64url', padded],
    ['nonzero base64url padding bits', padBitVariant],
    ['BER alternate-length SPKI', alternateDer.toString('base64url')],
    ['non-Ed25519 SPKI', exportSpki(ecKey)],
  ]);

  const { registry } = registryHarness();
  for (const [description, publicKey] of invalidKeys) {
    assert.equal(isEd25519PublicKey(publicKey), false, description);
    assert.throws(
      () => registry.pair('phone', publicKey),
      (error: unknown) => error instanceof DeviceRegistryError
        && /canonical Ed25519 SPKI/.test(error.message),
      description,
    );
  }
  assert.equal(registry.list().length, 0, 'no malformed key becomes a trusted device');
});

test('remote: a live device key cannot be paired twice', () => {
  const { registry, sink } = registryHarness();
  const publicKey = generateIdentity(() => 0).publicKey;
  const first = registry.pair('phone', publicKey);

  assert.throws(
    () => registry.pair('another phone', publicKey),
    (error: unknown) => error instanceof DeviceRegistryError
      && /already paired/.test(error.message),
  );
  assert.deepEqual(registry.list().map((device) => device.id), [first.id]);
  assert.equal(registry.list(true).length, 1, 'the rejected attempt creates no second row');
  assert.deepEqual(sink.ofType('remote.paired').map((event) => event.deviceId), [first.id]);
});

test('remote: revoking one legacy duplicate-key row revokes every live row for that key', () => {
  const { registry, sink } = registryHarness();
  const duplicateKey = generateIdentity(() => 0).publicKey;
  const otherKey = generateIdentity(() => 0).publicKey;
  // Legacy databases could contain these rows even though pair() now rejects them.
  registry.devices.set('dev-legacy-1', trustedDevice(duplicateKey, {
    id: 'dev-legacy-1', label: 'old phone', pairedAt: 1, lastSeenAt: 1,
  }));
  registry.devices.set('dev-legacy-2', trustedDevice(duplicateKey, {
    id: 'dev-legacy-2', label: 'older phone', pairedAt: 2, lastSeenAt: 2,
  }));
  registry.devices.set('dev-other', trustedDevice(otherKey, { id: 'dev-other' }));

  assert.equal(registry.revoke('dev-legacy-2'), true);
  assert.equal(registry.isTrustedKey(duplicateKey), false);
  assert.deepEqual(registry.list().map((device) => device.id), ['dev-other']);
  const duplicateRows = registry.list(true).filter((device) => device.publicKey === duplicateKey);
  assert.deepEqual(duplicateRows.map((device) => device.id).sort(), ['dev-legacy-1', 'dev-legacy-2']);
  assert.ok(duplicateRows.every((device) => device.revoked), 'every legacy row for the key is revoked');
  assert.equal(registry.get('dev-other')?.revoked, false, 'an unrelated key stays trusted');
  assert.deepEqual(
    sink.ofType('remote.revoked').map((event) => event.deviceId).sort(),
    ['dev-legacy-1', 'dev-legacy-2'],
  );
});

test('remote: re-pairing a revoked key creates a new device ID', () => {
  const { registry } = registryHarness();
  const publicKey = generateIdentity(() => 0).publicKey;
  const first = registry.pair('phone', publicKey);
  assert.equal(registry.revoke(first.id), true);

  const second = registry.pair('phone again', publicKey);
  assert.notEqual(second.id, first.id, 'the revoked record cannot become valid again');
  assert.equal(second.revoked, false);
  assert.equal(registry.get(first.id), undefined, 'the old session identity is gone');
  assert.deepEqual(registry.list().map((device) => device.id), [second.id]);
  assert.equal(registry.isTrustedKey(publicKey), true);
});

test('remote: defensive restore drops malformed device rows', () => {
  const { registry } = registryHarness();
  const publicKey = generateIdentity(() => 0).publicKey;
  const valid = trustedDevice(publicKey, { id: 'dev-valid', label: 'valid phone' });
  const malformed = [
    null,
    { ...valid, id: 'dev-bad-key', publicKey: `${publicKey}=` },
    { ...valid, id: 'dev-bad-time', pairedAt: -1 },
    { ...valid, id: 'dev-bad-grants', grants: ['not-a-capability'] },
  ];

  assert.equal(registry.restore([valid, ...malformed]), malformed.length);
  assert.deepEqual(registry.export(), [valid], 'only the well-formed row survives');
});

test('remote: defensive restore collapses duplicate IDs and duplicate keys', () => {
  const { registry } = registryHarness();
  const keyA = generateIdentity(() => 0).publicKey;
  const keyC = generateIdentity(() => 0).publicKey;

  const discarded = registry.restore([
    trustedDevice(keyA, { id: 'dev-shared', pairedAt: 10, lastSeenAt: 10 }),
    trustedDevice(keyC, { id: 'dev-shared', pairedAt: 20, lastSeenAt: 20 }),
    trustedDevice(keyA, { id: 'dev-key-a-old', pairedAt: 30, lastSeenAt: 30 }),
    trustedDevice(keyA, { id: 'dev-key-a-new', pairedAt: 40, lastSeenAt: 40 }),
    trustedDevice(keyC, { id: 'dev-key-c', pairedAt: 50, lastSeenAt: 50 }),
  ]);

  assert.equal(discarded, 3, 'one duplicate ID and two duplicate-key rows are collapsed');
  const restored = registry.export();
  assert.deepEqual(restored.map((device) => device.id).sort(), ['dev-key-a-new', 'dev-key-c']);
  assert.deepEqual(restored.map((device) => device.publicKey).sort(), [keyA, keyC].sort());
  assert.equal(new Set(restored.map((device) => device.id)).size, restored.length);
  assert.equal(new Set(restored.map((device) => device.publicKey)).size, restored.length);
});

test('remote: completePairing writes no core audit row when key validation or duplicate pairing fails', () => {
  const remote = new RemoteAccess({
    clock: () => NOW,
    pairingTtlMs: 60_000,
    codeFactory: () => 'CODE1234',
  });
  const publicKey = generateIdentity(() => 0).publicKey;
  remote.enable();
  remote.startPairing();

  const malformed = remote.completePairing('CODE1234', 'phone', `${publicKey}=`);
  assert.equal(malformed.ok, false);
  assert.match(malformed.reason, /canonical Ed25519 SPKI/);
  assert.equal(remote.auditRecords().length, 0, 'a malformed key writes no audit row');

  const paired = remote.completePairing('CODE1234', 'phone', publicKey);
  assert.equal(paired.ok, true, 'key validation failure does not burn the pairing code');
  assert.equal(remote.auditRecords().length, 1);

  remote.startPairing();
  const duplicate = remote.completePairing('CODE1234', 'duplicate', publicKey);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.reason, /already paired/);
  assert.equal(remote.auditRecords().length, 1, 'a failed duplicate pairing adds no core audit row');
  assert.equal(remote.devices.list().length, 1);
});

test('remote: signed requests with malformed or unsafe timestamps are rejected before nonce consumption', () => {
  const identity = generateIdentity(() => 0);
  const deviceId = 'dev-signed-request';
  const channel = 'remote';
  const digest = 'body-digest';
  const verifier = new RequestVerifier({ clock: () => 0 });
  const publicKeyOf = (id: string): string | null => id === deviceId ? identity.publicKey : null;
  const malformed: unknown[] = [
    undefined,
    null,
    '0',
    false,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
  ];

  malformed.forEach((issuedAt, index) => {
    const nonce = `malformed-${index}`;
    // Sign the malformed payload too, so only timestamp validation can reject it.
    const signature = signBytes(identity, signingPayload(
      deviceId, nonce, issuedAt as number, channel, digest,
    ));
    const request: SignedRequest = {
      deviceId,
      nonce,
      issuedAt: issuedAt as number,
      digest,
      signature,
    };
    assert.throws(
      () => verifier.verify(request, channel, digest, publicKeyOf),
      (error: unknown) => error instanceof SignatureError
        && /issuedAt must be a nonnegative safe integer/.test(error.message),
      `timestamp ${String(issuedAt)} must be rejected`,
    );
  });
  assert.equal(verifier.seenCount(), 0, 'malformed requests do not consume nonces');

  const valid = signRequest(identity, deviceId, channel, digest, () => 0, () => 'valid-nonce');
  verifier.verify(valid, channel, digest, publicKeyOf);
  assert.equal(verifier.seenCount(), 1, 'the verifier still accepts a valid request afterwards');
});

test('remote: a failed proof consumes its handle so a corrected proof cannot reuse it', () => {
  const serverIdentity = generateIdentity(() => 0);
  const clientIdentity = generateIdentity(() => 0);
  const wrongIdentity = generateIdentity(() => 0);
  const handshake = new ServerHandshake(serverIdentity, () => NOW);
  const clientNonce = 'client-nonce-0123456789';
  const { handle, challenge } = handshake.acceptHello({
    clientPublicKey: clientIdentity.publicKey,
    clientNonce,
  });
  assert.equal(handshake.pendingCount(), 1);

  const wrongProof = buildProof(wrongIdentity, clientNonce, challenge);
  assert.throws(
    () => handshake.verifyProof(handle, wrongProof),
    /client proof signature is invalid/,
  );
  assert.equal(handshake.pendingCount(), 0, 'the failed attempt consumes the handle');

  const correctedProof = buildProof(clientIdentity, clientNonce, challenge);
  assert.throws(
    () => handshake.verifyProof(handle, correctedProof),
    /unknown or expired handshake/,
    'the corrected proof cannot retry the consumed handle',
  );
  assert.equal(handshake.pendingCount(), 0);
});
