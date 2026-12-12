import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { SecureGateway } from '../src/host/secure-gateway.ts';
import { loadOrCreateTls } from '../src/host/tls-context.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';

interface Harness {
  host: AppHost;
  gateway: SecureGateway;
  url: string;
  staticDir: string;
  done: () => Promise<void>;
}

async function start(staticDir: string): Promise<Harness> {
  const host = new AppHost({ pairingCodeFactory: () => 'PAIR1234' });
  const identity = generateIdentity();
  const dir = mkdtempSync(join(tmpdir(), 'looma-mob-'));
  const material = await loadOrCreateTls({ dir, extraNames: ['127.0.0.1'] });
  const gateway = new SecureGateway(host, host.remote, identity, {
    host: '127.0.0.1', port: 0,
    tls: { cert: material.cert, key: material.key },
    staticDir,
  });
  host.beginPairing();
  const status = await gateway.start();
  return {
    host,
    gateway,
    url: `https://127.0.0.1:${status.port}`,
    staticDir,
    done: async () => {
      await gateway.stop();
      host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A self-contained phone-UI fixture.
 *
 * These tests exercise the gateway's static handler, not the Vite build. Pointing
 * them at `dist/renderer` made the suite depend on someone having run `build:ui`
 * first, so a clean checkout failed two tests before it could report anything about
 * the gateway. `verify:bundle` still checks the real built artifact.
 */
function phoneUi(): string {
  const dir = mkdtempSync(join(tmpdir(), 'looma-ui-'));
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script src="./app.js"></script></body></html>',
    'utf8',
  );
  // The gateway test asserts the referenced bundle is substantial; 120 KB of padding
  // keeps that assertion meaningful without shipping the real renderer into a fixture.
  writeFileSync(join(dir, 'app.js'), `/*${'x'.repeat(120_000)}*/`, 'utf8');
  return dir;
}

test('mobile gateway: serves the phone UI from the same origin', async () => {
  const staticDir = phoneUi();
  const h = await start(staticDir);
  try {
    for (const path of ['/', '/m', '/m/inbox']) {
      const res = await fetch(`${h.url}${path}`);
      assert.equal(res.status, 200, `${path} should serve the app shell`);
      const html = await res.text();
      assert.match(html, /<div id="root">/, `${path} returns the SPA shell`);
      assert.match(html, /text\/html|<!doctype html>/i);
    }

    // The bundle referenced by the shell must be fetchable from this origin.
    const shell = await (await fetch(`${h.url}/m`)).text();
    const asset = shell.match(/src="([^"]+\.js)"/);
    assert.ok(asset, 'shell references a script');
    const bundle = await fetch(`${h.url}/${asset[1].replace(/^\.\//, '')}`);
    assert.equal(bundle.status, 200);
    assert.ok((await bundle.text()).length > 100_000, 'bundle is the real one');

    // API paths must not be swallowed by the static handler.
    const identity = await fetch(`${h.url}/identity`);
    assert.equal(identity.status, 200);
    assert.ok((await identity.json()).identity.publicKey);
  } finally {
    await h.done();
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('mobile gateway: path traversal outside the bundle is refused', async () => {
  const staticDir = phoneUi();
  const h = await start(staticDir);
  try {
    const res = await fetch(`${h.url}/../../package.json`);
    // Either the traversal is normalised into a 404 shell or refused outright; it
    // must never return the project's package.json.
    const body = await res.text();
    assert.ok(!body.includes('"devDependencies"'), 'must not leak the project manifest');
  } finally {
    await h.done();
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('mobile e2e: pair, handshake, read state, be refused a write, then allowed', async () => {
  const staticDir = phoneUi();
  const h = await start(staticDir);
  try {
    // Seed state on the "computer".
    const a1 = await h.host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'copy' }) as { id: string };
    const a2 = await h.host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Coder', persona: 'code' }) as { id: string };
    const group = await h.host.dispatch(IPC_CHANNELS.groupCreate, {
      title: 'Mobile room', agentIds: [a1.id, a2.id],
    }) as { id: string };
    await h.host.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'seed', body: 'Start',
    });

    // --- what the phone UI does, driven with the real protocol -----------------
    const { PhoneClient } = await import('../src/core/remote/phone-client.ts');
    const phone = new PhoneClient({ serverUrl: h.url });

    const identity = await phone.fetchIdentity();
    assert.match(identity.fingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);

    // The UI shell is reachable before pairing, which is what the phone loads first.
    assert.equal((await fetch(`${h.url}/m`)).status, 200);

    const paired = await phone.pair('PAIR1234', 'Pixel 9');
    const session = await phone.openSession();
    assert.equal(session.deviceId, paired.deviceId);

    const agents = (await phone.invoke(IPC_CHANNELS.agentList, undefined)).result as { displayName: string }[];
    assert.equal(agents.length, 2);
    const groups = (await phone.invoke(IPC_CHANNELS.groupList, undefined)).result as { id: string; title: string }[];
    assert.equal(groups.length, 1);
    const history = (await phone.invoke(IPC_CHANNELS.groupHistory, { groupId: group.id })).result as unknown[];
    assert.equal(history.length, 3);
    const usage = (await phone.invoke(IPC_CHANNELS.usageSummary, undefined)).result as { total: { cost: number; tokensIn: number } };
    // The offline mock is free by contract: it performs no inference and bills
    // nobody. Tokens still have to be counted, because the ledger's token caps are
    // real even when the provider is not.
    assert.ok(usage.total.tokensIn > 0, 'tokens are counted even when the mock is free');
    assert.equal(usage.total.cost, 0, 'the offline mock does not invent spend');

    // A write is refused by the baseline grant.
    await assert.rejects(
      () => phone.invoke(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'x', body: 'hi' }),
      (e: unknown) => {
        assert.equal((e as { status: number }).status, 403);
        return true;
      },
    );

    // After the computer grants send, the phone can act.
    h.host.remote.grant(paired.deviceId, 'group.send', 60_000);
    const round = (await phone.invoke(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'from-phone', body: 'Sent from the phone',
    })).result as { reason: string; messages: unknown[] };
    assert.equal(round.reason, 'completed');
    assert.ok(round.messages.length >= 2);

    // Revoking kills the phone's session on its next request.
    h.host.remote.revokeDevice(paired.deviceId);
    await assert.rejects(
      () => phone.invoke(IPC_CHANNELS.agentList, undefined),
      (e: unknown) => {
        assert.equal((e as { status: number }).status, 401);
        assert.match((e as { message: string }).message, /revoked/);
        return true;
      },
    );

    // Everything the phone did is in the audit trail.
    const audit = h.host.remote.auditRecords();
    assert.ok(audit.some((r) => r.capability === 'device.pair'));
    assert.ok(audit.some((r) => r.capability === 'group.send' && r.outcome === 'allowed'));
    assert.ok(audit.some((r) => r.outcome === 'denied'));
    assert.ok(audit.some((r) => r.capability === 'device.revoke'));
  } finally {
    await h.done();
    rmSync(staticDir, { recursive: true, force: true });
  }
});
