import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpsRequest } from 'node:https';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import {
  SecureGateway, SecureGatewayError, buildPairingOffer, parsePairingOffer, CHANNEL_CAPABILITY,
} from '../src/host/secure-gateway.ts';
import { PhoneClient, PhoneClientError, requestDigest } from '../src/core/remote/phone-client.ts';
import { loadOrCreateTls, fingerprintOfPem } from '../src/host/tls-context.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import {
  ServerHandshake, HandshakeError, buildHello, verifyServerChallenge, buildProof,
} from '../src/core/remote/handshake.ts';
import { RequestVerifier, signRequest } from '../src/core/remote/signed-request.ts';
import { IPC_CHANNELS, type IpcChannel } from '../src/contracts/ipc.ts';

// A self-signed certificate is expected here: the phone pins the fingerprint during
// pairing instead of trusting a public CA. Only the test client disables chain
// verification; the server still presents a real TLS certificate.
process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';

interface Harness {
  host: AppHost;
  gateway: SecureGateway;
  tls: { cert: string; key: string; fingerprint: string };
  url: () => string;
  phone: () => PhoneClient;
  done: () => Promise<void>;
}

async function startSecure(pairCode = 'PAIR1234', staticDir?: string): Promise<Harness> {
  const host = new AppHost({ pairingCodeFactory: () => pairCode });
  const identity = generateIdentity();
  const dir = mkdtempSync(join(tmpdir(), 'looma-tls-'));
  const material = await loadOrCreateTls({ dir, extraNames: ['127.0.0.1'] });
  const gateway = new SecureGateway(host, host.remote, identity, {
    host: '127.0.0.1',
    port: 0,
    tls: { cert: material.cert, key: material.key },
    ...(staticDir ? { staticDir } : {}),
  });

  host.beginPairing();
  const st = await gateway.start();
  const base = `https://127.0.0.1:${st.port}`;

  let closed = false;
  return {
    host,
    gateway,
    tls: material,
    url: () => base,
    phone: () => new PhoneClient({ serverUrl: base }),
    done: async () => {
      if (closed) return;
      closed = true;
      await gateway.stop();
      host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function rendererFixture(): { dir: string; root: string; sibling: string; html: string; asset: string } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-renderer-'));
  const root = join(dir, 'renderer');
  const sibling = join(dir, 'renderer-secret');
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const html = '<!doctype html><html><head><title>Looma</title></head><body>phone shell</body></html>';
  const asset = 'console.log("phone asset");';
  writeFileSync(join(root, 'index.html'), html, 'utf8');
  writeFileSync(join(root, 'assets', 'phone.js'), asset, 'utf8');
  writeFileSync(join(sibling, 'secret.txt'), 'must not be served', 'utf8');
  return { dir, root, sibling, html, asset };
}

interface RawResponse {
  status: number | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  socketClosed: boolean;
}

function rawPost(url: string, body: string, chunked = false, declaredLength?: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpsRequest({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      rejectUnauthorized: false,
      agent: false,
      headers: {
        'content-type': 'application/json',
        ...(chunked
          ? { 'transfer-encoding': 'chunked' }
          : declaredLength !== undefined
            ? { 'content-length': declaredLength }
            : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        // The gateway closes after flushing the 413; sampling after `end` lets
        // that close arrive without assuming which event Node emits first.
        setImmediate(() => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          socketClosed: res.socket?.destroyed === true || req.socket?.destroyed === true,
        }));
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (!chunked && declaredLength !== undefined) req.flushHeaders();
    else if (chunked) req.write(body);
    else req.end(body);
  });
}


// ---------------------------------------------------------------------------
// TLS material
// ---------------------------------------------------------------------------

test('tls: generates a certificate covering the requested names and caches it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tls-'));
  try {
    const first = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'] });
    assert.match(first.cert, /BEGIN CERTIFICATE/);
    assert.match(first.key, /BEGIN PRIVATE KEY/);
    assert.ok(first.altNames.includes('127.0.0.1'));
    assert.ok(first.altNames.includes('192.168.1.50'));
    assert.match(first.fingerprint, /^[0-9A-F]{2}(:[0-9A-F]{2}){15}$/);
    assert.equal(first.fingerprint, fingerprintOfPem(first.cert), 'fingerprint matches the certificate');

    const second = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'] });
    assert.equal(second.fingerprint, first.fingerprint, 'cached material is reused');
    assert.equal(second.cert, first.cert);

    const third = await loadOrCreateTls({ dir, extraNames: ['192.168.1.99'] });
    assert.notEqual(third.cert, first.cert, 'a newly required name forces regeneration');
    assert.ok(third.altNames.includes('192.168.1.99'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tls: cached material records its lifetime, renews before expiry and recovers from a corrupt cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-tls-life-'));
  const day = 24 * 3600 * 1000;
  const base = Date.UTC(2026, 0, 1);
  try {
    const first = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'], clock: () => base });
    assert.equal(first.createdAt, base);
    assert.equal(first.expiresAt, base + 825 * day);
    assert.equal(readFileSync(join(dir, 'gateway.json'), 'utf8').includes(`"expiresAt": ${base + 825 * day}`), true);

    const reused = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'], clock: () => base + 1000 });
    assert.equal(reused.fingerprint, first.fingerprint, 'a fresh certificate is reused');
    assert.equal(reused.createdAt, base, 'the cached creation time is reported, not zero');
    assert.equal(reused.expiresAt, first.expiresAt, 'the cached expiry is reported');

    const nearExpiry = first.expiresAt - day;
    const renewed = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'], clock: () => nearExpiry });
    assert.notEqual(renewed.fingerprint, first.fingerprint, 'a certificate inside the renewal window is replaced');
    assert.equal(renewed.createdAt, nearExpiry);
    assert.equal(renewed.expiresAt, nearExpiry + 825 * day);

    const forced = await loadOrCreateTls({
      dir, extraNames: ['192.168.1.50'], force: true, clock: () => nearExpiry + 1000,
    });
    assert.notEqual(forced.fingerprint, renewed.fingerprint, 'force replaces a still-valid certificate');

    writeFileSync(join(dir, 'gateway.json'), '{not json');
    const recovered = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'], clock: () => nearExpiry + 2000 });
    assert.notEqual(recovered.fingerprint, forced.fingerprint, 'a corrupt metadata file causes regeneration');
    assert.ok(recovered.altNames.includes('192.168.1.50'));

    rmSync(join(dir, 'gateway.crt'));
    const missingCert = await loadOrCreateTls({ dir, extraNames: ['192.168.1.50'], clock: () => nearExpiry + 3000 });
    assert.notEqual(missingCert.fingerprint, recovered.fingerprint, 'a missing certificate is regenerated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Mutual challenge-response (pure)
// ---------------------------------------------------------------------------

test('handshake: a client that proves its key is accepted exactly once', () => {
  const server = generateIdentity();
  const client = generateIdentity();
  const hs = new ServerHandshake(server);

  const hello = buildHello(client.publicKey);
  const { challenge, handle } = hs.acceptHello(hello);
  const verified = verifyServerChallenge(hello.clientNonce, client.publicKey, challenge, server.publicKey);
  const proof = buildProof(client, hello.clientNonce, verified);

  assert.equal(hs.verifyProof(handle, proof).clientPublicKey, client.publicKey);
  assert.throws(() => hs.verifyProof(handle, proof), HandshakeError, 'a handle is single-use');
});

test('handshake: a client signing with the wrong key is rejected', () => {
  const server = generateIdentity();
  const real = generateIdentity();
  const impostor = generateIdentity();
  const hs = new ServerHandshake(server);

  const hello = buildHello(real.publicKey);
  const { challenge, handle } = hs.acceptHello(hello);
  const verified = verifyServerChallenge(hello.clientNonce, real.publicKey, challenge, server.publicKey);
  const forged = buildProof(impostor, hello.clientNonce, verified);

  assert.throws(() => hs.verifyProof(handle, forged), /invalid/i);
});

test('handshake: a substituted server key is refused before its signature is trusted', () => {
  const realServer = generateIdentity();
  const attacker = generateIdentity();
  const client = generateIdentity();
  const hs = new ServerHandshake(attacker);

  const hello = buildHello(client.publicKey);
  const { challenge } = hs.acceptHello(hello);
  assert.throws(
    () => verifyServerChallenge(hello.clientNonce, client.publicKey, challenge, realServer.publicKey),
    /does not match the paired computer/,
  );
});

// ---------------------------------------------------------------------------
// Per-request signatures (pure)
// ---------------------------------------------------------------------------

test('signed requests: an identical request cannot be replayed', () => {
  const device = generateIdentity();
  const clock = () => 1_000_000;
  let n = 0;
  const verifier = new RequestVerifier({ clock, maxSkewMs: 10_000 });
  const digest = 'digest-value';
  const keyOf = () => device.publicKey;

  const signed = signRequest(device, 'dev-1', 'looma:agent.list', digest, clock, () => `nonce-${++n}`);
  verifier.verify(signed, 'looma:agent.list', digest, keyOf);
  assert.throws(() => verifier.verify(signed, 'looma:agent.list', digest, keyOf), /nonce was already used/);
});

test('signed requests: stale, tampered and unknown-device requests are refused', () => {
  const device = generateIdentity();
  let now = 1_000_000;
  const clock = () => now;
  const verifier = new RequestVerifier({ clock, maxSkewMs: 5_000 });
  const digest = 'digest-value';
  const keyOf = () => device.publicKey;
  let n = 0;
  const nonce = () => `n-${++n}`;

  verifier.verify(signRequest(device, 'd', 'ch', digest, clock, nonce), 'ch', digest, keyOf);

  now += 60_000;
  const stale = signRequest(device, 'd', 'ch', digest, clock, nonce);
  now += 60_000;
  assert.throws(() => verifier.verify(stale, 'ch', digest, keyOf), /too old/);

  now = 1_000_000;
  const tampered = signRequest(device, 'd', 'ch', digest, clock, nonce);
  assert.throws(() => verifier.verify(tampered, 'ch', 'other-digest', keyOf), /digest does not match/);
  assert.throws(() => verifier.verify(tampered, 'ch', digest, () => null), /unknown device/);
});

test('pairing offer round-trips and rejects malformed input', () => {
  const raw = buildPairingOffer({
    url: 'https://192.168.1.50:4311',
    fingerprint: 'AA:BB',
    serverKey: 'key',
    code: 'CODE1234',
    expiresAt: 123,
  });
  const parsed = parsePairingOffer(raw);
  assert.equal(parsed.url, 'https://192.168.1.50:4311');
  assert.equal(parsed.code, 'CODE1234');
  assert.throws(() => parsePairingOffer('{"v":2}'), /unsupported/);
  assert.throws(() => parsePairingOffer('{"v":1}'), /incomplete/);
});

// ---------------------------------------------------------------------------
// Gateway over real TLS
// ---------------------------------------------------------------------------

test('gateway: refuses to listen while remote access is off', async () => {
  const host = new AppHost();
  const identity = generateIdentity();
  const dir = mkdtempSync(join(tmpdir(), 'looma-tls-'));
  try {
    const material = await loadOrCreateTls({ dir });
    const gateway = new SecureGateway(host, host.remote, identity, {
      host: '127.0.0.1', port: 0, tls: { cert: material.cert, key: material.key },
    });
    assert.equal(gateway.status().listening, false);
    await assert.rejects(() => gateway.start(), SecureGatewayError);
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway: TLS pairing, mutual handshake and signed invoke', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();

    // Device identity (Ed25519) and transport identity (TLS cert) are separate.
    const identity = await phone.fetchIdentity();
    assert.match(identity.fingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    assert.equal(identity.publicKey, h.gateway.publicIdentity().publicKey);
    assert.match(h.tls.fingerprint, /^[0-9A-F]{2}(:[0-9A-F]{2}){15}$/);
    assert.notEqual(identity.fingerprint, h.tls.fingerprint);

    const paired = await phone.pair('PAIR1234', 'Pixel');
    const session = await phone.openSession();
    assert.equal(session.deviceId, paired.deviceId);
    assert.deepEqual(session.capabilities, ['roster.read', 'group.read', 'artifact.read']);

    // Baseline grant: read allowed.
    const agents = await phone.invoke(IPC_CHANNELS.agentList, undefined);
    assert.ok(Array.isArray(agents.result));

    // A channel outside the remote surface is refused, audited, and not executed.
    await assert.rejects(
      () => phone.invoke(IPC_CHANNELS.agentCreate, { displayName: 'X', persona: 'y' }),
      (e: unknown) => {
        assert.ok(e instanceof PhoneClientError);
        assert.equal(e.status, 400);
        assert.match(e.message, /not remotely exposed/);
        return true;
      },
    );
    assert.equal(h.host.roster.list().length, 0, 'the refused call did not create an agent');

    // An exposed write channel is denied by the permission gate (read-only baseline).
    // The stable code lets the phone refresh its stale capability snapshot without
    // parsing this human-readable reason or treating the device as unpaired.
    const deniedPayload = { groupId: 'g', eventId: 'e', body: 'x' };
    const deniedRequest = signRequest(
      phone.identity,
      session.deviceId,
      IPC_CHANNELS.groupRunRound,
      requestDigest(IPC_CHANNELS.groupRunRound, deniedPayload),
    );
    const denied = await fetch(`${h.url()}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': session.sessionToken },
      body: JSON.stringify({ channel: IPC_CHANNELS.groupRunRound, payload: deniedPayload, request: deniedRequest }),
    });
    assert.equal(denied.status, 403);
    const denial = await denied.json() as { error: string; code: string; auditId: string };
    assert.equal(denial.code, 'capability-not-granted');
    assert.match(denial.error, /capability not granted/);
    assert.ok(h.host.remote.auditRecords().some((r) => (
      r.id === denial.auditId && r.target === IPC_CHANNELS.groupRunRound && r.outcome === 'denied'
    )), 'the refusal carries the id of its audit record');

    assert.ok(h.host.remote.auditRecords().some((r) => r.outcome === 'denied'), 'denials were audited');
  } finally {
    await h.done();
  }
});

test('gateway: proof returns baseline and granted capabilities', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    const paired = await phone.pair('PAIR1234', 'Pixel');
    const baselineSession = await phone.openSession();
    assert.deepEqual(baselineSession.capabilities, ['roster.read', 'group.read', 'artifact.read']);

    assert.equal(h.host.remote.grant(paired.deviceId, 'group.send', 60_000).allowed, true);
    const grantedSession = await phone.openSession();
    assert.deepEqual(grantedSession.capabilities, [
      'roster.read', 'group.read', 'artifact.read', 'group.send',
    ]);
    assert.deepEqual(phone.session, grantedSession, 'a new proof replaces the trusted snapshot');

    assert.equal(h.host.remote.permissions.revoke(paired.deviceId, 'group.send'), 1);
    const revokedSession = await phone.openSession();
    assert.deepEqual(revokedSession.capabilities, ['roster.read', 'group.read', 'artifact.read']);
    assert.deepEqual(phone.session, revokedSession, 'revocation removes the write capability from the next proof');

    // Session expiry is reflected without requiring another handshake.
    const proofCapabilities = async (): Promise<string[]> => {
      const hello = buildHello(phone.identity.publicKey);
      const { challenge, handle } = h.gateway.handshake.acceptHello(hello);
      const verified = verifyServerChallenge(
        hello.clientNonce, phone.identity.publicKey, challenge, h.gateway.identity.publicKey,
      );
      const proof = buildProof(phone.identity, hello.clientNonce, verified);
      const res = await rawPost(`${h.url()}/handshake/proof`, JSON.stringify({
        handle, clientSignature: proof.clientSignature,
      }));
      assert.equal(res.status, 200);
      return (JSON.parse(res.body) as { capabilities: string[] }).capabilities;
    };

    assert.deepEqual(await proofCapabilities(), ['roster.read', 'group.read', 'artifact.read']);

    assert.equal(h.host.remote.grant(paired.deviceId, 'group.send', 60_000).allowed, true);
    assert.deepEqual(await proofCapabilities(), [
      'roster.read', 'group.read', 'artifact.read', 'group.send',
    ]);

    assert.equal(h.host.remote.permissions.revoke(paired.deviceId, 'group.send'), 1);
    assert.deepEqual(await proofCapabilities(), ['roster.read', 'group.read', 'artifact.read']);
  } finally {
    await h.done();
  }
});

test('gateway: an unpaired phone cannot complete a handshake', async () => {
  const h = await startSecure();
  try {
    const stranger = h.phone();
    await assert.rejects(() => stranger.openSession(), (e: unknown) => {
      assert.ok(e instanceof PhoneClientError);
      assert.equal(e.status, 403);
      assert.match(e.message, /not paired/);
      return true;
    });
  } finally {
    await h.done();
  }
});

test('gateway: revoking a device invalidates its live session immediately', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    await phone.fetchIdentity();
    const paired = await phone.pair('PAIR1234', 'Pixel');
    await phone.openSession();
    await phone.invoke(IPC_CHANNELS.agentList, undefined);

    assert.equal(h.host.remote.revokeDevice(paired.deviceId), true);

    await assert.rejects(
      () => phone.invoke(IPC_CHANNELS.agentList, undefined),
      (e: unknown) => {
        assert.ok(e instanceof PhoneClientError);
        assert.equal(e.status, 401);
        assert.match(e.message, /revoked/);
        return true;
      },
    );
  } finally {
    await h.done();
  }
});

test('gateway: an unsigned request is refused even with a valid session', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    await phone.fetchIdentity();
    await phone.pair('PAIR1234', 'Pixel');
    const session = await phone.openSession();

    const res = await fetch(`${h.url()}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': session.sessionToken },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: undefined }),
    });
    assert.equal(res.status, 401);
    assert.match(((await res.json()) as { error: string }).error, /not signed/);
  } finally {
    await h.done();
  }
});

test('gateway: a request signed by a different device is refused', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    await phone.fetchIdentity();
    await phone.pair('PAIR1234', 'Pixel');
    const session = await phone.openSession();

    // Same session token, but the signature comes from an unrelated key.
    const stranger = new PhoneClient({ serverUrl: h.url() });
    const { signRequest } = await import('../src/core/remote/signed-request.ts');
    const { requestDigest } = await import('../src/core/remote/phone-client.ts');
    const forged = signRequest(
      stranger.identity,
      session.deviceId,
      IPC_CHANNELS.agentList,
      requestDigest(IPC_CHANNELS.agentList, undefined),
    );
    const res = await fetch(`${h.url()}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': session.sessionToken },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentList, request: forged }),
    });
    assert.equal(res.status, 401);
    assert.match(((await res.json()) as { error: string }).error, /signature/);
  } finally {
    await h.done();
  }
});

test('gateway: another paired device cannot borrow a session token', async () => {
  const h = await startSecure();
  try {
    const first = h.phone();
    await first.fetchIdentity();
    await first.pair('PAIR1234', 'First');
    const firstSession = await first.openSession();

    const second = h.phone();
    await second.fetchIdentity();
    const secondPairing = await h.host.remote.startPairing();
    assert.ok(secondPairing);
    const pairedSecond = await second.pair(secondPairing.code, 'Second');
    await second.openSession();

    // This is a valid signature from a different, fully paired device. It must not
    // inherit the first device's baseline grants through the first device's token.
    const { signRequest } = await import('../src/core/remote/signed-request.ts');
    const { requestDigest } = await import('../src/core/remote/phone-client.ts');
    const signed = signRequest(
      second.identity,
      pairedSecond.deviceId,
      IPC_CHANNELS.agentList,
      requestDigest(IPC_CHANNELS.agentList, undefined),
    );
    const res = await fetch(`${h.url()}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': firstSession.sessionToken },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentList, request: signed }),
    });
    assert.equal(res.status, 401);
    assert.match(((await res.json()) as { error: string }).error, /signer does not match session/i);
    const audit = h.host.remote.auditRecords().find((r) => r.detail === 'request signer does not match session device');
    assert.equal(audit?.outcome, 'denied');
    assert.equal(audit?.deviceId, firstSession.deviceId);
  } finally {
    await h.done();
  }
});

test('gateway: persistent memory is not part of the remote surface', async () => {
  assert.equal(CHANNEL_CAPABILITY[IPC_CHANNELS.memoryWrite], undefined);
  const h = await startSecure();
  try {
    const phone = h.phone();
    await phone.fetchIdentity();
    await phone.pair('PAIR1234', 'Pixel');
    await phone.openSession();
    assert.equal(h.host.remote.grant(phone.pairedDeviceId!, 'group.send', 60_000).allowed, true);
    await h.host.handle(IPC_CHANNELS.memoryWrite, { text: 'private fact', scope: 'long-term' });
    // Reading memory is local-only too: a phone with baseline grants plus group.send
    // cannot exfiltrate the computer's long-term memory.
    for (const channel of [IPC_CHANNELS.memoryList, IPC_CHANNELS.memoryWrite]) {
      assert.equal(CHANNEL_CAPABILITY[channel], undefined, `${channel} is off the remote table`);
      await assert.rejects(
        () => phone.invoke(channel, channel === IPC_CHANNELS.memoryWrite
          ? { text: 'must not persist', scope: 'long-term' }
          : undefined),
        (e: unknown) => {
          assert.ok(e instanceof PhoneClientError);
          assert.equal(e.status, 400);
          assert.match(e.message, /not remotely exposed/);
          return true;
        },
      );
    }
    assert.deepEqual(h.host.memory.list().map((r) => r.text), ['private fact']);
    for (const target of [IPC_CHANNELS.memoryList, IPC_CHANNELS.memoryWrite]) {
      assert.ok(h.host.remote.auditRecords().some((r) => r.target === target && r.outcome === 'denied'));
    }
  } finally {
    await h.done();
  }
});

test('gateway: proof is rate limited and a failed handshake is audited', async () => {
  const h = await startSecure();
  try {
    const stranger = h.phone();
    // Every proof consumes the same per-peer budget, even when the handle is bad.
    for (let i = 0; i < 30; i += 1) {
      const proof = await rawPost(`${h.url()}/handshake/proof`, JSON.stringify({
        handle: `missing-${i}`, clientSignature: 'not-a-signature',
      }));
      assert.equal(proof.status, 400, `proof ${i + 1} reaches validation`);
    }
    const limited = await rawPost(`${h.url()}/handshake/proof`, JSON.stringify({
      handle: 'missing-after-budget', clientSignature: 'not-a-signature',
    }));
    assert.equal(limited.status, 429);
    assert.match(limited.body, /too many attempts/);
    assert.ok(h.host.remote.auditRecords().some((r) => (
      r.capability === 'session.handshake' && r.target === 'proof' && r.outcome === 'denied'
    )), 'failed proof attempts are audited');

    // The shared limiter was not reset by any of the failed requests.
    assert.ok(h.gateway.handshakeLimiter.lockedUntil.size > 0);
  } finally {
    await h.done();
  }
});

test('gateway: valid hello responses do not reset their peer budget', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    for (let i = 0; i < 30; i += 1) {
      const hello = await rawPost(`${h.url()}/handshake/hello`, JSON.stringify(buildHello(phone.identity.publicKey)));
      assert.equal(hello.status, 200, `hello ${i + 1} is accepted`);
    }
    const limited = await rawPost(`${h.url()}/handshake/hello`, JSON.stringify(buildHello(phone.identity.publicKey)));
    assert.equal(limited.status, 429);
    assert.match(limited.body, /too many attempts/);
    const audits = h.host.remote.auditRecords().filter((r) => (
      r.capability === 'session.handshake' && r.target === 'hello'
    ));
    assert.equal(audits.filter((r) => r.outcome === 'allowed').length, 30, 'each issued challenge is audited');
    assert.equal(audits.filter((r) => r.outcome === 'denied').length, 1, 'the throttled hello is audited');
  } finally {
    await h.done();
  }
});

test('gateway: authorized dispatch failures correct the audit outcome', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    await phone.fetchIdentity();
    await phone.pair('PAIR1234', 'Pixel');
    await phone.openSession();
    assert.equal(h.host.remote.grant(phone.pairedDeviceId!, 'group.send', 60_000).allowed, true);

    const before = h.host.remote.auditRecords().length;
    const original = h.host.dispatch.bind(h.host);
    h.host.dispatch = async <K extends IpcChannel>(channel: K, payload: unknown) => {
      if (channel === IPC_CHANNELS.groupRunRound) throw new Error('private filesystem detail');
      return original(channel, payload as never);
    };
    await assert.rejects(
      () => phone.invoke(IPC_CHANNELS.groupRunRound, { groupId: 'missing', eventId: 'e', body: 'x' }),
      (e: unknown) => {
        assert.ok(e instanceof PhoneClientError);
        assert.equal(e.status, 500);
        assert.equal(e.message, 'request failed');
        return true;
      },
    );
    const records = h.host.remote.auditRecords().slice(before);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.outcome, 'denied', 'authorization is not reported as a completed action');
    assert.equal(records[0]?.detail, 'request failed');
    assert.doesNotMatch(JSON.stringify(records), /private filesystem detail/);
  } finally {
    await h.done();
  }
});

