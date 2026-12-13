// Provider failover: a configured second model is tried only for operational
// failures, never after a stop and never after text was already shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChatClient, type CallOptions } from '../src/core/models/chat-client.ts';
import { MemoryCredentialStore } from '../src/core/models/credentials.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import { ModelAgentAdapter, canFailover } from '../src/core/models/model-adapter.ts';
import { ModelError, type ChatRequest, type ChatResponse, type ProviderConfig } from '../src/core/models/types.ts';
import type { AgentInvocation } from '../src/core/adapters/agent-adapter.ts';
import { GroupEngine } from '../src/core/conversation/group-engine.ts';
import { CollectingEventSink } from '../src/core/events.ts';

interface Fake {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}

async function fakeProvider(mode: 'ok' | 'fail401', answer: string): Promise<Fake> {
  let n = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c as Uint8Array)));
    req.on('end', () => {
      n += 1;
      if (mode === 'fail401') {
        const body = JSON.stringify({ error: { message: 'bad key' } });
        res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      const body = JSON.stringify({
        model: 'any',
        choices: [{ message: { content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    requests: () => n,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function invocation(agentId = 'agent-1'): AgentInvocation {
  return {
    agentId,
    prompt: 'hello',
    context: '',
    skills: [],
    memories: [],
    remainingTokens: null,
  };
}

interface Pair {
  registry: ModelRegistry;
  primary: { providerId: string; model: string };
  backup: { providerId: string; model: string };
}

function registryPair(primaryUrl: string, backupUrl: string): Pair {
  const registry = new ModelRegistry();
  const p1 = registry.addProvider({ label: 'Primary', protocol: 'openai-chat', baseUrl: primaryUrl, local: true });
  registry.addModel({ providerId: p1.id, model: 'primary-model' });
  const p2 = registry.addProvider({ label: 'Backup', protocol: 'openai-chat', baseUrl: backupUrl, local: true });
  registry.addModel({ providerId: p2.id, model: 'backup-model' });
  return {
    registry,
    primary: { providerId: p1.id, model: 'primary-model' },
    backup: { providerId: p2.id, model: 'backup-model' },
  };
}

function stubClient(
  chat: (provider: ProviderConfig, request: ChatRequest, options?: CallOptions) => Promise<ChatResponse>,
): ChatClient {
  return { chat } as unknown as ChatClient;
}

function okResponse(text: string): ChatResponse {
  return {
    text,
    usage: { tokensIn: 3, tokensOut: 2, cost: 0, costEstimated: true },
    finishReason: 'stop',
    model: 'stub',
  };
}

test('failover: an auth failure on the primary is answered by the fallback', async () => {
  const primary = await fakeProvider('fail401', '');
  const backup = await fakeProvider('ok', 'backup answer');
  const { registry, primary: p, backup: b } = registryPair(primary.url, backup.url);
  const adapter = new ModelAgentAdapter({
    registry,
    client: new ChatClient({ credentials: new MemoryCredentialStore() }),
    modelFor: () => ({ ...p, fallback: b }),
    maxOutputTokens: 64,
  });
  try {
    const reply = await adapter.invoke(invocation());
    assert.equal(reply.body, 'backup answer');
    assert.deepEqual(reply.servedBy, b);
    assert.deepEqual(reply.servedByFallback, p);
    assert.equal(reply.usage.tokensIn, 12, 'usage comes from the reply that was committed');
    assert.equal(adapter.stats.failovers, 1);
    assert.equal(adapter.stats.failures, 0, 'a failover that succeeds is not a failure');
    assert.equal(primary.requests(), 1);
    assert.equal(backup.requests(), 1);
  } finally {
    await primary.close();
    await backup.close();
  }
});

test('failover: a healthy primary never reaches the fallback', async () => {
  const primary = await fakeProvider('ok', 'primary answer');
  const backup = await fakeProvider('ok', 'should not be used');
  const { registry, primary: p, backup: b } = registryPair(primary.url, backup.url);
  const adapter = new ModelAgentAdapter({
    registry,
    client: new ChatClient({ credentials: new MemoryCredentialStore() }),
    modelFor: () => ({ ...p, fallback: b }),
    maxOutputTokens: 64,
  });
  try {
    const reply = await adapter.invoke(invocation());
    assert.equal(reply.body, 'primary answer');
    assert.deepEqual(reply.servedBy, p);
    assert.equal(reply.servedByFallback, undefined);
    assert.equal(adapter.stats.failovers, 0);
    assert.equal(backup.requests(), 0);
  } finally {
    await primary.close();
    await backup.close();
  }
});

test('failover: only operational codes are eligible', () => {
  for (const code of ['auth', 'rate-limit', 'timeout', 'network', 'configuration', 'no-credential'] as const) {
    assert.equal(canFailover(new ModelError(code, 'x')), true, code);
  }
  for (const code of ['bad-response', 'cancelled'] as const) {
    assert.equal(canFailover(new ModelError(code, 'x')), false, code);
  }
  assert.equal(canFailover(new Error('plain')), false);
  assert.equal(canFailover(null), false);
});

test('failover: a cancelled turn never switches endpoints', async () => {
  let calls = 0;
  const client = stubClient(async () => {
    calls += 1;
    throw new ModelError('cancelled', 'stopped by the person');
  });
  const registry = new ModelRegistry();
  const p = registry.addProvider({ label: 'P', protocol: 'openai-chat', baseUrl: 'https://example.test/v1' });
  registry.addModel({ providerId: p.id, model: 'm' });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({
      providerId: p.id,
      model: 'm',
      fallback: { providerId: p.id, model: 'backup' },
    }),
  });
  await assert.rejects(
    () => adapter.invoke(invocation()),
    (e: unknown) => e instanceof ModelError && e.code === 'cancelled',
  );
  assert.equal(calls, 1, 'the fallback must not run after a stop');
  assert.equal(adapter.stats.failovers, 0);
});

test('failover: a bad response is not papered over by another model', async () => {
  let calls = 0;
  const client = stubClient(async () => {
    calls += 1;
    throw new ModelError('bad-response', 'unparseable');
  });
  const registry = new ModelRegistry();
  const p = registry.addProvider({ label: 'P', protocol: 'openai-chat', baseUrl: 'https://example.test/v1' });
  registry.addModel({ providerId: p.id, model: 'm' });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({
      providerId: p.id,
      model: 'm',
      fallback: { providerId: p.id, model: 'backup' },
    }),
  });
  await assert.rejects(
    () => adapter.invoke(invocation()),
    (e: unknown) => e instanceof ModelError && e.code === 'bad-response',
  );
  assert.equal(calls, 1);
});

test('failover: text already shown to the person blocks the switch', async () => {
  let calls = 0;
  const client = stubClient(async (_provider, _request, options) => {
    calls += 1;
    options?.onDelta?.('partial answer');
    throw new ModelError('timeout', 'stream died');
  });
  const registry = new ModelRegistry();
  const p = registry.addProvider({ label: 'P', protocol: 'openai-chat', baseUrl: 'https://example.test/v1' });
  registry.addModel({ providerId: p.id, model: 'm' });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({
      providerId: p.id,
      model: 'm',
      fallback: { providerId: p.id, model: 'backup' },
    }),
  });
  const seen: string[] = [];
  await assert.rejects(
    () => adapter.invoke({ ...invocation(), onDelta: (d) => seen.push(d) }),
    (e: unknown) => e instanceof ModelError && e.code === 'timeout',
  );
  assert.deepEqual(seen, ['partial answer']);
  assert.equal(calls, 1, 'a second target would glue two answers together');
  assert.equal(adapter.stats.failovers, 0);
});

test('failover: a fallback equal to the primary is not attempted again', async () => {
  let calls = 0;
  const client = stubClient(async () => {
    calls += 1;
    throw new ModelError('network', 'unreachable');
  });
  const registry = new ModelRegistry();
  const p = registry.addProvider({ label: 'P', protocol: 'openai-chat', baseUrl: 'https://example.test/v1' });
  registry.addModel({ providerId: p.id, model: 'm' });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({
      providerId: p.id,
      model: 'm',
      fallback: { providerId: p.id, model: 'm' },
    }),
  });
  await assert.rejects(() => adapter.invoke(invocation()));
  assert.equal(calls, 1);
  assert.equal(adapter.stats.failovers, 0);
});

