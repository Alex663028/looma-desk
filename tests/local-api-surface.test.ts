// Regression tests for the local HTTP surface.
//
// Each test here corresponds to a failure that was actually reproduced against a
// running server, not to a hypothetical. They are grouped in one file so the
// boundary they defend (what the local API will accept) is described in one place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WebServer, LOCAL_API_CHANNELS, LOCAL_API_EXCLUSIONS, LOCAL_API_CONFIRM_CHANNELS,
} from '../src/host/web-server.ts';
import { CHANNEL_CAPABILITY } from '../src/host/secure-gateway.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { readLocalToken, TOKEN_FRAGMENT_KEY } from '../src/renderer/view-model/bootstrap.ts';

/** A server on an ephemeral port with a one-file renderer and a known token. */
async function serve(options: { token?: string; notice?: string | null; host?: AppHost } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'looma-web-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><head><title>t</title></head><body>x</body></html>');

  const host = options.host ?? new AppHost({ dbPath: ':memory:' });
  const token = options.token ?? 'TOKEN-VALUE';
  const server = new WebServer(host, {
    staticDir,
    port: 0,
    localToken: token,
    startupNotice: options.notice ?? null,
  });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    base,
    port: addr.port,
    token,
    host,
    async close() { await server.stop(); host.close(); },
  };
}

/** GET with an explicitly chosen Host header; fetch() refuses to set it. */
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', () => resolve(-1));
    req.end();
  });
}

// --- the token must not be readable without authorisation -------------------

test('web: an unauthenticated GET of the app shell does not contain the API token', async () => {
  const s = await serve({ token: 'SECRET-TOKEN-abc123' });
  try {
    const html = await (await fetch(`${s.base}/`)).text();
    // This is the exact leak that made the token decorative: the document is served
    // to anyone, so anything inside it is public to every process on the machine.
    assert.equal(html.includes('SECRET-TOKEN-abc123'), false, 'token must never be inlined');
    assert.equal(html.includes('__LOOMA_LOCAL_TOKEN__'), false, 'no token global is emitted');
  } finally { await s.close(); }
});

test('web: every path under /api answers as an API, never as the app shell', async () => {
  const s = await serve();
  try {
    // The SPA fallback served index.html with status 200 for all of these, which makes
    // a client, a monitor or a port scanner believe the endpoint exists. The remote
    // gateway already refuses what it does not expose; this is the same policy applied
    // to the local surface.
    for (const path of ['/api/xevil', '/api/', '/api/invoke']) {
      const res = await fetch(`${s.base}${path}`);
      const body = await res.text();
      assert.equal(res.headers.get('content-type')?.includes('html'), false, `${path} must not return html`);
      assert.equal(body.includes('<!doctype'), false, `${path} must not be the shell`);
      assert.ok([404, 405].includes(res.status), `${path} → ${res.status}, wanted 404 or 405`);
    }
    // A known route with the wrong method is 405, not 404: the route exists.
    assert.equal(await rawGet(s.port, '/api/invoke', { host: `127.0.0.1:${s.port}` }), 405);
    // And the routes that do exist still work.
    assert.equal((await fetch(`${s.base}/api/health`)).status, 200);
  } finally { await s.close(); }
});

test('web: the token delivered in a URL fragment is readable by the renderer', () => {
  const state = { location: { hash: `#${TOKEN_FRAGMENT_KEY}=abc123` } };
  assert.equal(readLocalToken(state as never), 'abc123');
  // A missing or unrelated fragment falls back to the global, then to empty.
  assert.equal(readLocalToken({ location: { hash: '' } } as never), '');
  assert.equal(readLocalToken({ location: { hash: '#other=1' } } as never), '');
});

