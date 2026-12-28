// The app menu's window channel: what reaches the desktop shell, what is refused
// before it gets there, and what the answer says. The channel is the one route the
// rail menu has to its own window, so each of those boundaries is asserted once here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { DESKTOP_WINDOW_ACTIONS, IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { ChannelPayloadError } from '../src/host/channel-policy.ts';
import { CHANNEL_CAPABILITY } from '../src/host/secure-gateway.ts';
import { LOCAL_API_CHANNELS, LOCAL_API_EXCLUSIONS, WebServer } from '../src/host/web-server.ts';

type Recorded = { performed: string[]; logged: string[] };

/** A host whose "window" is a list of the actions it was asked to perform. */
function hostWithWindow(): { host: AppHost; recorded: Recorded } {
  const recorded: Recorded = { performed: [], logged: [] };
  const host = new AppHost({
    dbPath: ':memory:',
    log: (step, detail) => { recorded.logged.push(`${step}: ${detail ?? ''}`); },
  });
  host.desktopController = {
    perform(action) { recorded.performed.push(action); },
  };
  return { host, recorded };
}

const dispatch = (host: AppHost, payload: unknown) =>
  host.dispatch(IPC_CHANNELS.desktopWindow, payload as never) as Promise<{ ok: boolean; reason: string }>;

test('desktop window: every action reaches the window controller unchanged', async () => {
  const { host, recorded } = hostWithWindow();
  try {
    for (const action of DESKTOP_WINDOW_ACTIONS) {
      const reply = await dispatch(host, { action, confirm: true });
      assert.deepEqual(reply, { ok: true, reason: 'done' }, `${action} is performed and confirmed`);
    }
    assert.deepEqual(recorded.performed, [...DESKTOP_WINDOW_ACTIONS]);
  } finally {
    host.close();
  }
});

test('desktop window: without a desktop shell the answer is ok:false, not a rejection', async () => {
  // A browser tab and the headless server have no window to act on. The renderer
  // shows one message for every failure, so the answer is a value, not a throw.
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    const reply = await dispatch(host, { action: 'reload' });
    assert.deepEqual(reply, { ok: false, reason: 'window control is not available in this mode' });
  } finally {
    host.close();
  }
});

test('desktop window: an action outside the list is refused before it reaches the shell', async () => {
  const { host, recorded } = hostWithWindow();
  try {
    await assert.rejects(
      () => dispatch(host, { action: 'zoom' }),
      (e: unknown) => e instanceof ChannelPayloadError && /"action" must be one of: reload, force-reload/.test(e.message),
    );
    await assert.rejects(
      () => dispatch(host, { action: 'toString' }),
      ChannelPayloadError,
      'a prototype-looking name is just another unknown action',
    );
    await assert.rejects(
      () => dispatch(host, { confirm: true }),
      (e: unknown) => e instanceof ChannelPayloadError && /"action" must be a non-empty string/.test(e.message),
    );
    await assert.rejects(() => dispatch(host, null), ChannelPayloadError, 'the action is required');
    assert.deepEqual(recorded.performed, [], 'nothing reached the window');
  } finally {
    host.close();
  }
});

test('desktop window: quitting needs an explicit confirmation, like installing an update', async () => {
  const { host, recorded } = hostWithWindow();
  try {
    await assert.rejects(
      () => dispatch(host, { action: 'quit' }),
      (e: unknown) => e instanceof ChannelPayloadError && /quitting requires explicit confirmation/.test(e.message),
    );
    await assert.rejects(() => dispatch(host, { action: 'quit', confirm: 'yes' as never }), /explicit confirmation/);
    assert.deepEqual(recorded.performed, [], 'a stray or replayed request ends nothing');

    assert.deepEqual(await dispatch(host, { action: 'quit', confirm: true }), { ok: true, reason: 'done' });
    assert.deepEqual(recorded.performed, ['quit']);
  } finally {
    host.close();
  }
});

test('desktop window: an action the shell could not perform is reported without its detail', async () => {
  const { host, recorded } = hostWithWindow();
  try {
    // e.g. "Object has been destroyed" after the window closed underneath the request.
    host.desktopController = {
      perform() { throw new Error('Object has been destroyed (window at 0000021F4A3B2C10)'); },
    };
    const reply = await dispatch(host, { action: 'minimize' });
    assert.deepEqual(reply, { ok: false, reason: 'the desktop window could not perform the action' });
    assert.equal(JSON.stringify(reply).includes('0000021F4A3B2C10'), false, 'no address or Electron text in the answer');
    assert.equal(recorded.logged.filter((line) => line.startsWith('desktop window action failed: minimize: Object has been destroyed')).length, 1,
      'the detail is kept where a person diagnoses it: the shell log');
  } finally {
    host.close();
  }
});

test('desktop window: local API only, never the remote gateway', () => {
  const channel = IPC_CHANNELS.desktopWindow;
  assert.equal(LOCAL_API_CHANNELS.has(channel), true, 'the renderer reaches the host only through this API');
  assert.equal(
    Object.prototype.hasOwnProperty.call(LOCAL_API_EXCLUSIONS, channel),
    false,
    'excluding it would make every app-menu window item fail, as mcpProbe did in v0.7.0',
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(CHANNEL_CAPABILITY, channel),
    false,
    'a paired phone must never reload, close or quit this window',
  );
});

test('desktop window: the channel round-trips through the local HTTP API with the token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-desktop-window-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>t</title>');
  const { host, recorded } = hostWithWindow();
  const token = 'TOKEN-desktop-window';
  const server = new WebServer(host, { staticDir, port: 0, localToken: token });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const invoke = (headers: Record<string, string>, payload: unknown) => fetch(`${base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ channel: IPC_CHANNELS.desktopWindow, payload }),
    });

    const anonymous = await invoke({ origin: base }, { action: 'quit', confirm: true });
    assert.equal(anonymous.status, 401, 'without the token the call is refused, even to quit');
    assert.deepEqual(recorded.performed, []);

    const ok = await invoke({ origin: base, 'x-looma-local-token': token }, { action: 'toggle-fullscreen' });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json() as { result: unknown }).result, { ok: true, reason: 'done' });
    assert.deepEqual(recorded.performed, ['toggle-fullscreen']);
  } finally {
    await server.stop();
    host.close();
  }
});
