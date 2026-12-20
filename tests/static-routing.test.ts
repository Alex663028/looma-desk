// Local static routing and HTTP error envelopes for malformed requests.
//
// The SPA fallback is for navigation routes only. A missing asset used to receive
// index.html with status 200, which hides a broken bundle and makes a typo look
// like a working endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebServer } from '../src/host/web-server.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { TOKEN_HEADER } from '../src/host/local-auth.ts';

async function serve() {
  const dir = mkdtempSync(join(tmpdir(), 'looma-static-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(join(staticDir, 'assets'), { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><head><title>t</title></head><body>shell</body></html>');
  writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log(1);');
  const host = new AppHost({ dbPath: ':memory:' });
  const token = 'STATIC-TEST-TOKEN';
  const server = new WebServer(host, { staticDir, port: 0, localToken: token });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    base,
    token,
    async close() {
      await server.stop();
      host.close();
    },
  };
}

test('static: missing assets answer 404 instead of the app shell', async () => {
  const s = await serve();
  try {
    for (const path of ['/assets/missing.js', '/assets/missing.css', '/favicon.ico', '/m/missing.js']) {
      const res = await fetch(`${s.base}${path}`);
      const body = await res.text();
      assert.equal(res.status, 404, `${path} → ${res.status}`);
      assert.equal(res.headers.get('content-type')?.includes('html'), false, `${path} must not be HTML`);
      assert.equal(body.includes('shell'), false, `${path} must not be the app shell`);
    }
  } finally {
    await s.close();
  }
});

test('static: navigation routes and real assets are still served', async () => {
  const s = await serve();
  try {
    for (const path of ['/', '/m', '/m/inbox', '/conversations/42']) {
      const res = await fetch(`${s.base}${path}`);
      assert.equal(res.status, 200, `${path} → ${res.status}`);
      assert.match(await res.text(), /shell/, `${path} serves the app shell`);
    }
    const asset = await fetch(`${s.base}/assets/app.js`);
    assert.equal(asset.status, 200);
    assert.match(await asset.text(), /console\.log/);
  } finally {
    await s.close();
  }
});

test('static: hashed assets are cacheable while the shell stays no-store', async () => {
  const s = await serve();
  try {
    const asset = await fetch(`${s.base}/assets/app.js`);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    for (const path of ['/', '/m', '/conversations/42']) {
      const shell = await fetch(`${s.base}${path}`);
      assert.equal(shell.headers.get('cache-control'), 'no-store', `${path} must not be cached`);
    }
  } finally {
    await s.close();
  }
});

test('http: a malformed payload envelope answers 400 with the safe reason, not 500', async () => {
  const s = await serve();
  try {
    const res = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: s.token },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentCreate, payload: null }),
    });
    const body = await res.json() as { error?: string; code?: string };
    assert.equal(res.status, 400);
    assert.equal(body.code, 'bad-request');
    assert.match(String(body.error), /requires a JSON object payload/);

    const wrongShape = await fetch(`${s.base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: s.token },
      body: JSON.stringify({ channel: IPC_CHANNELS.agentCreate, payload: ['not', 'an', 'object'] }),
    });
    assert.equal(wrongShape.status, 400);
  } finally {
    await s.close();
  }
});