test('web: a tokenised URL is redacted before it can be logged', async () => {
  // Moving the token out of the document and into the URL fragment closed one leak
  // and opened another: the shell logs `webContents.getURL()` on every load, and the
  // startup log is a file on disk. The credential has to be stripped on the way out.
  const { redactUrlToken } = await import('../src/host/local-auth.ts');
  const token = 'SECRET-TOKEN-abc123';
  const url = `http://127.0.0.1:4311/#${TOKEN_FRAGMENT_KEY}=${token}`;

  const redacted = redactUrlToken(url);
  assert.equal(redacted.includes(token), false, 'the token must not survive redaction');
  assert.match(redacted, /#looma-token=redacted$/, 'the key stays so the log still explains itself');
  assert.match(redacted, /^http:\/\/127\.0\.0\.1:4311\//, 'the rest of the URL is kept for diagnosis');

  // A token in a later fragment position, or with trailing parameters, is caught too.
  assert.equal(redactUrlToken(`http://h/#x=1&${TOKEN_FRAGMENT_KEY}=${token}&y=2`).includes(token), false);
  // Nothing to redact: a URL without the key is returned unchanged, and a value that
  // only looks similar is not mangled.
  assert.equal(redactUrlToken('http://h/#other=1'), 'http://h/#other=1');
  assert.equal(redactUrlToken('about:blank'), 'about:blank');
  assert.equal(redactUrlToken('http://h/#looma-tokenizer=x'), 'http://h/#looma-tokenizer=x');

  // The URL usually arrives inside someone else's sentence, not on its own: Electron's
  // load failure is `... loading 'http://127.0.0.1:PORT/#looma-token=…'`. The value
  // must stop at the closing quote so the rest of the message stays readable.
  const wrapped = `ERR_FAILED (-2) loading 'http://127.0.0.1:4311/#${TOKEN_FRAGMENT_KEY}=${token}'`;
  const wrappedOut = redactUrlToken(wrapped);
  assert.equal(wrappedOut.includes(token), false, 'a quoted URL is redacted too');
  assert.match(wrappedOut, /^ERR_FAILED \(-2\) loading '.*#looma-token=redacted'$/, 'the message shape survives');
});

// --- the API insists on the token ------------------------------------------

test('web: every exposed channel refuses a request without the token', async () => {
  const s = await serve();
  try {
    for (const channel of LOCAL_API_CHANNELS) {
      const res = await fetch(`${s.base}/api/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel, payload: null }),
      });
      assert.equal(res.status, 401, `${channel} must refuse an unauthenticated call`);
    }
  } finally { await s.close(); }
});

test('web: a channel outside the allow-list is refused even with a valid token', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': s.token },
      // remote.start is exposed; this is not a real channel at all.
      body: JSON.stringify({ channel: 'looma:not.a.channel', payload: null }),
    });
    assert.equal(res.status, 404);
  } finally { await s.close(); }
});

test('web: the allow-list covers every channel the renderer actually calls', () => {
  // The renderer drives exactly one channel it would notice missing: a silently
  // dropped entry would show up as "unknown channel" in the UI rather than a crash,
  // so spot-check the ones a person reaches first.
  for (const channel of [
    IPC_CHANNELS.appInfo, IPC_CHANNELS.agentList, IPC_CHANNELS.groupList,
    IPC_CHANNELS.remoteStatus, IPC_CHANNELS.remoteStart, IPC_CHANNELS.remotePairingQr,
    IPC_CHANNELS.toolchainStatus, IPC_CHANNELS.backupExport,
    // The rail menu's reload / zoom / full-screen / quit items; its boundaries are
    // asserted in tests/desktop-window-channel.test.ts.
    IPC_CHANNELS.desktopWindow,
  ]) {
    assert.equal(LOCAL_API_CHANNELS.has(channel), true, `${channel} must stay reachable`);
  }
  // The old desktop:* names never were contract channels: they only existed as
  // ipcMain handlers nothing could call. desktop.window above is the one that is.
  assert.equal(LOCAL_API_CHANNELS.has('looma:desktop.remote-start'), false);
});

test('web: mcpProbe is reachable locally but never remotely (v0.7.0 wizard regression)', () => {
  // v0.7.0 shipped the add-node wizard with probe in LOCAL_API_EXCLUSIONS, but the
  // renderer reaches the host only through this local API, so "test connection"
  // failed on a real machine with "channel is not available on the local API".
  assert.equal(LOCAL_API_CHANNELS.has(IPC_CHANNELS.mcpProbe), true,
    'the wizard calls probe through the local API; it must be exposed there');
  assert.equal(
    Object.prototype.hasOwnProperty.call(LOCAL_API_EXCLUSIONS, IPC_CHANNELS.mcpProbe),
    false, 'probe must not be excluded from the local API');
  // Local-only stays local-only: a paired phone must not aim this computer at an
  // arbitrary endpoint with caller-supplied credentials.
  assert.equal(
    Object.prototype.hasOwnProperty.call(CHANNEL_CAPABILITY, IPC_CHANNELS.mcpProbe),
    false, 'probe must stay off the remote gateway capability table');
});

test('web: every channel the renderer references is on the local API', () => {
  // The renderer is a client of the local API, so any IPC_CHANNELS member it
  // names must be dispatchable there. Scanning the source keeps a future
  // exclusion from silently breaking a UI action the way mcpProbe broke.
  const root = join(import.meta.dirname, '..', 'src', 'renderer');
  const referenced = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        for (const match of readFileSync(path, 'utf8').matchAll(/IPC_CHANNELS\.([A-Za-z]+)/g)) {
          referenced.add(match[1] as string);
        }
      }
    }
  };
  walk(root);
  assert.ok(referenced.size > 50, 'renderer channel scan found suspiciously few channels');
  for (const name of referenced) {
    const channel = (IPC_CHANNELS as Record<string, string>)[name];
    assert.ok(channel, `renderer references unknown IPC_CHANNELS.${name}`);
    assert.equal(LOCAL_API_CHANNELS.has(channel), true,
      `renderer calls IPC_CHANNELS.${name} (${channel}) but the local API would refuse it`);
  }
});

test('contract: every channel has an explicit local-API and remote decision', () => {
  // Both lists are hand-maintained security decisions. This invariant makes a new
  // contract channel fail until someone puts it in exactly one of them, so exposure
  // is never inherited by accident.
  const declared = new Set<string>(Object.values(IPC_CHANNELS));
  const exclusions = LOCAL_API_EXCLUSIONS as Record<string, string>;
  for (const channel of declared) {
    const exposed = LOCAL_API_CHANNELS.has(channel);
    const excluded = Object.prototype.hasOwnProperty.call(exclusions, channel);
    assert.notEqual(exposed, excluded,
      `${channel} must be in exactly one of LOCAL_API_CHANNELS / LOCAL_API_EXCLUSIONS`);
  }
  for (const channel of LOCAL_API_CHANNELS) {
    assert.ok(declared.has(channel), `stale LOCAL_API_CHANNELS entry: ${channel}`);
  }
  for (const [channel, reason] of Object.entries(exclusions)) {
    assert.ok(declared.has(channel), `stale LOCAL_API_EXCLUSIONS entry: ${channel}`);
    assert.ok(typeof reason === 'string' && reason.trim().length > 0,
      `exclusion ${channel} needs a reason`);
  }
  // A remote capability is only meaningful for a channel the contract defines.
  for (const channel of Object.keys(CHANNEL_CAPABILITY)) {
    assert.ok(declared.has(channel), `CHANNEL_CAPABILITY names unknown channel: ${channel}`);
  }
});

// --- sensitive channels demand an explicit confirmation --------------------

test('web: sensitive channels refuse a tokenised call without { confirm: true }', async () => {
  // The local API covers the whole contract (the renderer is its client), so
  // the token holder is the local user. Confirm is the guard against the
  // accidental or replayed request firing an effect that leaves the app:
  // opening the gateway, writing a credential, installing code, exporting
  // everything, replacing the binary.
  const s = await serve();
  try {
    const invoke = (channel: string, payload: unknown) => fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': s.token, origin: s.base },
      body: JSON.stringify({ channel, payload }),
    });
    for (const channel of LOCAL_API_CONFIRM_CHANNELS) {
      for (const payload of [null, {}, { confirm: false }, { confirm: 'true' }]) {
        const res = await invoke(channel, payload);
        assert.equal(res.status, 400, `${channel} without confirm must be refused`);
        assert.match(await res.text(), /requires explicit confirmation/);
      }
      // With the confirmation the gate opens: the call may still fail its own
      // payload validation, but never with the confirmation refusal.
      const ok = await invoke(channel, { confirm: true });
      assert.doesNotMatch(await ok.text(), /requires explicit confirmation/,
        `${channel} with confirm must reach its handler`);
    }
    // The refusal is not cosmetic: a credential write without confirm stored
    // nothing, and the same write with confirm did.
    const refused = await invoke(IPC_CHANNELS.credentialSet, { ref: 'probe', secret: 'sk-nope' });
    assert.equal(refused.status, 400);
    const status = await s.host.dispatch(IPC_CHANNELS.credentialStatus, undefined) as { refs: string[] };
    assert.equal(status.refs.includes('probe'), false, 'an unconfirmed credential write must not land');
    const accepted = await invoke(IPC_CHANNELS.credentialSet, { ref: 'probe', secret: 'sk-yes', confirm: true });
    assert.equal(accepted.status, 200);
    const after = await s.host.dispatch(IPC_CHANNELS.credentialStatus, undefined) as { refs: string[] };
    assert.equal(after.refs.includes('probe'), true);
  } finally { await s.close(); }
});

test('web: confirm channels are local-only and the renderer confirms each one', () => {
  // Every confirm channel is on the local API (else the gate would guard a
  // channel nobody can call) and off the remote gateway table (a paired
  // phone must never reach them, confirm or not).
  const nameByChannel = new Map(
    Object.entries(IPC_CHANNELS).map(([name, channel]) => [channel as string, name]),
  );
  for (const channel of LOCAL_API_CONFIRM_CHANNELS) {
    assert.equal(LOCAL_API_CHANNELS.has(channel), true, `${channel} must be a local API channel`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(CHANNEL_CAPABILITY, channel), false,
      `${channel} must stay off the remote gateway capability table`,
    );
  }
  // The renderer is the caller these gates must not break: every literal
  // invoke of a confirm channel in its source carries confirm: true. The
  // three catalog channels go through runCatalogAction's shared invoke,
  // which is checked by its own literal below.
  const root = join(import.meta.dirname, '..', 'src', 'renderer');
  const sources: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name)) sources.push(readFileSync(path, 'utf8'));
    }
  };
  walk(root);
  const all = sources.join('\n');
  assert.match(all, /invoke\(channel, \{ id, confirm: true \}\)/,
    'the shared catalog action must send confirm');
  const viaCatalogHelper = new Set(['agentCatalogInstall', 'agentCatalogUpdate', 'agentCatalogRemove']);
  for (const channel of LOCAL_API_CONFIRM_CHANNELS) {
    const name = nameByChannel.get(channel) as string;
    if (viaCatalogHelper.has(name)) continue;
    const calls = [...all.matchAll(new RegExp(`invoke\\(IPC_CHANNELS\\.${name},`, 'g'))];
    assert.ok(calls.length > 0, `renderer never calls IPC_CHANNELS.${name}; is the gate guarding dead surface?`);
    for (const call of calls) {
      const window = all.slice(call.index, (call.index ?? 0) + 240);
      assert.match(window, /confirm: true/,
        `renderer call to IPC_CHANNELS.${name} must send { confirm: true } or the UI breaks`);
    }
  }
});

// --- DNS rebinding is blocked ----------------------------------------------

test('web: a request whose Host is not this server is refused', async () => {
  const s = await serve();
  try {
    assert.equal(await rawGet(s.port, '/api/health', { host: `127.0.0.1:${s.port}` }), 200);
    assert.equal(await rawGet(s.port, '/api/health', { host: `localhost:${s.port}` }), 200);
    assert.equal(await rawGet(s.port, '/api/health', { host: 'evil.example.com' }), 403);
    assert.equal(await rawGet(s.port, '/api/health', { host: `evil.example.com:${s.port}` }), 403);
  } finally { await s.close(); }
});

test('web: an API call from a foreign Origin is refused despite a valid token', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-looma-local-token': s.token,
        origin: 'http://evil.example.com',
      },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: null }),
    });
    assert.equal(res.status, 403);
  } finally { await s.close(); }
});

test('N1: remote-control channels stay behind the fragment token and same-origin checks', async () => {
  // These three channels can bring up a 0.0.0.0 listener and mint a pairing code.
  // Exposing them on the local HTTP API is only safe while the token stays unavailable
  // to unauthenticated callers (fragment delivery only) and Origin/Host are enforced.
  const token = 'SECRET-TOKEN-remote-control-987';
  const s = await serve({ token });
  try {
    const channels = [IPC_CHANNELS.remoteStart, IPC_CHANNELS.remotePairingQr, IPC_CHANNELS.remoteStop];
    for (const channel of channels) {
      // Start and pairing-qr are confirm channels; stop is not. The payload
      // each would really carry keeps this test about the token/origin gate.
      const payload = LOCAL_API_CONFIRM_CHANNELS.has(channel) ? { confirm: true } : null;
      const invoke = (headers: Record<string, string>) => fetch(`${s.base}/api/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ channel, payload }),
      });

      const unauth = await invoke({ origin: s.base });
      assert.equal(unauth.status, 401, `${channel} must require the token`);
      const unauthText = await unauth.text();
      assert.equal(unauthText.includes(token), false, '401 body never echoes the token');

      const foreign = await invoke({ 'x-looma-local-token': token, origin: 'http://evil.example.com' });
      assert.equal(foreign.status, 403, `${channel} must refuse a foreign Origin despite the token`);
      assert.equal((await foreign.text()).includes(token), false);

      const ok = await invoke({ 'x-looma-local-token': token, origin: s.base });
      assert.equal(ok.status, 200, `${channel} must work for the app itself`);
      assert.equal(ok.headers.get('location'), null, 'no redirect that could carry a token');
      const text = await ok.text();
      assert.equal(text.includes(token), false, 'response never echoes the token');
      const parsed = JSON.parse(text) as { result?: unknown };
      assert.ok(parsed.result !== undefined, `${channel} returned a result`);
    }

    // The token exists only in the URL fragment printed/handed to the desktop; an
    // unauthenticated shell fetch cannot recover it, so passing the checks above
    // proves possession.
    const shell = await fetch(`${s.base}/`);
    const html = await shell.text();
    assert.equal(html.includes(token), false, 'shell never inlines the token');
    assert.equal(shell.headers.get('location'), null);
  } finally { await s.close(); }
});

