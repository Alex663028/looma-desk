import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

// End-to-end: configure a provider over the host API, bind an agent, run a real
// group round, and check that the model's answer, its token usage and its cost all
// land in the timeline and the ledger.
async function fakeOpenAi(answers: string[]): Promise<{ url: string; close: () => Promise<void>; calls: () => number }> {
  let n = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c as Uint8Array)));
    req.on('end', () => {
      const idx = Math.min(n, answers.length - 1);
      n += 1;
      const body = JSON.stringify({
        model: 'gpt-4o-mini',
        choices: [{ message: { content: answers[idx] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 400, completion_tokens: 100 },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((r) => server.close(() => r())),
    calls: () => n,
  };
}

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-model-e2e-'));
  return { path: join(dir, 'state.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('e2e: a bound agent answers with the real model, and cost is recorded', async () => {
  const fake = await fakeOpenAi(['real model answer']);
  const { path, cleanup } = tempDb();
  const host = new AppHost({ dbPath: path });

  // 1. store the key (memory only)
  await host.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-test-key' });

  // 2. register the provider pointing at the fake endpoint
  const added = await host.dispatch(IPC_CHANNELS.providerAdd, {
    label: 'Fake OpenAI',
    protocol: 'openai-chat',
    baseUrl: fake.url,
    credentialRef: 'default',
    local: true,
  }) as { providerId: string };

  // 3. register a model and check the price was resolved from the table
  await host.dispatch(IPC_CHANNELS.modelAdd, { providerId: added.providerId, model: 'gpt-4o-mini' });
  const models = await host.dispatch(IPC_CHANNELS.modelList, undefined) as { models: { priceLabel: string }[] };
  assert.match(models.models[0]?.priceLabel ?? '', /0\.15/);

  // 4. probe the provider over real HTTP
  const probe = await host.dispatch(IPC_CHANNELS.providerTest, {
    providerId: added.providerId, model: 'gpt-4o-mini',
  }) as { ok: boolean; detail: string };
  assert.equal(probe.ok, true, probe.detail);

  // 5. create two agents and bind one to the model, leave the other on the mock
  const a1 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Real', persona: 'be useful' }) as { id: string };
  const a2 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Mock', persona: 'stub' }) as { id: string };
  await host.dispatch(IPC_CHANNELS.agentBindModel, {
    agentId: a1.id, providerId: added.providerId, model: 'gpt-4o-mini',
  });
  const bindings = await host.dispatch(IPC_CHANNELS.agentBindings, undefined) as { bindings: Record<string, unknown> };
  assert.ok(bindings.bindings[a1.id]);
  assert.equal(bindings.bindings[a2.id], undefined);

  // 6. run a round: both agents speak, only the bound one hits the network
  const g = await host.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'Mixed room', agentIds: [a1.id, a2.id],
  }) as { id: string };
  const round = await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'e2e-model-1', body: 'Say something',
  }) as { messages: { body: string; author: { kind: string; agentId?: string } }[]; reason: string };

  assert.equal(round.reason, 'completed');
  const agentMessages = round.messages.filter((m) => m.author.kind === 'agent');
  assert.equal(agentMessages.length, 2);
  const real = agentMessages.find((m) => m.body === 'real model answer');
  assert.ok(real, 'the bound agent produced the provider answer');
  const mock = agentMessages.find((m) => m.body.includes('reply #'));
  assert.ok(mock, 'the unbound agent still used the offline mock');

  assert.equal(fake.calls(), 2, 'probe + one real turn = two HTTP calls');

  // 7. the model's own token usage and cost must be attached to its message,
  //    independent of the mock agent's synthetic numbers.
  const realMessage = round.messages.find((m) => m.body === 'real model answer') as
    | { usage?: { tokensIn: number; tokensOut: number; cost: number } }
    | undefined;
  assert.ok(realMessage?.usage, 'the model message carries usage');
  assert.equal(realMessage.usage.tokensIn, 400, 'input tokens came from the provider');
  assert.equal(realMessage.usage.tokensOut, 100);
  // 400 in @ $0.15/M + 100 out @ $0.60/M = 0.00012
  assert.ok(Math.abs(realMessage.usage.cost - 0.00012) < 1e-9, `cost was ${realMessage.usage.cost}`);

  // The ledger total must include it (plus the mock agent's own synthetic usage).
  const usage = await host.dispatch(IPC_CHANNELS.usageSummary, undefined) as {
    total: { tokensIn: number; tokensOut: number; cost: number };
  };
  assert.ok(usage.total.tokensIn >= 400, 'provider tokens are in the ledger');
  assert.ok(usage.total.cost >= 0.00012, 'provider cost is in the ledger');

  host.close();
  await fake.close();
  cleanup();
});

