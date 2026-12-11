import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { generateIdentity, signBytes, type PrivateIdentity } from '../src/core/remote/device-identity.ts';
import { ServerHandshake } from '../src/core/remote/handshake.ts';
import { createIdentity, clientChallengeTranscript } from '../src/renderer/mobile/phone-crypto.ts';
import { pairMobile, handshakeMobile } from '../src/renderer/mobile/mobile-pairing.ts';
import { PhoneClient, PhoneClientError } from '../src/core/remote/phone-client.ts';

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

interface FakeOptions {
  fingerprint?: string;
  challengeKey?: string;
  challengeSignature?: string;
  /** Device id returned by the Nth /handshake/proof call, in order. */
  proofDeviceIds?: string[];
  expiresInMs?: number;
  capabilities?: unknown;
  nonJson?: boolean;
}

async function fakeGateway(server: PrivateIdentity, options: FakeOptions = {}) {
  const client = await createIdentity();
  const protocolClient = generateIdentity();
  const handshake = new ServerHandshake(server);
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const proofDeviceIds = [...(options.proofDeviceIds ?? [])];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), 'https://phone.test').pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ path, body });
    const send = (status: number, payload: unknown): Response => {
      if (options.nonJson) return new Response('not json', { status });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };
    if (path === '/identity') {
      return send(200, {
        identity: {
          publicKey: server.publicKey,
          fingerprint: options.fingerprint ?? server.fingerprint,
        },
      });
    }
    if (path === '/pair') {
      assert.ok([client.publicKey, protocolClient.publicKey].includes(String(body['publicKey'])));
      return send(200, { deviceId: 'device-1' });
    }
    if (path === '/handshake/hello') {
      const accepted = handshake.acceptHello({
        clientPublicKey: String(body['clientPublicKey']),
        clientNonce: String(body['clientNonce']),
      });
      const challengeKey = options.challengeKey ?? accepted.challenge.serverPublicKey;
      const transcript = clientChallengeTranscript(
        String(body['clientNonce']),
        accepted.challenge.serverNonce,
        String(body['clientPublicKey']),
        challengeKey,
      );
      // The normal path signs the exact transcript the browser will verify.
      const signature = options.challengeKey
        ? signBytes(server, transcript)
        : options.challengeSignature ?? accepted.challenge.serverSignature;
      return send(200, {
        handle: accepted.handle,
        challenge: { ...accepted.challenge, serverPublicKey: challengeKey, serverSignature: signature },
      });
    }
    if (path === '/handshake/proof') {
      const verified = handshake.verifyProof(String(body['handle']), {
        clientSignature: String(body['clientSignature']),
      });
      assert.ok([client.publicKey, protocolClient.publicKey].includes(verified.clientPublicKey));
      // The first proof belongs to pairing; a substituted identity is only
      // interesting on a later (re-)handshake, which is what pairMobile already
      // covers on its own. The queue is consumed in call order.
      const deviceId = proofDeviceIds.length > 0 ? proofDeviceIds.shift()! : 'device-1';
      return send(200, {
        deviceId,
        sessionToken: 'session-token',
        expiresInMs: options.expiresInMs ?? 60_000,
        capabilities: options.capabilities,
      });
    }
    return send(404, { error: `unexpected ${path}` });
  }) as typeof fetch;
  return { client, protocolClient, calls, fetchImpl };
}

test('mobile pairing: first attempt returns fresh credentials and trusted capabilities', async () => {
  const server = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server, {
    capabilities: ['roster.read', 'group.send', 'group.send', 'not-a-capability', 42],
  });
  const session = await pairMobile({
    identity: client,
    code: ' 123456 ',
    label: ' Pixel ',
    fetchImpl,
    now: () => 1000,
  });
  assert.deepEqual(calls.map((c) => c.path), [
    '/identity', '/pair', '/handshake/hello', '/handshake/proof',
  ]);
  assert.equal(calls[1]?.body['code'], '123456');
  assert.equal(calls[1]?.body['label'], 'Pixel');
  assert.deepEqual(session, {
    deviceId: 'device-1',
    token: 'session-token',
    expiresAt: 61_000,
    capabilities: ['roster.read', 'group.send'],
    serverPublicKey: server.publicKey,
    serverFingerprint: server.fingerprint,
  });
});

