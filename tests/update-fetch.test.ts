// Preferred update fetch: Chromium stack first, Node fetch fallback.
//
// The fakes speak Electron's shapes: `net.fetch` for plain requests and
// `net.request` events for manual redirects, where a 3xx arrives as a
// `redirect` event instead of a response (net.fetch rejects those).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createPreferredUpdateFetch,
  type ElectronNetLike,
} from '../src/shell/update-fetch.ts';

const FEED = 'https://api.github.com/repos/Alex663028/looma-desk/releases/latest';
const ASSET = 'https://github.com/Alex663028/looma-desk/releases/download/v0.7.3/Looma.Desk-0.7.3-x64.exe';
const ASSET_HOST = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/x.exe';

function fakeNet(overrides: Partial<ElectronNetLike> = {}): ElectronNetLike {
  return {
    fetch: async () => Response.json({ tag_name: 'v0.7.3' }),
    request: () => { throw new Error('request not expected'); },
    ...overrides,
  };
}

test('update fetch: plain requests prefer the Chromium stack', async () => {
  let nodeCalls = 0;
  const impl = createPreferredUpdateFetch(fakeNet(), (async () => {
    nodeCalls += 1;
    return Response.json({ from: 'node' });
  }) as typeof fetch);
  const response = await impl(FEED, { headers: { Accept: 'application/vnd.github+json' } });
  assert.deepEqual(await response.json(), { tag_name: 'v0.7.3' });
  assert.equal(nodeCalls, 0);
});

test('update fetch: Chromium failure falls back to Node fetch', async () => {
  const impl = createPreferredUpdateFetch(
    fakeNet({ fetch: async () => { throw new Error('net::ERR_PROXY_CONNECTION_FAILED'); } }),
    (async () => Response.json({ from: 'node' })) as typeof fetch,
  );
  const response = await impl(FEED);
  assert.deepEqual(await response.json(), { from: 'node' });
});

test('update fetch: both stacks failing names both causes', async () => {
  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' });
  const impl = createPreferredUpdateFetch(
    fakeNet({ fetch: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); } }),
    (async () => { throw Object.assign(new Error('fetch failed'), { cause: dns }); }) as typeof fetch,
  );
  await assert.rejects(
    () => impl(FEED),
    (error: Error) => {
      assert.match(error.message, /ERR_NAME_NOT_RESOLVED/);
      assert.match(error.message, /ENOTFOUND/);
      return true;
    },
  );
});

test('update fetch: no Electron net means plain Node fetch', async () => {
  const fallback = (async () => Response.json({ from: 'node' })) as typeof fetch;
  assert.equal(createPreferredUpdateFetch(null, fallback), fallback);
  assert.equal(createPreferredUpdateFetch(undefined, fallback), fallback);
});

test('update fetch: an abort is not retried through the fallback', async () => {
  let nodeCalls = 0;
  const controller = new AbortController();
  controller.abort();
  const impl = createPreferredUpdateFetch(
    fakeNet({
      fetch: async () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        throw error;
      },
    }),
    (async () => { nodeCalls += 1; return Response.json({}); }) as typeof fetch,
  );
  await assert.rejects(() => impl(FEED, { signal: controller.signal }), /aborted/);
  assert.equal(nodeCalls, 0);
});

class FakeRequest extends EventEmitter {
  followed = false;
  aborted = false;
  followRedirect(): void { this.followed = true; }
  abort(): void { this.aborted = true; this.emit('abort'); }
  end(): void { /* the test drives events */ }
}

test('update fetch: manual redirect becomes a 3xx response via net.request', async () => {
  const request = new FakeRequest();
  let seenOptions: unknown = null;
  const net = fakeNet({
    fetch: async () => { throw new Error('net.fetch must not see manual redirects'); },
    request: (options) => {
      seenOptions = options;
      queueMicrotask(() => request.emit('redirect', 302, 'GET', ASSET_HOST, {}));
      return request as never;
    },
  });
  const impl = createPreferredUpdateFetch(net, (async () => {
    throw new Error('fallback must not run');
  }) as typeof fetch);
  const response = await impl(ASSET, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), ASSET_HOST);
  assert.equal(request.followed, false, 'redirect is surfaced, not followed');
  assert.deepEqual(
    (seenOptions as { redirect?: string; credentials?: string }).redirect,
    'manual',
  );
});

test('update fetch: manual request streams the body through', async () => {
  const request = new FakeRequest();
  const net = fakeNet({
    request: () => {
      queueMicrotask(() => {
        const incoming = new EventEmitter() as EventEmitter & {
          statusCode: number; statusMessage: string; headers: Record<string, string>;
        };
        incoming.statusCode = 200;
        incoming.statusMessage = 'OK';
        incoming.headers = { 'content-length': '5' };
        request.emit('response', incoming);
        queueMicrotask(() => {
          incoming.emit('data', Buffer.from('hello'));
          incoming.emit('end');
        });
      });
      return request as never;
    },
  });
  const impl = createPreferredUpdateFetch(net, (async () => {
    throw new Error('fallback must not run');
  }) as typeof fetch);
  const response = await impl(ASSET_HOST, { redirect: 'manual' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), '5');
  assert.equal(await response.text(), 'hello');
});

test('update fetch: manual request failure falls back to Node fetch', async () => {
  const request = new FakeRequest();
  const net = fakeNet({
    request: () => {
      queueMicrotask(() => request.emit('error', new Error('net::ERR_CONNECTION_REFUSED')));
      return request as never;
    },
  });
  const impl = createPreferredUpdateFetch(net, (async () => new Response('node-bytes')) as typeof fetch);
  const response = await impl(ASSET, { redirect: 'manual' });
  assert.equal(await response.text(), 'node-bytes');
});
