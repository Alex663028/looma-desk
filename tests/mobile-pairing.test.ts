import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { generateIdentity, signBytes, type PrivateIdentity } from '../src/core/remote/device-identity.ts';
import { ServerHandshake } from '../src/core/remote/handshake.ts';
import { createIdentity, clientChallengeTranscript } from '../src/renderer/mobile/phone-crypto.ts';
import {
  fetchServerIdentity, pairMobile, handshakeMobile, isMobileIdentityError,
  MobileProtocolError, type MobileProtocolErrorCode,
} from '../src/renderer/mobile/mobile-pairing.ts';
import { PhoneClient, PhoneClientError, requestDigest } from '../src/core/remote/phone-client.ts';
import { isCapabilityRefusal, isSessionFailure, MobileRequestError } from '../src/renderer/mobile/mobile-session.ts';
import { getLocale, setLocale } from '../src/renderer/view-model/i18n.ts';

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

interface FakeOptions {
  fingerprint?: string;
  identityKey?: string;
  challengeKey?: string;
  challengeSignature?: string;
  /** Device id returned by the Nth /handshake/proof call, in order. */
  proofDeviceIds?: string[];
  expiresInMs?: number;
  capabilities?: unknown;
  nonJson?: boolean;
  identityPayload?: unknown;
  pairPayload?: unknown;
  helloPayload?: unknown;
  proofPayload?: unknown;
  pairStatus?: number;
  helloStatus?: number;
  proofStatus?: number;
  pairDetail?: string;
  helloDetail?: string;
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
      // Explicit null must remain null; only undefined selects the normal payload.
      if (payload === null) return new Response('null', { status });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };
    if (path === '/identity') {
      const identityKey = options.identityKey ?? server.publicKey;
      // Keep the test internally consistent so canonical-key validation, rather
      // than a deliberately broken fingerprint, is the only reason to reject it.
      const { fingerprintOf: nodeFingerprint } = await import('../src/core/remote/device-identity.ts');
      const canonicalKey = Buffer.from(identityKey, 'base64url').toString('base64url');
      let computedFingerprint = '0000-0000-0000-0000';
      try {
        computedFingerprint = nodeFingerprint(canonicalKey);
      } catch {
        // The malformed-key case must reach the browser's validator, not throw
        // while the fake server is constructing its response.
      }
      const identityFingerprint = options.fingerprint ?? computedFingerprint;
      return send(200, options.identityPayload === undefined ? {
        identity: { publicKey: identityKey, fingerprint: identityFingerprint },
      } : options.identityPayload);
    }
    if (path === '/pair') {
      assert.ok([client.publicKey, protocolClient.publicKey].includes(String(body['publicKey'])));
      if (options.pairStatus && options.pairStatus !== 200) {
        return send(options.pairStatus, { error: options.pairDetail ?? 'pairing refused' });
      }
      return send(200, options.pairPayload === undefined ? { deviceId: 'device-1' } : options.pairPayload);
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
      if (options.helloStatus && options.helloStatus !== 200) {
        return send(options.helloStatus, { error: options.helloDetail ?? 'handshake refused' });
      }
      return send(200, options.helloPayload === undefined ? {
        handle: accepted.handle,
        challenge: { ...accepted.challenge, serverPublicKey: challengeKey, serverSignature: signature },
      } : options.helloPayload);
    }
    if (path === '/handshake/proof') {
      if (options.proofStatus && options.proofStatus !== 200) {
        return send(options.proofStatus, { error: 'proof refused' });
      }
      const verified = handshake.verifyProof(String(body['handle']), {
        clientSignature: String(body['clientSignature']),
      });
      assert.ok([client.publicKey, protocolClient.publicKey].includes(verified.clientPublicKey));
      // The first proof belongs to pairing; a substituted identity is only
      // interesting on a later (re-)handshake, which is what pairMobile already
      // covers on its own. The queue is consumed in call order.
      const deviceId = proofDeviceIds.length > 0 ? proofDeviceIds.shift()! : 'device-1';
      return send(200, options.proofPayload === undefined ? {
        deviceId,
        sessionToken: 'session-token',
        expiresInMs: options.expiresInMs ?? 60_000,
        capabilities: options.capabilities,
      } : options.proofPayload);
    }
    return send(404, { error: `unexpected ${path}` });
  }) as typeof fetch;
  return { client, protocolClient, calls, fetchImpl };
}