test('mobile pairing: capability snapshots follow baseline, grant and revocation', async () => {
  const server = generateIdentity();
  const baseline = ['roster.read', 'group.read', 'artifact.read'];
  const options: FakeOptions = { capabilities: baseline };
  const { client, fetchImpl } = await fakeGateway(server, options);
  const pair = () => pairMobile({ identity: client, code: '123456', label: 'Pixel', fetchImpl });

  assert.deepEqual((await pair()).capabilities, baseline);

  options.capabilities = [...baseline, 'group.send'];
  assert.deepEqual((await pair()).capabilities, [...baseline, 'group.send']);

  options.capabilities = baseline;
  assert.deepEqual((await pair()).capabilities, baseline, 'a revoked grant disappears from the next proof');
});

test('mobile pairing: PhoneClient exposes only known deduplicated capabilities', async () => {
  const server = generateIdentity();
  const { protocolClient, fetchImpl } = await fakeGateway(server, {
    capabilities: ['roster.read', 'group.read', 'artifact.read', 'group.send', 'group.send', 'future.capability', 42],
  });
  const phone = new PhoneClient({
    serverUrl: 'https://phone.test',
    identity: protocolClient,
    fetchImpl,
    clock: () => 1000,
  });

  const paired = await phone.pair('123456', 'Pixel');
  const session = await phone.openSession();

  assert.equal(session.deviceId, paired.deviceId);
  assert.deepEqual(session.capabilities, [
    'roster.read', 'group.read', 'artifact.read', 'group.send',
  ]);
  assert.deepEqual(phone.session, session, 'the client retains the trusted snapshot');
});

test('mobile pairing: PhoneClient treats an omitted capabilities field as no capabilities', async () => {
  const server = generateIdentity();
  const { protocolClient, fetchImpl } = await fakeGateway(server);
  const phone = new PhoneClient({ serverUrl: 'https://phone.test', identity: protocolClient, fetchImpl });

  await phone.pair('123456', 'Pixel');
  const session = await phone.openSession();

  assert.deepEqual(session.capabilities, []);
});

test('mobile pairing: PhoneClient rejects a proof for a different paired device', async () => {
  const server = generateIdentity();
  const { protocolClient, fetchImpl } = await fakeGateway(server, { proofDeviceIds: ['device-2'] });
  const phone = new PhoneClient({ serverUrl: 'https://phone.test', identity: protocolClient, fetchImpl });

  await phone.pair('123456', 'Pixel');
  await assert.rejects(
    () => phone.openSession(),
    (error: unknown) => {
      assert.ok(error instanceof PhoneClientError);
      assert.match(error.message, /different device identity/);
      return true;
    },
  );
  assert.equal(phone.session, null, 'a mismatched proof cannot establish a session');
});

test('mobile pairing: refuses an identity whose fingerprint does not match its key', async () => {
  const server = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server, { fingerprint: '0000-0000-0000-0000' });
  await assert.rejects(
    () => pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    /fingerprint does not match/,
  );
  assert.equal(calls.length, 1, 'pairing never starts with an unverified identity');
});

test('mobile pairing: refuses a computer identity that changed since it was displayed', async () => {
  const server = generateIdentity();
  const other = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server);
  await assert.rejects(
    () => pairMobile({
      identity: client,
      code: '123456',
      label: 'Pixel',
      expectedServerKey: other.publicKey,
      fetchImpl,
    }),
    /changed since pairing/,
  );
  assert.equal(calls.length, 1, 'pairing never starts against an unverified display value');
});

test('mobile pairing: refuses a substituted challenge key before trusting its signature', async () => {
  const server = generateIdentity();
  const other = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server, { challengeKey: other.publicKey });
  await assert.rejects(
    () => pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    /identity changed mid-pairing/,
  );
  assert.equal(calls.length, 3, 'proof is not sent to a substituted identity');
});

test('mobile pairing: refuses an invalid server challenge signature', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server, { challengeSignature: 'invalid' });
  await assert.rejects(
    () => pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    /failed to prove its identity/,
  );
});

test('mobile pairing: proof must name the device that was paired', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server, { proofDeviceIds: ['device-2'] });
  await assert.rejects(
    () => pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    /different device identity/,
  );
});

test('mobile pairing: rejects invalid session lifetimes', async () => {
  for (const expiresInMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const server = generateIdentity();
    const { client, fetchImpl } = await fakeGateway(server, { expiresInMs });
    await assert.rejects(
      () => pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
      /invalid session lifetime/,
    );
  }
});

