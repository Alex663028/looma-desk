import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import type { Agent, Group } from '../src/contracts/domain.ts';

function modelHost(fetchImpl: typeof fetch): AppHost {
  return new AppHost({ fetchImpl });
}

async function createAgents(host: AppHost): Promise<Agent[]> {
  return [
    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }),
    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }),
  ] as Agent[];
}

async function bindAll(host: AppHost, agents: Agent[], providerId: string, model: string): Promise<void> {
  for (const agent of agents) {
    await host.dispatch(IPC_CHANNELS.agentBindModel, {
      agentId: agent.id, providerId, model,
    });
  }
}

async function twoAgentGroup(host: AppHost, agents: Agent[], maxCost: number): Promise<Group> {
  return host.engine.createGroup({
    title: 'Pricing',
    agentIds: agents.map((agent) => agent.id),
    budget: { maxTokens: null, maxCost, maxTurns: null, timeoutMs: null },
  });
}

test('pricing: an unknown local model is free and can run under a cost cap', async () => {
  let calls = 0;
  const host = modelHost((async () => {
    calls += 1;
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'local answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  try {
    const created = await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Ollama', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', local: true,
    }) as { providerId: string };
    await host.dispatch(IPC_CHANNELS.modelAdd, {
      providerId: created.providerId, model: 'unlisted-local-model',
    });
    const agents = await createAgents(host);
    await bindAll(host, agents, created.providerId, 'unlisted-local-model');

    const group = await twoAgentGroup(host, agents, 0.0001);
    const result = await host.engine.runRound(group.id, {
      eventId: 'local', author: { kind: 'human' }, body: 'hello', mentions: [],
    });

    assert.equal(result.stopReason, 'completed');
    assert.equal(result.turns, 2);
    assert.equal(calls, 2, 'both local turns were allowed to reach the provider');
    assert.equal(host.ledger.usageOf(group.id).cost, 0);
    assert.equal(host.ledger.usageOf(group.id).costEstimated, true);
    assert.match(host.registry.describe(host.registry.getModel(created.providerId, 'unlisted-local-model')), /free \(local\)/);
  } finally {
    host.close();
  }
});

test('pricing: an unknown hosted model remains fail-closed under a cost cap', async () => {
  let calls = 0;
  const host = modelHost((async () => {
    calls += 1;
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'must not be called' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }), { status: 200 });
  }) as typeof fetch);
  try {
    const created = await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Hosted', protocol: 'openai-chat', baseUrl: 'https://provider.test/v1', local: false,
    }) as { providerId: string };
    await host.dispatch(IPC_CHANNELS.modelAdd, {
      providerId: created.providerId, model: 'unlisted-hosted-model',
    });
    const agents = await createAgents(host);
    await bindAll(host, agents, created.providerId, 'unlisted-hosted-model');

    const group = await twoAgentGroup(host, agents, 1);
    const result = await host.engine.runRound(group.id, {
      eventId: 'hosted', author: { kind: 'human' }, body: 'hello', mentions: [],
    });

    assert.equal(result.stopReason, 'budget');
    assert.equal(result.turns, 0);
    assert.equal(calls, 0, 'an unbounded paid request must not be treated as free');
    assert.equal(host.ledger.isHardStopped(group.id), true);
    assert.match(host.registry.describe(host.registry.getModel(created.providerId, 'unlisted-hosted-model')), /price unknown/);
  } finally {
    host.close();
  }
});

test('registry: removing and re-adding a provider cannot reuse another provider id', () => {
  const registry = new ModelRegistry(() => 1000);
  const first = registry.addProvider({
    label: 'First', protocol: 'openai-chat', baseUrl: 'https://first.test/v1',
  });
  const second = registry.addProvider({
    label: 'Second', protocol: 'openai-chat', baseUrl: 'https://second.test/v1',
  });
  assert.notEqual(first.id, second.id);

  assert.equal(registry.removeProvider(first.id), true);
  const third = registry.addProvider({
    label: 'Third', protocol: 'openai-chat', baseUrl: 'https://third.test/v1',
  });

  assert.notEqual(third.id, second.id, 'the surviving provider must keep its identity');
  assert.equal(registry.getProvider(second.id).label, 'Second');
  assert.equal(registry.getProvider(third.id).label, 'Third');
});

// Regression (H2): after restore() the sequence must be re-seeded from the
// restored ids, otherwise the first provider added on a fresh instance reuses
// the id of a provider that survived and silently replaces it.
//
// The restored instance shares the SAME clock as the original: the id only
// differs by its sequence segment, which is exactly the invariant being guarded.
// (A different clock would let the timestamp segment alone avoid the collision
// and the test would pass even without the fix.)
test('registry: restore re-seeds the id sequence so a new provider cannot replace a restored one', () => {
  const clock = () => 1000;
  const registry = new ModelRegistry(clock);
  const first = registry.addProvider({
    label: 'First', protocol: 'openai-chat', baseUrl: 'https://first.test/v1',
  });
  const second = registry.addProvider({
    label: 'Second', protocol: 'openai-chat', baseUrl: 'https://second.test/v1',
  });
  const exported = registry.export();

  const restored = new ModelRegistry(clock);
  restored.restore(exported);
  const third = restored.addProvider({
    label: 'Third', protocol: 'openai-chat', baseUrl: 'https://third.test/v1',
  });

  assert.notEqual(third.id, first.id, 'a restored provider must keep its identity');
  assert.notEqual(third.id, second.id, 'a restored provider must keep its identity');
  assert.equal(restored.getProvider(first.id).label, 'First');
  assert.equal(restored.getProvider(second.id).label, 'Second');
  assert.equal(restored.getProvider(third.id).label, 'Third');
});