const previousLocale = getLocale();
beforeEach(() => setLocale('en'));
afterEach(() => setLocale(previousLocale));

async function protocolFailure(
  promise: Promise<unknown>,
  code: MobileProtocolErrorCode,
  phase: 'pairing' | 'handshake',
): Promise<MobileProtocolError> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (error) {
    assert.ok(error instanceof MobileProtocolError, 'failures must keep a stable code');
    assert.equal(error.code, code);
    assert.equal(error.phase, phase);
    return error;
  }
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

test('mobile pairing: refuses a noncanonical server key before pairing starts', async () => {
  const server = generateIdentity();
  // Standard-base64 padding decodes to the same SPKI bytes, but it is not the
  // canonical base64url wire representation required by the desktop.
  const { client, calls, fetchImpl } = await fakeGateway(server, { identityKey: `${server.publicKey}=` });
  const error = await protocolFailure(
    pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    'identity-key',
    'pairing',
  );
  assert.match(error.message, /invalid identity public key/);
  assert.equal(isMobileIdentityError(error), true);
  assert.equal(calls.length, 1, 'the pairing code is never sent with a malformed identity');
});

test('mobile pairing: refuses an identity whose fingerprint does not match its key', async () => {
  const server = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server, { fingerprint: '0000-0000-0000-0000' });
  const error = await protocolFailure(
    pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    'identity-fingerprint',
    'pairing',
  );
  assert.match(error.message, /fingerprint does not match/);
  assert.equal(isMobileIdentityError(error), true);
  assert.equal(calls.length, 1, 'pairing never starts with an unverified identity');
});

test('mobile pairing: refuses a computer identity that changed since it was displayed', async () => {
  const server = generateIdentity();
  const other = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server);
  const error = await protocolFailure(
    pairMobile({
      identity: client,
      code: '123456',
      label: 'Pixel',
      expectedServerKey: other.publicKey,
      fetchImpl,
    }),
    'identity-changed',
    'pairing',
  );
  assert.match(error.message, /changed since pairing/);
  assert.equal(isMobileIdentityError(error), true);
  assert.equal(calls.length, 1, 'pairing never starts against an unverified display value');

  setLocale('zh');
  const chinese = await protocolFailure(
    pairMobile({
      identity: client,
      code: '123456',
      label: 'Pixel',
      expectedServerKey: other.publicKey,
      fetchImpl,
    }),
    'identity-changed',
    'pairing',
  );
  assert.equal(chinese.message, '配对后电脑身份发生变化');
  setLocale('en');
});

test('mobile pairing: refuses a substituted challenge key before trusting its signature', async () => {
  const server = generateIdentity();
  const other = generateIdentity();
  const { client, calls, fetchImpl } = await fakeGateway(server, { challengeKey: other.publicKey });
  const error = await protocolFailure(
    pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    'identity-changed-mid',
    'pairing',
  );
  assert.match(error.message, /identity changed mid-pairing/);
  assert.equal(isMobileIdentityError(error), true);
  assert.equal(calls.length, 3, 'proof is not sent to a substituted identity');
});

test('mobile pairing: refuses an invalid server challenge signature', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server, { challengeSignature: 'invalid' });
  const error = await protocolFailure(
    pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    'identity-proof',
    'pairing',
  );
  assert.match(error.message, /failed to prove its identity/);
  assert.equal(isMobileIdentityError(error), true);
});

test('mobile pairing: proof must name the device that was paired', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server, { proofDeviceIds: ['device-2'] });
  const error = await protocolFailure(
    pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    'device-mismatch',
    'pairing',
  );
  assert.match(error.message, /different device identity/);
  // A wrong proof belongs to the protocol flow, not to an unpinned computer.
  assert.equal(isMobileIdentityError(error), false);
});

