// Regression coverage for the 2026-12-20 repair pass: connections that were
// previously only tested as isolated libraries now run through their real caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { AgentAdapter, AgentInvocation, AgentReply } from '../src/core/adapters/agent-adapter.ts';
import { GroupEngine } from '../src/core/conversation/group-engine.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import { ModelAgentAdapter } from '../src/core/models/model-adapter.ts';
import { TriggerStore } from '../src/core/triggers/trigger-store.ts';
import { AuditLog } from '../src/core/remote/audit-log.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import { buildPairingOffer, pairingOfferUrl } from '../src/host/secure-gateway.ts';
import { readPairingOffer } from '../src/renderer/mobile/pairing-offer.ts';

const usage = { tokensIn: 2, tokensOut: 2, cost: 0, costEstimated: true };

class CaptureAdapter implements AgentAdapter {
  id = 'capture';
  seen: AgentInvocation[] = [];
  capabilities(): string[] { return ['chat']; }
  async invoke(request: AgentInvocation): Promise<AgentReply> {
    this.seen.push({ ...request });
    return { body: 'captured', usage, blocked: false };
  }
  cancel(): void {}
}

test('skills: a bound skill reaches the next real host round and survives restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-skills-host-'));
  const dbPath = join(dir, 'state.sqlite');
  const adapter = new CaptureAdapter();
  const host = new AppHost({ dbPath, adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const doc = '---\nname: alpha\ndescription: test skill\nversion: 1.0.0\nscope: agent\nlicense: MIT\n---\nAlways answer ALPHA.';
    const skill = await host.dispatch(IPC_CHANNELS.skillInstall, { document: doc, source: 'test' }) as { id: string };
    await host.dispatch(IPC_CHANNELS.skillBind, { scope: 'agent', ownerId: a.id, skillId: skill.id });
    await host.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'skills-1', body: 'go' });
    assert.ok(adapter.seen.find((request) => request.agentId === a.id)?.skills.some((text) => text.includes('ALPHA')));
    assert.equal(adapter.seen.find((request) => request.agentId === b.id)?.skills.length, 0);
    host.save();
    host.close();

    const reopenedAdapter = new CaptureAdapter();
    const reopened = new AppHost({ dbPath, adapter: reopenedAdapter });
    reopened.restore();
    await reopened.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'skills-2', body: 'again' });
    assert.ok(reopenedAdapter.seen.find((request) => request.agentId === a.id)?.skills.some((text) => text.includes('ALPHA')));
    reopened.close();
  } finally {
    try { host.close(); } catch { /* already closed by the success path */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('budget: an unknown-priced fallback blocks the turn before any provider call', async () => {
  let calls = 0;
  const host = new AppHost({
    fetchImpl: (async () => {
      calls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  try {
    const primary = await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Local', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', local: true,
    }) as { providerId: string };
    const backup = await host.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'Paid unknown', protocol: 'openai-chat', baseUrl: 'https://example.test/v1', local: false,
    }) as { providerId: string };
    host.registry.addModel({ providerId: primary.providerId, model: 'free-local', overridePrice: { input: 0, output: 0 } });
    host.registry.addModel({ providerId: backup.providerId, model: 'mystery-paid' });
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    await host.dispatch(IPC_CHANNELS.agentBindModel, { agentId: a.id, providerId: primary.providerId, model: 'free-local' });
    await host.dispatch(IPC_CHANNELS.agentBindFallback, { agentId: a.id, providerId: backup.providerId, model: 'mystery-paid' });
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, {
      title: 'Cap', agentIds: [a.id, b.id], budget: { maxCost: 0.01 },
    }) as { id: string };
    const result = await host.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'cap-1', body: 'go',
    }) as { reason: string; messages: { author: { kind: string } }[] };
    assert.equal(result.reason, 'budget');
    assert.equal(calls, 0, 'neither the free primary nor the unknown fallback was called');
    assert.equal(result.messages.filter((message) => message.author.kind === 'agent').length, 0);
  } finally {
    host.close();
  }
});

test('roster and groups: edit/duplicate/archive/remove and policy/context update go through the host', async () => {
  const host = new AppHost();
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'one' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: 'two' }) as { id: string };
    const edited = await host.dispatch(IPC_CHANNELS.agentUpdate, {
      agentId: a.id, displayName: 'Alpha', persona: 'changed',
    }) as { displayName: string; persona: string };
    assert.equal(edited.displayName, 'Alpha');
    assert.equal(edited.persona, 'changed');
    const copy = await host.dispatch(IPC_CHANNELS.agentDuplicate, { agentId: a.id }) as { id: string; displayName: string };
    assert.notEqual(copy.id, a.id);
    assert.match(copy.displayName, /copy/);
    const archived = await host.dispatch(IPC_CHANNELS.agentArchive, { agentId: copy.id }) as { state: string };
    assert.equal(archived.state, 'archived');
    assert.equal((await host.dispatch(IPC_CHANNELS.agentRemove, { agentId: copy.id }) as { removed: boolean }).removed, true);

    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    const updated = await host.dispatch(IPC_CHANNELS.groupUpdate, {
      groupId: group.id,
      turnPolicy: { kind: 'relay', maxTurnsPerRound: 3, maxRelayDepth: 2 },
      contextWindow: 'recent',
      recentLimit: 7,
    }) as { turnPolicy: { kind: string; maxRelayDepth: number }; contextWindow: string; recentLimit: number };
    assert.equal(updated.turnPolicy.kind, 'relay');
    assert.equal(updated.turnPolicy.maxRelayDepth, 2);
    assert.equal(updated.contextWindow, 'recent');
    assert.equal(updated.recentLimit, 7);
  } finally {
    host.close();
  }
});

