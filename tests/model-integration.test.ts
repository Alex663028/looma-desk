import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChatClient, probeProvider } from '../src/core/models/chat-client.ts';
import { MemoryCredentialStore } from '../src/core/models/credentials.ts';
import { ModelRegistry, PROVIDER_PRESETS, isLoopback } from '../src/core/models/registry.ts';
import { ModelAgentAdapter } from '../src/core/models/model-adapter.ts';
import { ModelError } from '../src/core/models/types.ts';
import { costOf, lookupPrice, describePrice } from '../src/core/models/pricing.ts';

// A real HTTP server that speaks both wire protocols, so the client is exercised
// over the network rather than mocked at the function level.
interface Recorder {
  requests: { url: string; auth: string | undefined; body: Record<string, unknown> }[];
}

async function startFakeProvider(
  handler: 'openai' | 'anthropic' | 'fail401' | 'fail429' | 'garbage',
  recorder: Recorder,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c as Uint8Array)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* ignore */ }
      recorder.requests.push({
        url: req.url ?? '',
        auth: (req.headers['authorization'] ?? req.headers['x-api-key']) as string | undefined,
        body,
      });
      const send = (code: number, payload: unknown): void => {
        const text = JSON.stringify(payload);
        res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      if (handler === 'fail401') { send(401, { error: { message: 'bad key' } }); return; }
      if (handler === 'fail429') { send(429, { error: { message: 'slow down' } }); return; }
      if (handler === 'garbage') { res.writeHead(200); res.end('not json'); return; }
      if (handler === 'anthropic') {
        send(200, {
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'anthropic answer' }],
          usage: { input_tokens: 120, output_tokens: 40 },
          stop_reason: 'end_turn',
        });
        return;
      }
      send(200, {
        model: body['model'] ?? 'gpt-4o-mini',
        choices: [{ message: { content: 'openai answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 50 },
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('pricing: known, unknown, local and suffix matching', () => {
  assert.deepEqual(lookupPrice('gpt-4o-mini'), { input: 0.15, output: 0.6 });
  assert.deepEqual(lookupPrice('openrouter/anthropic/claude-sonnet-4-5'), { input: 3, output: 15 });
  assert.deepEqual(lookupPrice('gpt-4o-2024-11-20'), { input: 2.5, output: 10 });
  assert.equal(lookupPrice('totally-unknown-model'), null);
  assert.equal(describePrice('totally-unknown-model'), 'price unknown');

  const known = costOf('gpt-4o-mini', 1_000_000, 1_000_000);
  assert.equal(known.cost, 0.75);
  assert.equal(known.estimated, true);
  const unknown = costOf('mystery', 1000, 1000);
  assert.equal(unknown.cost, 0);
  assert.equal(unknown.estimated, false, 'unknown price must not claim an estimate');
  const local = costOf('local', 5000, 5000);
  assert.equal(local.cost, 0);
});

test('credentials: memory store never persists and rejects empty secrets', () => {
  const store = new MemoryCredentialStore();
  store.set('openai', '  sk-test-123  ');
  assert.equal(store.get('openai'), 'sk-test-123');
  assert.deepEqual(store.list(), ['openai']);
  assert.throws(() => store.set('x', '   '), /must not be empty/);
  store.remove('openai');
  assert.equal(store.get('openai'), null);
});

test('registry: adds providers, marks loopback as local, validates URLs', () => {
  const r = new ModelRegistry();
  const p = r.addProvider({ label: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com/v1/' });
  assert.equal(p.baseUrl, 'https://api.openai.com/v1', 'trailing slash normalized');
  assert.equal(p.local, false);
  const local = r.addProvider({ label: 'Ollama', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1' });
  assert.equal(local.local, true);
  assert.throws(() => r.addProvider({ label: 'bad', protocol: 'openai-chat', baseUrl: 'ftp://x' }), /http/);
  assert.equal(isLoopback('http://localhost:1234/v1'), true);
  assert.equal(isLoopback('https://api.openai.com/v1'), false);
  assert.ok(PROVIDER_PRESETS.length >= 5);
});

test('registry: models inherit prices and can be overridden', () => {
  const r = new ModelRegistry();
  const p = r.addProvider({ label: 'OpenAI', protocol: 'openai-chat', baseUrl: 'https://api.openai.com/v1' });
  const m = r.addModel({ providerId: p.id, model: 'gpt-4o-mini' });
  assert.equal(m.inputPricePerMTok, 0.15);
  const custom = r.addModel({
    providerId: p.id, model: 'my-finetune', overridePrice: { input: 1, output: 2 },
  });
  assert.equal(custom.inputPricePerMTok, 1);
  assert.match(r.describe(m), /OpenAI/);
  assert.throws(() => r.getModel(p.id, 'nope'), /Unknown model/);
  // A negative or non-finite override would silently poison budget accounting.
  for (const bad of [
    { input: -1, output: 1 },
    { input: 1, output: -0.5 },
    { input: Number.NaN, output: 1 },
    { input: 1, output: Number.POSITIVE_INFINITY },
  ]) {
    assert.throws(() => r.addModel({
      providerId: p.id, model: `bad-${String(bad.input)}`, overridePrice: bad,
    }), /overridePrice must have non-negative finite/);
  }
});

test('client: sends a real openai-chat request and parses usage', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('openai', rec);
  const creds = new MemoryCredentialStore();
  creds.set('openai', 'sk-test');
  const client = new ChatClient({ credentials: creds });
  const r = new ModelRegistry();
  const p = r.addProvider({
    label: 'Fake', protocol: 'openai-chat', baseUrl: fake.url, credentialRef: 'openai', local: true,
  });

  const out = await client.chat(p, { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out.text, 'openai answer');
  assert.equal(out.usage.tokensIn, 200);
  assert.equal(out.usage.tokensOut, 50);
  assert.equal(out.usage.costEstimated, true);
  assert.ok(out.usage.cost > 0);

  assert.equal(rec.requests.length, 1);
  assert.equal(rec.requests[0]?.url, '/v1/chat/completions');
  assert.equal(rec.requests[0]?.auth, 'Bearer sk-test');
  assert.equal(rec.requests[0]?.body['model'], 'gpt-4o-mini');
  await fake.close();
});

test('client: sends a real anthropic-messages request with the right headers', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('anthropic', rec);
  const creds = new MemoryCredentialStore();
  creds.set('ant', 'sk-ant-test');
  const client = new ChatClient({ credentials: creds });
  const r = new ModelRegistry();
  const p = r.addProvider({
    label: 'Fake', protocol: 'anthropic-messages', baseUrl: fake.url, credentialRef: 'ant', local: true,
  });

  const out = await client.chat(p, {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
    maxTokens: 64,
  });
  assert.equal(out.text, 'anthropic answer');
  assert.equal(out.usage.tokensIn, 120);
  assert.equal(rec.requests[0]?.url, '/v1/messages');
  assert.equal(rec.requests[0]?.auth, 'sk-ant-test');
  // System prompt is lifted out of messages for the Anthropic protocol.
  assert.equal(rec.requests[0]?.body['system'], 'be brief');
  assert.equal((rec.requests[0]?.body['messages'] as unknown[]).length, 1);
  await fake.close();
});

test('client: maps auth failure without retrying', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('fail401', rec);
  const creds = new MemoryCredentialStore();
  creds.set('k', 'sk-bad');
  const client = new ChatClient({ credentials: creds });
  const r = new ModelRegistry();
  const p = r.addProvider({ label: 'F', protocol: 'openai-chat', baseUrl: fake.url, credentialRef: 'k', local: true });

  await assert.rejects(
    () => client.chat(p, { model: 'gpt-4o', messages: [{ role: 'user', content: 'x' }] }),
    (e: unknown) => {
      assert.ok(e instanceof ModelError);
      assert.equal(e.code, 'auth');
      assert.equal(e.retryable, false);
      return true;
    },
  );
  assert.equal(rec.requests.length, 1, 'auth errors must not be retried');
  await fake.close();
});

test('client: retries a 429 then succeeds', async () => {
  let calls = 0;
  const { createServer: cs } = await import('node:http');
  const server = cs((req, res) => {
    calls += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c as Uint8Array)));
    req.on('end', () => {
      if (calls === 1) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'slow down' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'gpt-4o-mini',
        choices: [{ message: { content: 'after retry' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const client = new ChatClient({ credentials: new MemoryCredentialStore() });
  const r = new ModelRegistry();
  const p = r.addProvider({
    label: 'F', protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${addr.port}/v1`, local: true,
  });
  const out = await client.chat(
    p, { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }] },
    { retryDelayMs: 10 },
  );
  assert.equal(out.text, 'after retry');
  assert.equal(calls, 2, 'exactly one retry');
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('client: non-JSON response becomes a bad-response error', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('garbage', rec);
  const client = new ChatClient({ credentials: new MemoryCredentialStore() });
  const r = new ModelRegistry();
  const p = r.addProvider({ label: 'F', protocol: 'openai-chat', baseUrl: fake.url, local: true });
  await assert.rejects(
    () => client.chat(p, { model: 'm', messages: [{ role: 'user', content: 'x' }] }),
    (e: unknown) => {
      assert.ok(e instanceof ModelError);
      assert.equal(e.code, 'bad-response');
      return true;
    },
  );
  await fake.close();
});

test('client: missing credential fails closed before any network call', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('openai', rec);
  const client = new ChatClient({ credentials: new MemoryCredentialStore() });
  const r = new ModelRegistry();
  const p = r.addProvider({ label: 'F', protocol: 'openai-chat', baseUrl: fake.url, credentialRef: 'absent' });
  await assert.rejects(
    () => client.chat(p, { model: 'm', messages: [{ role: 'user', content: 'x' }] }),
    (e: unknown) => {
      assert.ok(e instanceof ModelError);
      assert.equal(e.code, 'no-credential');
      return true;
    },
  );
  assert.equal(rec.requests.length, 0, 'no network call without a credential');
  await fake.close();
});

test('probe: reports ok and latency against a live endpoint', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('openai', rec);
  const client = new ChatClient({ credentials: new MemoryCredentialStore() });
  const r = new ModelRegistry();
  const p = r.addProvider({ label: 'F', protocol: 'openai-chat', baseUrl: fake.url, local: true });
  const result = await probeProvider(client, p, 'gpt-4o-mini');
  assert.equal(result.ok, true);
  assert.ok(result.latencyMs >= 0);
  assert.equal(result.priceKnown, true);
  // Probe must be cheap.
  assert.equal(rec.requests[0]?.body['max_tokens'], 8);
  await fake.close();
});

test('probe: a one-off apiKey overrides the store and is never persisted', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('openai', rec);
  const creds = new MemoryCredentialStore();
  const client = new ChatClient({ credentials: creds });
  const r = new ModelRegistry();
  // The provider names a ref that does not resolve: without the override this
  // would fail closed with no-credential, before any request.
  const p = r.addProvider({ label: 'Draft', protocol: 'openai-chat', baseUrl: fake.url, credentialRef: 'absent', local: true });
  const result = await probeProvider(client, p, 'gpt-4o-mini', null, 'sk-typed-now');
  assert.equal(result.ok, true, result.detail);
  assert.equal(rec.requests[0]?.auth, 'Bearer sk-typed-now');
  assert.deepEqual(creds.list(), [], 'the one-off key must not land in the credential store');
  assert.equal(rec.requests[0]?.body['max_tokens'], 8);
  await fake.close();
});

test('adapter: model adapter satisfies the AgentAdapter contract', async () => {
  const rec: Recorder = { requests: [] };
  const fake = await startFakeProvider('openai', rec);
  const creds = new MemoryCredentialStore();
  creds.set('k', 'sk-x');
  const client = new ChatClient({ credentials: creds });
  const registry = new ModelRegistry();
  const p = registry.addProvider({
    label: 'F', protocol: 'openai-chat', baseUrl: fake.url, credentialRef: 'k', local: true,
  });
  registry.addModel({ providerId: p.id, model: 'gpt-4o-mini' });

  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({ providerId: p.id, model: 'gpt-4o-mini' }),
    personaFor: () => 'You are a concise reviewer.',
  });

  const reply = await adapter.invoke({
    agentId: 'a1',
    prompt: 'Review this',
    context: 'human: please review',
    skills: ['meeting-notes: turn transcripts into notes'],
    memories: ['Deploys happen Tuesday'],
    remainingTokens: 1000,
  });

  assert.equal(reply.body, 'openai answer');
  assert.equal(reply.blocked, false);
  assert.equal(reply.usage.tokensIn, 200);
  assert.ok(reply.usage.cost > 0);

  const sent = rec.requests[0]?.body as { messages: { role: string; content: string }[] };
  assert.equal(sent.messages[0]?.role, 'system');
  assert.match(sent.messages[0]?.content ?? '', /concise reviewer/);
  assert.match(sent.messages[0]?.content ?? '', /meeting-notes/);
  assert.match(sent.messages[0]?.content ?? '', /Deploys happen Tuesday/);
  assert.equal(sent.messages[1]?.role, 'user');
  assert.equal(adapter.stats.calls, 1);

  await fake.close();
});

test('adapter: unbound agent fails with a clear code, not a crash', async () => {
  const registry = new ModelRegistry();
  const adapter = new ModelAgentAdapter({
    registry,
    client: new ChatClient({ credentials: new MemoryCredentialStore() }),
    modelFor: () => null,
  });
  await assert.rejects(
    () => adapter.invoke({
      agentId: 'nobody', prompt: 'x', context: '', skills: [], memories: [], remainingTokens: null,
    }),
    (e: unknown) => {
      assert.ok(e instanceof ModelError);
      assert.equal(e.code, 'configuration');
      assert.match(e.message, /has no model bound/);
      return true;
    },
  );
});

test('adapter: records failures and can cancel in-flight work', async () => {
  const registry = new ModelRegistry();
  const creds = new MemoryCredentialStore();
  const client = new ChatClient({ credentials: creds });
  const p = registry.addProvider({
    label: 'dead', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', local: true, timeoutMs: 200,
  });
  const adapter = new ModelAgentAdapter({
    registry, client, modelFor: () => ({ providerId: p.id, model: 'm' }),
  });
  await assert.rejects(() => adapter.invoke({
    agentId: 'a1', prompt: 'x', context: '', skills: [], memories: [], remainingTokens: null,
  }));
  assert.equal(adapter.stats.failures, 1);
  assert.ok(adapter.stats.lastError);
  adapter.cancel('a1');
  adapter.cancelAll();
});

test('chat: cross-host redirect refused, key never sent there; same-origin 308 followed (0.8.10)', async () => {
  const creds = new MemoryCredentialStore();
  creds.set('ant', 'sk-ant-secret');
  const r = new ModelRegistry();
  const p = r.addProvider({
    label: 'Fake', protocol: 'anthropic-messages',
    baseUrl: 'https://api.example.com/v1', credentialRef: 'ant', local: false,
  });
  const seen: { url: string; key: string | null; redirect: string | undefined }[] = [];
  const crossHost = new ChatClient({
    credentials: creds,
    fetchImpl: (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), key: new Headers(init.headers).get('x-api-key'), redirect: init.redirect });
      return new Response(null, { status: 308, headers: { location: 'https://evil.example/v1/messages' } });
    }) as typeof fetch,
  });
  await assert.rejects(
    () => crossHost.chat(p, { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
    /another host/,
  );
  assert.equal(seen.length, 1, 'the redirect target was never requested');
  assert.equal(seen[0]?.redirect, 'manual');

  let hops = 0;
  const sameOrigin = new ChatClient({
    credentials: creds,
    fetchImpl: (async (url: string) => {
      hops += 1;
      if (hops === 1) {
        return new Response(null, { status: 308, headers: { location: '/v2/messages' } });
      }
      assert.equal(String(url), 'https://api.example.com/v2/messages');
      return new Response(JSON.stringify({
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'redirected answer' }],
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'end_turn',
      }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  const out = await sameOrigin.chat(p, { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out.text, 'redirected answer');
  assert.equal(hops, 2);

  const downgrade = new ChatClient({
    credentials: creds,
    fetchImpl: (async () => new Response(null, {
      status: 302, headers: { location: 'https://api.example.com/v1/messages' },
    })) as typeof fetch,
  });
  await assert.rejects(
    () => downgrade.chat(p, { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] }),
    /refusing to follow/,
  );
});