test('web: a sandboxed document sending Origin: null is refused, not waved through', async () => {
  // `Origin: null` is the header a sandboxed iframe or a `file://` page sends. It is a
  // present-but-mismatched value, not a missing header, so it must be rejected rather
  // than fall into the "no Origin means a non-browser client" allowance. Nothing tested
  // this: it only worked because `null` happened not to equal an allowed origin.
  const s = await serve();
  try {
    for (const origin of ['null', 'NULL', 'null ']) {
      const res = await fetch(`${s.base}/api/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-looma-local-token': s.token,
          origin,
        },
        body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: null }),
      });
      assert.equal(res.status, 403, `Origin: ${JSON.stringify(origin)} must be refused`);
    }
  } finally { await s.close(); }
});

test('web: the app\'s own origin still works end to end', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-looma-local-token': s.token,
        origin: s.base,
      },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: null }),
    });
    assert.equal(res.status, 200, 'a correct token and origin must not be over-blocked');
  } finally { await s.close(); }
});

// --- the injected script cannot be broken out of ---------------------------

test('web: a startup notice containing a closing script tag is escaped', async () => {
  const hostile = 'folder C:\\x</script><img src=x onerror=alert(1)>';
  const s = await serve({ notice: hostile });
  try {
    const html = await (await fetch(`${s.base}/`)).text();
    // The value must survive, but only as escaped text inside the string literal.
    assert.equal(html.includes('<img'), false, 'no raw markup may be injected');
    assert.equal(html.includes('\\u003c/script\\u003e'), true, 'the tag is escaped');
    // Exactly one close tag: the one the server itself wrote.
    assert.equal(html.split('</script>').length - 1, 1);
  } finally { await s.close(); }
});

test('web: the injected notice script is permitted by the policy that ships with it', async () => {
  // Regression, found by review rather than by a user. The hardening pass set
  // `script-src 'self'` and kept injecting an *inline* script for the startup notice.
  // A browser refuses that combination, so the notice — "your data folder was
  // substituted", "the renderer sandbox is off because …" — never reached the person,
  // while the HTML assertion above still passed because the tag was present.
  const s = await serve({ notice: 'the data folder was substituted' });
  try {
    const res = await fetch(`${s.base}/`);
    const csp = res.headers.get('content-security-policy') ?? '';
    const html = await res.text();

    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    assert.ok(nonce, 'script-src must carry a nonce, or the injected script cannot run');
    const script = /<script nonce="([^"]*)">window\.__LOOMA_STARTUP_NOTICE__/.exec(html);
    assert.ok(script, 'the notice script must be tagged with the nonce');
    assert.equal(script[1], nonce, 'header and document must agree on the nonce');

    // The nonce is per document, not a constant a caller could learn and reuse.
    const second = await fetch(`${s.base}/`);
    const secondNonce = /'nonce-([^']+)'/.exec(second.headers.get('content-security-policy') ?? '')?.[1];
    assert.notEqual(secondNonce, nonce, 'a nonce must not be reused across responses');
  } finally { await s.close(); }
});

test('web: a document with no notice still carries a policy', async () => {
  // The common case: no warning to show. The document must still be policy-bound.
  const s = await serve({ notice: null });
  try {
    const res = await fetch(`${s.base}/`);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self' 'nonce-/);
  } finally { await s.close(); }
});

// --- response hygiene -------------------------------------------------------

test('web: responses carry a content security policy and nosec', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/`);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/, 'a CSP must be present');
    assert.match(csp, /script-src 'self'/, 'scripts are restricted to this origin');
    assert.match(csp, /frame-ancestors 'none'/, 'the app must not be embeddable');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  } finally { await s.close(); }
});

