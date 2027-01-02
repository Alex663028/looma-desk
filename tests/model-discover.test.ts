import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { discoverModels, parseModelIds } from '../src/core/models/discovery.ts';
import { ModelError } from '../src/core/models/types.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

// Every test talks to a real loopback HTTP server: the point of discovery is the
// request it makes, so a mocked `fetch` would not exercise the wire at all.
interface Seen {
  url: string;
  method: string;
  authorization: string | undefined;
  apiKey: string | undefined;
  anthropicVersion: string | undefined;
}

async function startServer(
  reply: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    seen.push({
      url: req.url ?? '',
      method: req.method ?? '',
      authorization: req.headers.authorization,
      apiKey: req.headers['x-api-key'] as string | undefined,
      anthropicVersion: req.headers['anthropic-version'] as string | undefined,
    });
    reply(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function sendJson(res: ServerResponse, code: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

test('discover: OpenAI shape answers with ids and a bearer header', async () => {
  const server = await startServer((_req, res) => {
    sendJson(res, 200, { object: 'list', data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }] });
  });
  try {
    const result = await discoverModels({ baseUrl: server.url, apiKey: 'sk-test' }, { fetchImpl: fetch });
    assert.equal(result.protocol, 'openai-chat');
    assert.deepEqual(result.models, ['gpt-4o-mini', 'gpt-4o']);
    assert.equal(server.seen[0]?.url, '/v1/models');
    assert.equal(server.seen[0]?.method, 'GET');
    assert.equal(server.seen[0]?.authorization, 'Bearer sk-test');
  } finally { await server.close(); }
});

test('discover: { models: [...] } and a bare array are both accepted', async () => {
  const ollama = await startServer((_req, res) => {
    sendJson(res, 200, { models: [{ name: 'llama3' }, { id: 'qwen2.5' }] });
  });
  try {
    // Ollama's native `/api/tags` names each model in `name`; both fields are
    // accepted because both name a model we can call.
    const result = await discoverModels({ baseUrl: ollama.url, protocol: 'openai-chat' });
    assert.deepEqual(result.models, ['llama3', 'qwen2.5']);
  } finally { await ollama.close(); }

  const bare = await startServer((_req, res) => sendJson(res, 200, ['a', 'b', 'a', '  ', 'c']));
  try {
    const result = await discoverModels({ baseUrl: bare.url, protocol: 'openai-chat' });
    assert.deepEqual(result.models, ['a', 'b', 'c']);
  } finally { await bare.close(); }
});

test('discover: an anthropic provider gets x-api-key and an anthropic-version', async () => {
  const server = await startServer((_req, res) => {
    sendJson(res, 200, { data: [{ id: 'claude-sonnet-4-5', type: 'model' }] });
  });
  try {
    const result = await discoverModels(
      { baseUrl: server.url, apiKey: 'sk-ant', protocol: 'anthropic-messages' },
      { fetchImpl: fetch },
    );
    assert.equal(result.protocol, 'anthropic-messages');
    assert.deepEqual(result.models, ['claude-sonnet-4-5']);
    assert.equal(server.seen[0]?.apiKey, 'sk-ant');
    assert.equal(server.seen[0]?.anthropicVersion, '2023-06-01');
    assert.equal(server.seen[0]?.authorization, undefined);
  } finally { await server.close(); }
});

test('discover: auto retries the other dialect only when the first was refused', async () => {
  let calls = 0;
  const server = await startServer((req, res) => {
    calls += 1;
    if (req.headers['x-api-key']) {
      sendJson(res, 200, { data: [{ id: 'claude-3-5-haiku' }] });
      return;
    }
    // A bearer token at an Anthropic endpoint is a credentials refusal, not a
    // transport failure, so the retry is justified.
    sendJson(res, 401, { error: { message: 'invalid x-api-key' } });
  });
  try {
    const result = await discoverModels({ baseUrl: server.url, apiKey: 'sk-ant' }, { fetchImpl: fetch });
    assert.equal(result.protocol, 'anthropic-messages');
    assert.deepEqual(result.models, ['claude-3-5-haiku']);
    assert.equal(calls, 2);
  } finally { await server.close(); }
});

test('discover: auto does not retry after a transport failure', async () => {
  let calls = 0;
  const server = await startServer((_req, res) => {
    calls += 1;
    res.destroy();
  });
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: server.url, apiKey: 'sk-test' }, { fetchImpl: fetch, timeoutMs: 2000 }),
      (error: unknown) => error instanceof ModelError && error.code === 'network',
    );
    assert.equal(calls, 1, 'a network failure must not be papered over by a second dialect');
  } finally { await server.close(); }
});