test('trigger: a future interval slot survives restore unchanged', () => {
  const store = new TriggerStore({ clock: () => 1_000 });
  const created = store.create({ groupId: 'g', prompt: 'check', kind: 'interval', intervalMs: 60_000 }).trigger;
  store.restore([{ ...created, nextRunAt: 60_000 }], 30_000);
  assert.equal(store.require(created.id).nextRunAt, 60_000, 'restart must not add a second full period');
  store.restore([{ ...created, nextRunAt: 20_000 }], 30_000);
  assert.equal(store.require(created.id).nextRunAt, 80_000, 'a missed slot still skips the past without a replay storm');
});

test('host: restore twice does not duplicate the timeline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-restore-'));
  const dbPath = join(dir, 'state.sqlite');
  const host = new AppHost({ dbPath });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
    await host.dispatch(IPC_CHANNELS.groupRunRound, { groupId: group.id, eventId: 'restore-1', body: 'go' });
    host.save();
    const before = host.engine.history(group.id).length;
    host.restore();
    host.restore();
    assert.equal(host.engine.history(group.id).length, before);
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model: a tool call runs and the model receives the result on the next round', async () => {
  const registry = new ModelRegistry();
  const provider = registry.addProvider({
    label: 'P', protocol: 'openai-chat', baseUrl: 'https://example.test/v1', local: false,
  });
  registry.addModel({ providerId: provider.id, model: 'm', overridePrice: { input: 1, output: 2 } });
  let round = 0;
  const requests: unknown[] = [];
  const client = {
    async chat(_provider: unknown, request: { messages: unknown[] }) {
      requests.push(request.messages);
      round += 1;
      if (round === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'tc1', name: 'mcp_test_echo', arguments: '{"text":"hi"}' }],
          usage: { tokensIn: 10, tokensOut: 2, cost: 0.000014, costEstimated: true },
          finishReason: 'tool_calls', model: 'm',
        };
      }
      return {
        text: 'final answer',
        usage: { tokensIn: 20, tokensOut: 4, cost: 0.000028, costEstimated: true },
        finishReason: 'stop', model: 'm',
      };
    },
  };
  const called: string[] = [];
  const adapter = new ModelAgentAdapter({
    registry,
    client: client as never,
    modelFor: () => ({ providerId: provider.id, model: 'm' }),
    toolsFor: () => [{ name: 'mcp_test_echo', description: 'echo', inputSchema: { type: 'object' } }],
    callTool: async (_agentId, call) => {
      called.push(call.name);
      return { text: 'echo:hi', isError: false };
    },
  });
  const reply = await adapter.invoke({
    agentId: 'a', groupId: 'g', prompt: 'go', context: '', skills: [], memories: [], remainingTokens: null,
  });
  assert.equal(reply.body, 'final answer');
  assert.deepEqual(called, ['mcp_test_echo']);
  assert.equal(requests.length, 2);
  assert.equal(reply.usage.tokensIn, 30);
  assert.equal(reply.usage.tokensOut, 6);
});

test('audit: a request-controlled channel target is bounded before it enters the log', () => {
  const log = new AuditLog(() => 1);
  const row = log.append({
    deviceId: 'dev', capability: 'group.read', target: 'x'.repeat(200_000), outcome: 'denied', detail: 'denied',
  });
  assert.equal(row.target.length, 160);
  assert.equal(log.export()[0]?.target.length, 160);
});

test('pairing: the scannable URL carries a verifiable out-of-band server pin and code', async () => {
  const identity = generateIdentity(() => 1);
  const offer = buildPairingOffer({
    url: 'https://192.168.1.5:4311',
    fingerprint: identity.fingerprint,
    serverKey: identity.publicKey,
    code: 'ABCDEFGH',
    expiresAt: 100_000,
  });
  const scanUrl = pairingOfferUrl('https://192.168.1.5:4311', offer);
  const parsed = await readPairingOffer(new URL(scanUrl).hash, 'https://192.168.1.5:4311', 50_000);
  assert.equal(parsed?.serverKey, identity.publicKey);
  assert.equal(parsed?.fingerprint, identity.fingerprint);
  assert.equal(parsed?.code, 'ABCDEFGH');
  await assert.rejects(
    () => readPairingOffer(new URL(scanUrl).hash, 'https://evil.example', 50_000),
    /different origin/,
  );
});