test('web: a second response attempt after headers went out does not kill the server', async () => {
  // `send()` used to call `writeHead` unconditionally. Any path that answered and
  // then threw — the catch-all in `handle()` sending after a partial response — would
  // raise ERR_HTTP_HEADERS_SENT. The caller in `createServer` is `void
  // this.handle(...)`, so that became an unhandled rejection and terminated the
  // process on Node 24: one request could kill the app.
  const s = await serve();
  try {
    const { WebServer } = await import('../src/host/web-server.ts');
    const fake = {
      headersSent: true,
      writableEnded: false,
      writeHead() { throw new Error('ERR_HTTP_HEADERS_SENT: simulated'); },
      end() { throw new Error('end after headers should not be required'); },
    };
    // Reached through the prototype so the private method is exercised as written.
    assert.doesNotThrow(() => {
      (WebServer.prototype as unknown as {
        send: (res: unknown, code: number, body: unknown) => void;
      }).send(fake, 500, { error: 'x' });
    }, 'sending after headers must be a no-op, not a throw');

    // The server is still alive: a normal request still answers.
    const res = await fetch(`${s.base}/api/health`, { headers: { host: `127.0.0.1:${s.port}` } });
    assert.equal(res.status, 200);
  } finally { await s.close(); }
});

test('web: a failing dispatch does not echo internal detail to the caller', async () => {
  const s = await serve();
  try {
    // group.history on a group that does not exist is a caller mistake the host
    // rejects; whatever it says internally must not reach the wire verbatim.
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': s.token },
      body: JSON.stringify({ channel: IPC_CHANNELS.groupHistory, payload: { groupId: 'no-such-group' } }),
    });
    const body = await res.text();
    if (res.status >= 400) {
      assert.equal(res.status, 400);
      const parsed = JSON.parse(body) as { error?: string; code?: string };
      assert.equal(parsed.code, 'bad-request');
      assert.equal(parsed.error, 'request failed');
      assert.doesNotMatch(body, /sqlite|SELECT |\.ts:\d+|at Object\./, 'no internals in the error body');
    }
  } finally { await s.close(); }
});