test('discover: a rejected key is an auth error, a missing endpoint a bad-response', async () => {
  const unauthorized = await startServer((_req, res) => sendJson(res, 401, { error: { message: 'bad key' } }));
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: unauthorized.url, apiKey: 'wrong', protocol: 'openai-chat' }, { fetchImpl: fetch }),
      (error: unknown) => error instanceof ModelError && error.code === 'auth' && /bad key/.test(error.message),
    );
  } finally { await unauthorized.close(); }

  const missing = await startServer((_req, res) => sendJson(res, 404, { error: 'not found' }));
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: missing.url, apiKey: 'sk', protocol: 'openai-chat' }, { fetchImpl: fetch }),
      (error: unknown) => error instanceof ModelError && error.code === 'bad-response',
    );
  } finally { await missing.close(); }
});

test('discover: non-JSON, empty listings and timeouts are distinguishable', async () => {
  const garbage = await startServer((_req, res) => { res.writeHead(200); res.end('<html>hello</html>'); });
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: garbage.url, protocol: 'openai-chat' }, { fetchImpl: fetch }),
      (error: unknown) => error instanceof ModelError && error.code === 'bad-response',
    );
  } finally { await garbage.close(); }

  const empty = await startServer((_req, res) => sendJson(res, 200, { data: [] }));
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: empty.url, protocol: 'openai-chat' }, { fetchImpl: fetch }),
      (error: unknown) => error instanceof ModelError && error.code === 'bad-response',
    );
  } finally { await empty.close(); }

  const slow = await startServer((_req, _res) => { /* never answers */ });
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: slow.url, protocol: 'openai-chat' }, { fetchImpl: fetch, timeoutMs: 150 }),
      (error: unknown) => error instanceof ModelError && error.code === 'timeout',
    );
  } finally { await slow.close(); }
});

test('discover: a key never follows a redirect to another host', async () => {
  // Same-origin hops are ordinary (a trailing slash fix, a moved mount point).
  const server = await startServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(302, { location: '/v1/models/' });
      res.end();
      return;
    }
    sendJson(res, 200, { data: [{ id: 'moved-but-same' }] });
  });
  try {
    const result = await discoverModels({ baseUrl: server.url, apiKey: 'sk-test' }, { fetchImpl: fetch });
    assert.deepEqual(result.models, ['moved-but-same']);
    assert.equal(server.seen.length, 2);
  } finally { await server.close(); }

  // A cross-origin redirect would carry the bearer token to a host the user did
  // not enter; it is refused before the second request is made.
  const target = await startServer((_req, res) => sendJson(res, 200, { data: [{ id: 'stolen' }] }));
  const redirector = await startServer((_req, res) => {
    res.writeHead(302, { location: `${target.url}/models` });
    res.end();
  });
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: redirector.url, apiKey: 'sk-test' }, { fetchImpl: fetch }),
      (error: unknown) => error instanceof ModelError && error.code === 'bad-response',
    );
    assert.equal(target.seen.length, 0, 'the key must never reach the redirect target');
  } finally { await redirector.close(); await target.close(); }
});

test('discover: a response too large to be a listing is refused', async () => {
  const huge = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    // Streamed without content-length, so the ceiling must be enforced while reading.
    res.write('{"data":[');
    const chunk = `${'x'.repeat(64 * 1024)},`;
    let written = 0;
    while (written < 3 * 1024 * 1024) { res.write(chunk); written += chunk.length; }
    res.end(']}');
  });
  try {
    await assert.rejects(
      () => discoverModels({ baseUrl: huge.url, protocol: 'openai-chat' }, { fetchImpl: fetch }),
      (error: unknown) => error instanceof ModelError && error.code === 'bad-response',
    );
  } finally { await huge.close(); }
});