test('failover: a fallback that also fails is a failure, not a completed failover', async () => {
  let calls = 0;
  const client = stubClient(async () => {
    calls += 1;
    throw new ModelError('network', `unreachable #${calls}`);
  });
  const registry = new ModelRegistry();
  const p = registry.addProvider({ label: 'P', protocol: 'openai-chat', baseUrl: 'https://example.test/v1' });
  registry.addModel({ providerId: p.id, model: 'm' });
  registry.addModel({ providerId: p.id, model: 'backup' });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({
      providerId: p.id,
      model: 'm',
      fallback: { providerId: p.id, model: 'backup' },
    }),
  });
  await assert.rejects(
    () => adapter.invoke(invocation()),
    (e: unknown) => e instanceof ModelError && e.code === 'network',
  );
  assert.equal(calls, 2, 'the fallback was attempted once');
  assert.equal(adapter.stats.failovers, 0, 'nothing was served by the fallback');
  assert.equal(adapter.stats.failures, 1);
});

test('engine: fallback replies are counted and report the serving model', async () => {
  const adapter = {
    id: 'stub',
    capabilities: () => ['chat'],
    invoke: async () => ({
      body: 'via backup',
      usage: { tokensIn: 4, tokensOut: 2, cost: 0, costEstimated: true },
      blocked: false,
      servedBy: { providerId: 'prov-b', model: 'backup' },
      servedByFallback: { providerId: 'prov-a', model: 'primary' },
    }),
    cancel: () => {},
  };
  const engine = new GroupEngine({ adapter, sink: new CollectingEventSink() });
  const group = engine.createGroup({
    title: 'failover room',
    agentIds: ['a1', 'a2'],
    turnPolicy: { kind: 'round-robin', maxTurnsPerRound: 1, maxRelayDepth: 1, hostAgentId: null },
    budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
  });
  const result = await engine.runRound(group.id, {
    eventId: 'evt-failover', author: { kind: 'human' }, body: 'go', mentions: [],
  });
  assert.equal(result.turns, 1);
  assert.equal(result.failovers, 1);
  assert.deepEqual(result.servedBy, { providerId: 'prov-b', model: 'backup' });
});