test('gateway: limiter housekeeping runs from the request path', async () => {
  let now = 1_000_000;
  const h = await startSecure();
  try {
    // Replace the live clock and seed stale bookkeeping, then issue a normal request.
    h.gateway.clock = () => now;
    h.host.clock = () => now;
    h.gateway.handshakeLimiter.clock = () => now;
    h.gateway.handshakeLimiter.recordFailure('10.0.0.99');
    h.gateway.pairLimiter.clock = () => now;
    h.gateway.pairLimiter.recordFailure('10.0.0.98');
    assert.equal(h.gateway.handshakeLimiter.attempts.size, 1);
    assert.equal(h.gateway.pairLimiter.attempts.size, 1);
    now += 10 * 60_000;
    const res = await fetch(`${h.url()}/identity`);
    assert.equal(res.status, 200);
    assert.equal(h.gateway.handshakeLimiter.attempts.size, 0);
    assert.equal(h.gateway.pairLimiter.attempts.size, 0);
  } finally {
    await h.done();
  }
});

test('gateway: wrong pairing code is refused over TLS', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    await assert.rejects(() => phone.pair('WRONG', 'Pixel'), (e: unknown) => {
      assert.ok(e instanceof PhoneClientError);
      assert.equal(e.status, 403);
      return true;
    });
  } finally {
    await h.done();
  }
});