test('mobile pairing: reads the display identity directly and classifies malformed keys', async () => {
  const server = generateIdentity();
  const { fetchImpl } = await fakeGateway(server);
  const identity = await fetchServerIdentity({ fetchImpl });
  assert.deepEqual(identity, { publicKey: server.publicKey, fingerprint: server.fingerprint });

  const malformed = await fakeGateway(server, { identityKey: 'not-a-key' });
  const malformedError = await protocolFailure(
    fetchServerIdentity({ fetchImpl: malformed.fetchImpl }), 'identity-key', 'pairing',
  );
  assert.equal(isMobileIdentityError(malformedError), true);

  const wrongFingerprint = await fakeGateway(server, { fingerprint: '0000-0000-0000-0000' });
  await protocolFailure(
    fetchServerIdentity({ fetchImpl: wrongFingerprint.fetchImpl }), 'identity-fingerprint', 'pairing',
  );
});

test('mobile pairing: transient pairing and handshake refusals preserve the pin', async () => {
  const server = generateIdentity();
  for (const scenario of [
    { options: { pairStatus: 503, pairDetail: 'temporarily unavailable' }, code: 'pairing-refused', path: '/pair' },
    { options: { helloStatus: 503, helloDetail: 'temporarily unavailable' }, code: 'handshake-refused', path: '/handshake/hello' },
    { options: { proofStatus: 503 }, code: 'phone-rejected', path: '/handshake/proof' },
  ] as const) {
    const { client, calls, fetchImpl } = await fakeGateway(server, scenario.options);
    const error = await protocolFailure(
      pairMobile({ identity: client, code: '123456', label: 'Pixel', fetchImpl }),
      scenario.code,
      'pairing',
    );
    assert.equal(isMobileIdentityError(error), false);
    assert.equal(calls.at(-1)?.path, scenario.path);
    if (scenario.path === '/pair') assert.match(error.message, /temporarily unavailable/);
  }
});

test('mobile pairing: re-handshake refusal is classified in the handshake phase', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server);
  const first = await pairMobile({ identity: client, code: '123456', label: 'Pixel', fetchImpl });

  const refusal = await fakeGateway(server, { helloStatus: 503 });
  const error = await protocolFailure(handshakeMobile({
    identity: client,
    deviceId: first.deviceId,
    serverPublicKey: first.serverPublicKey,
    fetchImpl: refusal.fetchImpl,
  }), 'handshake-refused', 'handshake');
  assert.equal(isMobileIdentityError(error), false);

  const changed = await fakeGateway(generateIdentity());
  const identityError = await protocolFailure(handshakeMobile({
    identity: client,
    deviceId: first.deviceId,
    serverPublicKey: first.serverPublicKey,
    fetchImpl: changed.fetchImpl,
  }), 'identity-changed', 'handshake');
  assert.equal(isMobileIdentityError(identityError), true);
});

test('mobile pairing: every protocol response must be a JSON object', async () => {
  for (const payload of [null, [], ['device-1'], 'text', 42, true]) {
    const server = generateIdentity();
    const identityRefusal = await fakeGateway(server, { identityPayload: payload });
    await protocolFailure(
      pairMobile({ identity: identityRefusal.client, code: '1', label: 'p', fetchImpl: identityRefusal.fetchImpl }),
      'identity-read',
      'pairing',
    );

    const pairRefusal = await fakeGateway(server, { pairPayload: payload });
    await protocolFailure(
      pairMobile({ identity: pairRefusal.client, code: '1', label: 'p', fetchImpl: pairRefusal.fetchImpl }),
      'pairing-refused',
      'pairing',
    );

    const helloRefusal = await fakeGateway(server, { helloPayload: payload });
    await protocolFailure(
      pairMobile({ identity: helloRefusal.client, code: '1', label: 'p', fetchImpl: helloRefusal.fetchImpl }),
      'handshake-refused',
      'pairing',
    );

    const proofRefusal = await fakeGateway(server, { proofPayload: payload });
    await protocolFailure(
      pairMobile({ identity: proofRefusal.client, code: '1', label: 'p', fetchImpl: proofRefusal.fetchImpl }),
      'phone-rejected',
      'pairing',
    );
  }
});