test('web: an invalid skill document reports the precise reason, not a generic failure', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': s.token },
      body: JSON.stringify({
        channel: IPC_CHANNELS.skillInstall,
        payload: { document: 'no frontmatter here', source: 'test' },
      }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string; code?: string };
    // The parser's reason is fixed text the person can act on; a generic
    // "request failed" told them nothing about what was wrong with the document.
    assert.equal(body.code, 'bad-request');
    assert.match(body.error ?? '', /Invalid skill document: document must start with a "---" frontmatter delimiter/);
    assert.doesNotMatch(body.error ?? '', /sqlite|SELECT |\.ts:\d+|at Object\./);
  } finally { await s.close(); }
});

test('web: a failed save answers 507 with fixed text, not a generic 400', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  host.save = () => { throw new Error('disk full at C:\\secret\\state.sqlite'); };
  const s = await serve({ host });
  try {
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': s.token },
      body: JSON.stringify({
        channel: IPC_CHANNELS.agentCreate,
        payload: { displayName: 'Lost', persona: 'x' },
      }),
    });
    assert.equal(res.status, 507, 'a mutation that did not reach disk must not look like success');
    const body = await res.text();
    assert.match(body, /could not be saved to disk/);
    assert.equal((JSON.parse(body) as { code?: string }).code, 'persistence-failed');
    // The fixed message is for the caller; the storage detail stays in the log.
    assert.doesNotMatch(body, /disk full|secret|state\.sqlite/);
  } finally { await s.close(); }
});