test('mobile pairing: a non-JSON refusal becomes an actionable pairing error', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server, { nonJson: true });
  await assert.rejects(
    () => pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    /cannot read the computer identity/,
  );
});

// Regression (H3): the "re-handshake" button must not re-run /pair — the code is
// single-use and already consumed, so a second /pair returns "no pairing in
// progress". handshakeMobile re-runs only the mutual handshake, which needs no code.
test('mobile handshake: a code-less re-handshake refreshes the session without /pair', async () => {
  const server = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server, {
    capabilities: ['roster.read', 'group.send'],
  });
  const first = await pairMobile({ identity: client, code: '123456', label: 'Pixel', fetchImpl });
  const before = calls.length;
  assert.ok(before > 0, 'pairing ran first');

  const session = await handshakeMobile({
    identity: client,
    deviceId: first.deviceId,
    serverPublicKey: first.serverPublicKey,
    fetchImpl,
    now: () => 1000,
  });
  assert.equal(session.deviceId, first.deviceId);
  assert.equal(session.token, 'session-token', 'a fresh token is minted');
  assert.deepEqual(session.capabilities, ['roster.read', 'group.send']);
  assert.equal(session.serverPublicKey, first.serverPublicKey, 'the pinned server key survives re-handshake');
  assert.equal(session.serverFingerprint, first.serverFingerprint);

  const paths = calls.slice(before).map((c) => c.path);
  assert.deepEqual(paths, ['/identity', '/handshake/hello', '/handshake/proof'], 'no /pair on re-handshake');
  assert.equal(calls.filter((c) => c.path === '/pair').length, 1, 'the pairing code is used exactly once');
});

test('mobile handshake: a proof for a different device is refused', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server);
  const first = await pairMobile({ identity: client, code: '123456', label: 'Pixel', fetchImpl });
  // A later handshake presenting a different identity (here: a fresh browser
  // identity) while the stored device id says device-1 must be refused rather
  // than mint a session. The server signs with its own key and answers with a
  // substituted device id.
  const other = await createIdentity();
  const server2 = generateIdentity();
  const otherHandshake = new ServerHandshake(server2);
  const otherFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), 'https://phone.test').pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (path === '/identity') {
      return new Response(JSON.stringify({
        identity: { publicKey: server2.publicKey, fingerprint: server2.fingerprint },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/handshake/hello') {
      const clientNonce = String(body['clientNonce'] ?? '');
      const accepted = otherHandshake.acceptHello({
        clientPublicKey: other.publicKey,
        clientNonce,
      });
      const transcript = clientChallengeTranscript(
        clientNonce,
        accepted.challenge.serverNonce,
        other.publicKey,
        server2.publicKey,
      );
      const signature = await signBytes(server2, transcript);
      return new Response(JSON.stringify({
        handle: accepted.handle,
        challenge: { ...accepted.challenge, serverSignature: signature },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/handshake/proof') {
      return new Response(JSON.stringify({
        deviceId: 'device-2', sessionToken: 't', expiresInMs: 60_000, capabilities: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  }) as typeof fetch;
  await assert.rejects(
    () => handshakeMobile({
      identity: other,
      deviceId: first.deviceId,
      // Let the substituted server pass the pin check so the proof-level device
      // mismatch is what this test actually exercises.
      serverPublicKey: server2.publicKey,
      fetchImpl: otherFetch,
    }),
    /different device identity/,
  );
});

test('mobile handshake: refuses a different computer identity before sending proof', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server);
  const first = await pairMobile({ identity: client, code: '123456', label: 'Pixel', fetchImpl });

  const other = generateIdentity();
  let proofRequests = 0;
  const otherFetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input), 'https://phone.test').pathname;
    if (path === '/identity') {
      return new Response(JSON.stringify({
        identity: { publicKey: other.publicKey, fingerprint: other.fingerprint },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/handshake/proof') proofRequests += 1;
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  }) as typeof fetch;

  await assert.rejects(
    () => handshakeMobile({
      identity: client,
      deviceId: first.deviceId,
      serverPublicKey: first.serverPublicKey,
      fetchImpl: otherFetch,
    }),
    /changed since pairing/,
  );
  assert.equal(proofRequests, 0, 'the phone never proves its identity to a substituted computer');
});