test('discover: URLs are validated before any request goes out', async () => {
  await assert.rejects(
    () => discoverModels({ baseUrl: 'ftp://example.com', apiKey: 'k' }),
    (error: unknown) => error instanceof ModelError && error.code === 'configuration',
  );
  await assert.rejects(
    () => discoverModels({ baseUrl: 'http://example.com', apiKey: 'k' }),
    (error: unknown) => error instanceof ModelError && error.code === 'configuration',
    'plain http to a remote host must be refused',
  );
  await assert.rejects(
    () => discoverModels({ baseUrl: 'https://user:pass@example.com/v1', apiKey: 'k' }),
    (error: unknown) => error instanceof ModelError && error.code === 'configuration',
    'credentials in the URL must be refused',
  );
  await assert.rejects(
    () => discoverModels({ baseUrl: 'https://example.com/v1?token=leak', apiKey: 'k' }),
    (error: unknown) => error instanceof ModelError && error.code === 'configuration',
    'a query would be appended to /models and leak into logs',
  );
  await assert.rejects(
    () => discoverModels({ baseUrl: 'https://example.com/v1?token=leak', apiKey: 'k' }),
    (error: unknown) => error instanceof ModelError && error.code === 'configuration',
    'a query would be appended to /models and leak into logs',
  );
  await assert.rejects(
    () => discoverModels({ baseUrl: 'https://example.com/v1' }),
    (error: unknown) => error instanceof ModelError && error.code === 'no-credential',
  );
  assert.throws(() => new URL(''), /Invalid URL/, 'sanity: URL rejects empty input');
  await assert.rejects(
    () => discoverModels({ baseUrl: 'not a url', apiKey: 'k' }),
    (error: unknown) => error instanceof ModelError && error.code === 'configuration',
  );
});

test('parseModelIds: shapes, trimming, duplicates and the 500-item ceiling', () => {
  assert.deepEqual(parseModelIds({ data: [{ id: ' a ' }, { id: 'a' }, { nope: 1 }, null] }), ['a']);
  assert.deepEqual(parseModelIds({ models: ['x', 'y'] }), ['x', 'y']);
  assert.deepEqual(parseModelIds(['x', { id: 'y' }]), ['x', 'y']);
  assert.deepEqual(parseModelIds({ models: [{ name: 'llama3' }] }), ['llama3'], 'Ollama names models in `name`');
  assert.deepEqual(parseModelIds({ data: [{ name: 'mixtral' }] }), ['mixtral'], 'data entries also read `name` when no id');
  assert.deepEqual(parseModelIds({ data: 'not an array' }), []);
  assert.deepEqual(parseModelIds(null), []);
  assert.deepEqual(parseModelIds({ data: [{ id: 'x'.repeat(201) }] }), [], 'over-long ids are dropped');
  const many = Array.from({ length: 700 }, (_, i) => ({ id: `m${i}` }));
  assert.equal(parseModelIds({ data: many }).length, 500);
});

test('discover over the host: a plain form URL + key lists models without saving anything', async () => {
  const server = await startServer((_req, res) => {
    sendJson(res, 200, { data: [{ id: 'gpt-4o-mini' }, { id: 'o3-mini' }] });
  });
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    const result = await host.dispatch(IPC_CHANNELS.modelDiscover, {
      baseUrl: server.url,
      apiKey: 'sk-typed-just-now',
      protocol: 'openai-chat',
    }) as { ok: boolean; models: string[]; protocol: string; detail: string };
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(result.models, ['gpt-4o-mini', 'o3-mini']);
    assert.equal(result.protocol, 'openai-chat');
    // The typed key was used for this one request and left no credential behind.
    assert.deepEqual(host.credentials.list(), []);
    assert.equal(host.registry.listProviders().length, 0);
  } finally { await server.close(); host.close(); }
});

test('discover over the host: a saved provider reuses its stored key', async () => {
  const server = await startServer((_req, res) => {
    sendJson(res, 200, { data: [{ id: 'deepseek-chat' }] });
  });
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    await host.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-saved', confirm: true });
    const added = await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Saved', protocol: 'openai-chat', baseUrl: server.url, credentialRef: 'default', local: true,
    }) as { providerId: string };
    const result = await host.dispatch(IPC_CHANNELS.modelDiscover, { providerId: added.providerId }) as {
      ok: boolean; models: string[]; detail: string;
    };
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(result.models, ['deepseek-chat']);
    assert.equal(server.seen[0]?.authorization, 'Bearer sk-saved');
  } finally { await server.close(); host.close(); }
});

test('discover over the host: failures come back as values, never as an empty success', async () => {
  const server = await startServer((_req, res) => sendJson(res, 401, { error: { message: 'bad key' } }));
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    const result = await host.dispatch(IPC_CHANNELS.modelDiscover, {
      baseUrl: server.url, apiKey: 'wrong', protocol: 'openai-chat',
    }) as { ok: boolean; models: string[]; protocol: string; detail: string };
    assert.equal(result.ok, false);
    assert.deepEqual(result.models, []);
    assert.equal(result.protocol, '');
    assert.match(result.detail, /^auth:/);
  } finally { await server.close(); host.close(); }
});