// --- pairing codes must come from a cryptographic source --------------------

test('pairing: codes are 8 symbols from a confusion-free alphabet', async () => {
  const { PairingService } = await import('../src/core/remote/pairing.ts');
  const svc = new PairingService();
  const codes = new Set<string>();
  for (let i = 0; i < 500; i += 1) codes.add(svc.start().code);
  // 32^8 is ~1.1e12, so 500 draws colliding would mean the source is broken.
  assert.equal(codes.size, 500, 'codes must not repeat');
  for (const code of codes) {
    assert.equal(code.length, 8);
    // I, O, 0 and 1 are omitted so a code read off a screen is unambiguous.
    assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/, `unexpected character in ${code}`);
  }
});

test('pairing: issuing a new code prunes the replaced and consumed ones', async () => {
  const { PairingService } = await import('../src/core/remote/pairing.ts');
  let now = 1_000;
  const svc = new PairingService({ clock: () => now, ttlMs: 100 });
  const first = svc.start();
  assert.equal(svc.challenges.size, 1);
  const second = svc.start();
  assert.deepEqual([...svc.challenges.keys()], [second.id], 'the superseded active code is dropped');
  const check = svc.verify(second.code);
  assert.equal(check.ok, true);
  svc.consume(check.challenge as NonNullable<typeof check.challenge>);
  assert.equal(svc.challenges.size, 1, 'the consumed code stays marked until the next code is issued');
  const third = svc.start();
  assert.deepEqual([...svc.challenges.keys()], [third.id], 'a consumed code is not retained');
  now += 101;
  const fourth = svc.start();
  assert.deepEqual([...svc.challenges.keys()], [fourth.id], `expired ${third.id} must not accumulate`);
  assert.notEqual(first.id, fourth.id);
});

// The dispatch-table tests live in `tests/dispatch-table.test.ts`: they defend the
// handler split, not the HTTP boundary, and keeping them here mixed two subjects
// that fail for unrelated reasons.