test('mobile pairing: PhoneClient rejects non-object JSON at every protocol step', async () => {
  for (const payload of [null, [], ['device-1'], 'text', 42, true]) {
    for (const options of [
      { identityPayload: payload },
      { pairPayload: payload },
      { helloPayload: payload },
      { proofPayload: payload },
    ]) {
      const server = generateIdentity();
      const { protocolClient, fetchImpl } = await fakeGateway(server, options);
      const phone = new PhoneClient({ serverUrl: 'https://phone.test', identity: protocolClient, fetchImpl });
      await assert.rejects(async () => {
        await phone.pair('123456', 'Pixel');
        await phone.openSession();
      }, (error: unknown) => {
        assert.ok(error instanceof PhoneClientError);
        return true;
      });
      assert.equal(phone.session, null);
    }
  }
});

test('mobile pairing: PhoneClient rejects non-object invoke responses without retrying', async () => {
  const server = generateIdentity();
  const { protocolClient, fetchImpl } = await fakeGateway(server);
  const phone = new PhoneClient({ serverUrl: 'https://phone.test', identity: protocolClient, fetchImpl });
  await phone.pair('123456', 'Pixel');
  await phone.openSession();
  let invokeCalls = 0;
  const malformedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname === '/invoke') {
      invokeCalls += 1;
      return new Response('null', { status: 200 });
    }
    return fetchImpl(input, init);
  }) as typeof fetch;
  phone.fetchImpl = malformedFetch;

  await assert.rejects(
    () => phone.invoke('looma:agent.list', undefined),
    (error: unknown) => error instanceof PhoneClientError && error.message === 'request refused',
  );
  assert.equal(invokeCalls, 1, 'an unreadable response is never retried blindly');
  assert.ok(phone.session, 'a malformed response is not proof that the session was revoked');
});

test('mobile pairing: capability refusal has a stable recovery classification', () => {
  const refusal = new MobileRequestError(403, '权限不足', 'capability-not-granted');
  assert.equal(isCapabilityRefusal(refusal), true);
  assert.equal(isSessionFailure(refusal), true, '403 remains a session-level HTTP failure');
  assert.equal(isCapabilityRefusal(new MobileRequestError(403, 'other refusal')), false);
  assert.equal(isCapabilityRefusal(new MobileRequestError(401, 'expired', 'capability-not-granted')), false);
  assert.equal(isCapabilityRefusal(new Error('capability not granted')), false);
});

test('mobile pairing: rejects invalid session lifetimes', async () => {
  for (const proofPayload of [
    { deviceId: 'device-1', sessionToken: 'session-token', capabilities: [] },
    ...[
      -1, 0, 1.5, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY,
    ].map((expiresInMs) => ({ deviceId: 'device-1', sessionToken: 'session-token', expiresInMs, capabilities: [] })),
  ]) {
    const server = generateIdentity();
    const { client, fetchImpl } = await fakeGateway(server, { proofPayload });
    const error = await protocolFailure(
      pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
      'session-lifetime',
      'pairing',
    );
    assert.match(error.message, /invalid session lifetime/);
    assert.equal(isMobileIdentityError(error), false);
  }

  for (const now of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    const server = generateIdentity();
    const { client, fetchImpl } = await fakeGateway(server);
    await protocolFailure(
      pairMobile({ identity: client, code: '1', label: 'p', fetchImpl, now: () => now }),
      'session-lifetime',
      'pairing',
    );
  }
});

test('mobile pairing: a non-JSON refusal becomes an actionable pairing error', async () => {
  const server = generateIdentity();
  const { client, fetchImpl } = await fakeGateway(server, { nonJson: true });
  const error = await protocolFailure(
    pairMobile({ identity: client, code: '1', label: 'p', fetchImpl }),
    'identity-read',
    'pairing',
  );
  assert.match(error.message, /cannot read the computer identity/);
  // A transport/parse failure is not evidence that the pinned computer changed.
  assert.equal(isMobileIdentityError(error), false);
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