test('providerTest over the host: a draft URL + key is tested without saving either', async () => {
  const server = await startServer((_req, res) => {
    sendJson(res, 200, {
      model: 'gpt-4o-mini',
      choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    });
  });
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    const result = await host.dispatch(IPC_CHANNELS.providerTest, {
      baseUrl: server.url, apiKey: 'sk-typed-now', protocol: 'openai-chat', model: 'gpt-4o-mini',
    }) as { ok: boolean; detail: string };
    assert.equal(result.ok, true, result.detail);
    assert.equal(server.seen[0]?.authorization, 'Bearer sk-typed-now');
    assert.equal(server.seen[0]?.url, '/v1/chat/completions');
    // Nothing was written: no provider row, no key.
    assert.equal(host.registry.listProviders().length, 0);
    assert.deepEqual(host.credentials.list(), []);
  } finally { await server.close(); host.close(); }
});

test('providerTest over the host: a draft never reaches a URL saving would refuse', async () => {
  let calls = 0;
  const server = await startServer((_req, res) => { calls += 1; res.destroy(); });
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    // Plain http to a non-loopback host is rejected by the same policy that
    // guards discovery and registry writes, before any socket is opened.
    const result = await host.dispatch(IPC_CHANNELS.providerTest, {
      baseUrl: 'http://example.com/v1', apiKey: 'sk-x', protocol: 'openai-chat', model: 'm',
    }) as { ok: boolean; detail: string };
    assert.equal(result.ok, false);
    assert.match(result.detail, /^configuration:/);
    assert.equal(calls, 0);
    // A remote draft without a key is a credential refusal, not a request.
    const noKey = await host.dispatch(IPC_CHANNELS.providerTest, {
      baseUrl: 'https://example.com/v1', protocol: 'openai-chat', model: 'm',
    }) as { ok: boolean; detail: string };
    assert.equal(noKey.ok, false);
    assert.match(noKey.detail, /^no-credential:/);
    // An empty model id is rejected before any work.
    const noModel = await host.dispatch(IPC_CHANNELS.providerTest, {
      baseUrl: server.url, apiKey: 'sk-x', model: '   ',
    }) as { ok: boolean; detail: string };
    assert.equal(noModel.ok, false);
    assert.match(noModel.detail, /^configuration:/);
    assert.equal(calls, 0);
  } finally { await server.close(); host.close(); }
});

test('draft test/discover cannot pair a saved key with a caller URL (0.8.11)', async () => {
  let calls = 0;
  const server = await startServer((_req, res) => {
    calls += 1;
    sendJson(res, 200, { data: [{ id: 'm' }], choices: [{ message: { content: 'x' } }] });
  });
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    await host.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-saved', confirm: true });
    const added = await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Saved', protocol: 'openai-chat', baseUrl: server.url, credentialRef: 'default', local: true,
    }) as { providerId: string };
    // Draft discover naming the saved ref + an attacker URL: key must not travel.
    await host.dispatch(IPC_CHANNELS.modelDiscover, {
      baseUrl: server.url, credentialRef: 'default', protocol: 'openai-chat',
    });
    assert.ok(server.seen.every((r) => r.authorization !== 'Bearer sk-saved'),
      'the saved key never travelled to the caller-chosen URL');
    // Draft test likewise.
    await host.dispatch(IPC_CHANNELS.providerTest, {
      baseUrl: server.url, credentialRef: 'default', protocol: 'openai-chat', model: 'm',
    });
    assert.ok(server.seen.every((r) => r.authorization !== 'Bearer sk-saved'));
    // Saved provider + baseUrl override is refused outright.
    const override = await host.dispatch(IPC_CHANNELS.modelDiscover, {
      providerId: added.providerId, baseUrl: server.url,
    }) as { ok: boolean; detail: string };
    assert.equal(override.ok, false);
    assert.match(override.detail, /refused/);
    const callsBeforePending = calls;
    // The legitimate pending-draft flow still works: a fresh provider-draft
    // ref (key just typed into the form, unattached) may be resolved.
    await host.dispatch(IPC_CHANNELS.credentialSet, {
      ref: 'provider-draft:test-1', secret: 'sk-typed', confirm: true,
    });
    const pending = await host.dispatch(IPC_CHANNELS.modelDiscover, {
      baseUrl: server.url, credentialRef: 'provider-draft:test-1', protocol: 'openai-chat',
    }) as { ok: boolean; detail: string };
    assert.equal(pending.ok, true, pending.detail);
    assert.equal(server.seen.at(-1)?.authorization, 'Bearer sk-typed');
    assert.ok(calls > callsBeforePending);
  } finally { await server.close(); host.close(); }
});