test('e2e: provider config and bindings survive a restart, keys do not', async () => {
  const fake = await fakeOpenAi(['after restart']);
  const { path, cleanup } = tempDb();

  const h1 = new AppHost({ dbPath: path });
  await h1.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-test-key' });
  const p = await h1.dispatch(IPC_CHANNELS.providerAdd, {
    label: 'Fake', protocol: 'openai-chat', baseUrl: fake.url, credentialRef: 'default', local: true,
  }) as { providerId: string };
  await h1.dispatch(IPC_CHANNELS.modelAdd, { providerId: p.providerId, model: 'gpt-4o-mini' });
  const a = await h1.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Real', persona: 'x' }) as { id: string };
  await h1.dispatch(IPC_CHANNELS.agentBindModel, {
    agentId: a.id, providerId: p.providerId, model: 'gpt-4o-mini',
  });
  h1.close();

  // A fresh process: configuration is restored, the secret is gone by design.
  const h2 = new AppHost({ dbPath: path });
  h2.restore();
  const providers = await h2.dispatch(IPC_CHANNELS.providerList, undefined) as {
    providers: { label: string; hasCredential: boolean }[];
  };
  assert.equal(providers.providers.length, 1);
  assert.equal(providers.providers[0]?.label, 'Fake');
  assert.equal(providers.providers[0]?.hasCredential, false, 'no key on disk, as designed');

  const bindings = await h2.dispatch(IPC_CHANNELS.agentBindings, undefined) as { bindings: Record<string, unknown> };
  assert.ok(bindings.bindings[a.id], 'binding is restored');

  // With no key the call must fail closed with a clear code, not hang or send.
  assert.equal((await h2.dispatch(IPC_CHANNELS.credentialStatus, undefined) as { refs: string[] }).refs.length, 0);
  const before = fake.calls();
  const g = await h2.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'T', agentIds: [a.id, 'ghost'],
  }) as { id: string };
  const round = await h2.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'no-key', body: 'hi',
  }) as { reason: string };
  assert.equal(round.reason, 'adapter-blocked', 'a missing key blocks the turn rather than sending');
  assert.equal(fake.calls(), before, 'nothing was sent to the provider without a key');

  h2.close();
  await fake.close();
  cleanup();
});

test('e2e: an invalid key surfaces as an auth failure the UI can explain', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as AddressInfo;

  const { path, cleanup } = tempDb();
  const host = new AppHost({ dbPath: path });
  await host.dispatch(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-wrong' });
  const p = await host.dispatch(IPC_CHANNELS.providerAdd, {
    label: 'Strict', protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    credentialRef: 'default', local: true,
  }) as { providerId: string };
  await host.dispatch(IPC_CHANNELS.modelAdd, { providerId: p.providerId, model: 'gpt-4o-mini' });
  const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'x' }) as { id: string };
  await host.dispatch(IPC_CHANNELS.agentBindModel, { agentId: a.id, providerId: p.providerId, model: 'gpt-4o-mini' });

  const probe = await host.dispatch(IPC_CHANNELS.providerTest, {
    providerId: p.providerId, model: 'gpt-4o-mini',
  }) as { ok: boolean; detail: string };
  assert.equal(probe.ok, false);
  assert.match(probe.detail, /auth/);

  // A failing turn must not crash the round: it ends as adapter-blocked.
  const g = await host.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'T', agentIds: [a.id, 'x2'],
  }) as { id: string };
  const round = await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId: g.id, eventId: 'e', body: 'hi',
  }) as { reason: string };
  assert.equal(round.reason, 'adapter-blocked');

  host.close();
  await new Promise<void>((r) => server.close(() => r()));
  cleanup();
});