test('gateway: serves the phone shell, assets and SPA routes from staticDir', async () => {
  const fixture = rendererFixture();
  const h = await startSecure('PAIR1234', fixture.root);
  try {
    for (const path of ['/m', '/m/groups/example']) {
      const res = await fetch(`${h.url()}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(await res.text(), fixture.html, path);
    }
    const root = await fetch(`${h.url()}/`);
    assert.equal(root.status, 200);
    assert.equal(await root.text(), fixture.html);

    const head = await fetch(`${h.url()}/m`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(fixture.html));
    assert.equal(await head.text(), '');

    const asset = await fetch(`${h.url()}/assets/phone.js`);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), fixture.asset);

    // The gateway is not a general desktop SPA host: unknown routes stay unknown.
    const fallback = await fetch(`${h.url()}/desktop/deep/link`);
    assert.equal(fallback.status, 404);
    assert.match(await fallback.text(), /not found/);

    // API-shaped paths never fall through to the shell, including a GET /pair and
    // a path that merely shares the first segment.
    const apiGet = await fetch(`${h.url()}/pair`);
    assert.equal(apiGet.status, 404);
    assert.match(await apiGet.text(), /not found/);
    const apiChild = await fetch(`${h.url()}/identity/extra`);
    assert.equal(apiChild.status, 404);

    // Encoded traversal and a sibling sharing the root's prefix both stay out.
    for (const path of [
      '/%2e%2e%2frenderer-secret%2fsecret.txt',
      '/assets/%2e%2e%2f%2e%2e%2frenderer-secret%2fsecret.txt',
    ]) {
      const forbidden = await fetch(`${h.url()}${path}`, { redirect: 'manual' });
      assert.equal(forbidden.status, 403, path);
      assert.doesNotMatch(await forbidden.text(), /must not be served/, path);
    }
  } finally {
    await h.done();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('gateway: rejects oversized bodies with 413 and closes the connection', async () => {
  const h = await startSecure();
  try {
    // A declared oversized body is refused before any body bytes are read.
    const declared = await rawPost(`${h.url()}/pair`, '', false, 300 * 1024);
    assert.equal(declared.status, 413);
    assert.match(declared.body, /request body too large/);
    assert.equal((JSON.parse(declared.body) as { code?: string }).code, 'payload-too-large');
    assert.equal(declared.socketClosed, true, 'the refused connection is destroyed');

    // A chunked body without Content-Length must also be bounded and closed.
    const streamed = await rawPost(
      `${h.url()}/pair`, 'x'.repeat(300 * 1024), true,
    );
    assert.equal(streamed.status, 413);
    assert.match(streamed.body, /request body too large/);
    assert.equal(streamed.socketClosed, true, 'the chunked request is abandoned and its socket closes');

    // Ordinary request bodies still reach the pairing handler.
    const normal = await rawPost(`${h.url()}/pair`, JSON.stringify({ code: 'WRONG', publicKey: 'x' }));
    assert.equal(normal.status, 403);
    assert.equal((JSON.parse(normal.body) as { code?: string }).code, 'pairing-rejected');

    // Malformed JSON is a client error, not an internal host failure.
    const malformed = await rawPost(`${h.url()}/pair`, '{');
    assert.equal(malformed.status, 400);
    assert.equal((JSON.parse(malformed.body) as { code?: string }).code, 'bad-request');

    // An invoke without a session answers the catalog's unauthorized envelope.
    const noSession = await rawPost(`${h.url()}/invoke`, '{}');
    assert.equal(noSession.status, 401);
    assert.equal((JSON.parse(noSession.body) as { code?: string }).code, 'unauthorized');
  } finally {
    await h.done();
  }
});

test('gateway: budget updates and device revocation are local-only, not remotely grantable', async () => {
  // These channels used to map to approval.resolve on the gateway — a capability
  // remote.grant refuses to hand out, making the table entry unreachable in real
  // use while implying a remote budget API existed. They are now absent from the
  // table and answered 400 ("channel not remotely exposed") for every caller.
  assert.equal(CHANNEL_CAPABILITY[IPC_CHANNELS.groupUpdateBudget], undefined);
  assert.equal(CHANNEL_CAPABILITY[IPC_CHANNELS.remoteRevoke], undefined);
  const h = await startSecure();
  try {
    const phone = h.phone();
    const paired = await phone.pair('PAIR1234', 'Pixel');
    await phone.openSession();
    assert.equal(h.host.remote.grant(paired.deviceId, 'group.send', 60_000).allowed, true);

    const a = h.host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' });
    const b = h.host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' });
    const [agentA, agentB] = await Promise.all([a, b]) as [{ id: string }, { id: string }];
    const group = h.host.engine.createGroup({ title: 'Remote budget', agentIds: [agentA.id, agentB.id] });

    const calls: [string, unknown][] = [
      [IPC_CHANNELS.groupUpdateBudget, { groupId: group.id, maxTokens: 1000 }],
      [IPC_CHANNELS.remoteRevoke, { deviceId: paired.deviceId }],
    ];
    for (const [channel, payload] of calls) {
      await assert.rejects(
        () => phone.invoke(channel, payload),
        (e: unknown) => {
          assert.ok(e instanceof PhoneClientError);
          assert.equal(e.status, 400);
          assert.match(e.message, /not remotely exposed/);
          return true;
        },
      );
      assert.ok(h.host.remote.auditRecords().some((r) => r.target === channel && r.outcome === 'denied'));
    }
    assert.equal(h.host.engine.require(group.id).budget.maxTokens, null, 'a denied call never changes the budget');
    assert.equal(h.host.remote.trustedDevices().length, 1, 'the paired device was not revoked');
  } finally {
    await h.done();
  }
});

test('gateway: emergency disable drops sessions and stops listening', async () => {
  const h = await startSecure();
  try {
    const phone = h.phone();
    await phone.fetchIdentity();
    await phone.pair('PAIR1234', 'Pixel');
    await phone.openSession();

    await h.gateway.disable();
    assert.equal(h.gateway.status().listening, false);
    assert.equal(h.gateway.sessions.size, 0);
    assert.equal(h.host.remote.status().enabled, false);
    assert.equal(h.host.remote.trustedDevices().length, 0, 'devices are revoked on disable');
  } finally {
    await h.done();
  }
});
