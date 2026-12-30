import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectNextSpeaker } from '../src/core/conversation/turn-policy.ts';

const policy = { kind: 'round-robin' as const, maxTurnsPerRound: 10, maxRelayDepth: 0, hostAgentId: null };
test('round-robin speaks once per member even with stale maxTurns 10', () => {
  const members = [{ agentId: 'a', role: 'member' as const, joinedAt: 0 }];
  assert.equal(selectNextSpeaker({ policy, members, turnIndex: 0, mentions: [], lastSpeakerId: null, relayDepth: 0 }), 'a');
  assert.equal(selectNextSpeaker({ policy, members, turnIndex: 1, mentions: [], lastSpeakerId: 'a', relayDepth: 0 }), null);
});

import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
test('adding an API model auto-binds unbound Hermes (no silent mock, streaming path)', async () => {
  const h = new AppHost({});
  h.restore();
  const agent = h.roster.list()[0]!;
  assert.equal(h.bindings.has(agent.id), false);
  const p = await h.dispatch(IPC_CHANNELS.providerAdd, { label: 'Test', protocol: 'openai-chat', baseUrl: 'https://example.com/v1' }) as { providerId: string };
  const r = await h.dispatch(IPC_CHANNELS.modelAdd, { providerId: p.providerId, model: 'm1' }) as unknown as { autoBound: string[] };
  assert.deepEqual(r.autoBound, [agent.id]);
  assert.equal(h.bindings.get(agent.id)?.model, 'm1');
  h.close();
});
