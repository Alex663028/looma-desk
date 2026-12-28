// Regression tests for the 2026-12-20 defect pass.
//
// Two classes of defect are covered here:
//   1. logic bugs that silently changed behaviour (a dropped turn policy, a host
//      policy that rejected its own default, a string stored as `enabled`, a message
//      with no body, probe latency measured on the wrong clock);
//   2. boundary gaps where a malformed JSON field reached a domain constructor that
//      calls `.trim()` and surfaced as a 500 instead of a 400 naming the field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { ChannelPayloadError } from '../src/host/channel-policy.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { Group } from '../src/contracts/domain.ts';
import { GroupEngine, GroupEngineError } from '../src/core/conversation/group-engine.ts';
import { assertPolicy, selectNextSpeaker } from '../src/core/conversation/turn-policy.ts';
import { TriggerStore, TriggerError } from '../src/core/triggers/trigger-store.ts';
import {
  CredentialError, MemoryCredentialStore, PersistentCredentialStore,
} from '../src/core/models/credentials.ts';
import { ModelRegistry, RegistryError } from '../src/core/models/registry.ts';
import { ChatClient, probeProvider } from '../src/core/models/chat-client.ts';
import { WorktreeManager, WorktreeError } from '../src/core/agents/worktree-manager.ts';
import { parseSkillDocument, SkillDocumentError } from '../src/core/capabilities/skill-parser.ts';

function mockEngine(): GroupEngine {
  return new GroupEngine({
    clock: () => 1000,
    adapter: {
      id: 'mock',
      capabilities: () => ['chat'],
      cancel: () => {},
      invoke: async () => ({
        body: 'ok',
        usage: { tokensIn: 1, tokensOut: 1, cost: 0, costEstimated: true },
        blocked: false,
      }),
    },
  });
}

async function createAgents(host: AppHost, names: string[]): Promise<{ id: string }[]> {
  const out: { id: string }[] = [];
  for (const name of names) {
    out.push(await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: name, persona: '' }) as { id: string });
  }
  return out;
}

// --- group creation: the policy/budget the caller sends must take effect --------

test('groups: createGroup forwards turnPolicy, budget, contextWindow and recentLimit', async () => {
  const h = new AppHost();
  try {
    const [a, b] = await createAgents(h, ['A', 'B']);
    const g = await h.dispatch(IPC_CHANNELS.groupCreate, {
      title: 'Hosted',
      agentIds: [a!.id, b!.id],
      turnPolicy: { kind: 'host', maxTurnsPerRound: 2, maxRelayDepth: 1 },
      budget: { maxTokens: 5000 },
      contextWindow: 'recent',
      recentLimit: 5,
    }) as Group;
    assert.equal(g.turnPolicy.kind, 'host', 'the policy must not be dropped by the handler');
    assert.equal(g.turnPolicy.hostAgentId, a!.id, 'a host policy with no named host defaults to the first member');
    assert.equal(g.members[0]?.role, 'host');
    assert.equal(g.budget.maxTokens, 5000);
    assert.equal(g.contextWindow, 'recent');
    assert.equal(g.recentLimit, 5);
  } finally { h.close(); }
});

test('groups: a host policy with no hostAgentId defaults to the first member', () => {
  const engine = mockEngine();
  const g = engine.createGroup({ title: 'Hosted', agentIds: ['a1', 'a2'], turnPolicy: { kind: 'host' } });
  assert.equal(g.turnPolicy.kind, 'host');
  assert.equal(g.turnPolicy.hostAgentId, 'a1');
  assert.equal(g.members[0]?.role, 'host');
  assert.equal(g.members[1]?.role, 'member');
});

test('groups: a named host is kept, and a relay policy is accepted', () => {
  const engine = mockEngine();
  const hosted = engine.createGroup({
    title: 'Named', agentIds: ['a1', 'a2'], turnPolicy: { kind: 'host', hostAgentId: 'a2' },
  });
  assert.equal(hosted.turnPolicy.hostAgentId, 'a2');
  const relayed = engine.createGroup({
    title: 'Relay', agentIds: ['a1', 'a2'], turnPolicy: { kind: 'relay', maxRelayDepth: 2 },
  });
  assert.equal(relayed.turnPolicy.kind, 'relay');
  assert.equal(relayed.turnPolicy.maxRelayDepth, 2);
});

test('groups: a malformed policy or context window is a GroupEngineError, not a silent default', () => {
  const engine = mockEngine();
  const base = { title: 'Bad', agentIds: ['a1', 'a2'] };
  assert.throws(() => engine.createGroup({ ...base, turnPolicy: { kind: 'nonsense' as never } }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, turnPolicy: { maxTurnsPerRound: 1.5 } }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, turnPolicy: { maxTurnsPerRound: 0 } }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, turnPolicy: { maxRelayDepth: -1 } }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, turnPolicy: 'host' as never }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, budget: 'free' as never }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, contextWindow: 'everything' as never }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, recentLimit: 0 }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, title: 7 as never }), GroupEngineError);
  assert.throws(() => engine.createGroup({ ...base, agentIds: 'a1,a2' as never }), GroupEngineError);
});

test('groups: a message with no event id or body is refused instead of stored as undefined', () => {
  const engine = mockEngine();
  const g = engine.createGroup({ title: 'Room', agentIds: ['a1', 'a2'] });
  assert.throws(() => engine.submit(g.id, { eventId: '', author: { kind: 'human' }, body: 'hi' }), GroupEngineError);
  assert.throws(() => engine.submit(g.id, { eventId: 'e1', author: { kind: 'human' }, body: undefined as never }), GroupEngineError);
  assert.equal(engine.history(g.id).length, 0);
  const first = engine.submit(g.id, { eventId: 'e1', author: { kind: 'human' }, body: 'one' });
  const again = engine.submit(g.id, { eventId: 'e1', author: { kind: 'human' }, body: 'one' });
  assert.equal(first.id, again.id, 'a real event id is still idempotent');
  assert.equal(engine.history(g.id).length, 1);
});

test('turn policy: host, relay and mention selection follow the configured policy', () => {
  const members = [
    { agentId: 'a1', joinedAt: 0, role: 'host' as const },
    { agentId: 'a2', joinedAt: 0, role: 'member' as const },
  ];
  const base = { members, lastSpeakerId: null, relayDepth: 0 };
  assert.equal(selectNextSpeaker({
    ...base, turnIndex: 0, mentions: [], policy: { kind: 'host', hostAgentId: 'a2', maxTurnsPerRound: 2, maxRelayDepth: 1 },
  }), 'a2');
  assert.equal(selectNextSpeaker({
    ...base, turnIndex: 1, mentions: [], policy: { kind: 'host', hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 1 },
  }), 'a1');
  assert.equal(selectNextSpeaker({
    ...base, turnIndex: 2, mentions: [], policy: { kind: 'host', hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 1 },
  }), null);
  const relayPolicy = { kind: 'relay' as const, hostAgentId: null, maxTurnsPerRound: 4, maxRelayDepth: 2 };
  assert.equal(selectNextSpeaker({ ...base, turnIndex: 0, mentions: [], policy: relayPolicy }), 'a1');
  assert.equal(selectNextSpeaker({
    ...base, lastSpeakerId: 'a1', turnIndex: 1, mentions: [], policy: relayPolicy,
  }), 'a2');
  assert.equal(selectNextSpeaker({
    ...base, lastSpeakerId: 'a2', relayDepth: 2, turnIndex: 2, mentions: [], policy: relayPolicy,
  }), null);
  assert.equal(selectNextSpeaker({
    ...base, turnIndex: 0, mentions: [], policy: { kind: 'unknown' as never, hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 1 },
  }), null);
});

test('turn policy: assertPolicy rejects unknown kinds and non-integer limits', () => {
  assert.throws(() => assertPolicy({ kind: 'nope' as never, hostAgentId: null, maxTurnsPerRound: 1, maxRelayDepth: 0 }));
  assert.throws(() => assertPolicy({ kind: 'round-robin', hostAgentId: null, maxTurnsPerRound: Number.NaN, maxRelayDepth: 0 }));
  assert.throws(() => assertPolicy({ kind: 'round-robin', hostAgentId: null, maxTurnsPerRound: 1, maxRelayDepth: 1.5 }));
  assert.throws(() => assertPolicy({ kind: 'host', hostAgentId: '', maxTurnsPerRound: 1, maxRelayDepth: 0 }));
});

// --- triggers: enabled must be a boolean ---------------------------------------

test('triggers: a non-boolean enabled value is rejected and leaves the trigger untouched', () => {
  const store = new TriggerStore({ clock: () => 1000 });
  const created = store.create({ groupId: 'g1', prompt: 'ping', kind: 'interval', intervalMs: 60_000 });
  assert.throws(() => store.update(created.trigger.id, { enabled: 'no' as unknown as boolean }), TriggerError);
  assert.equal(store.require(created.trigger.id).enabled, true);
  assert.throws(
    () => store.create({ groupId: 'g1', prompt: 5 as unknown as string, kind: 'interval', intervalMs: 60_000 }),
    TriggerError,
  );
  assert.throws(() => store.update(created.trigger.id, { prompt: 5 as unknown as string }), TriggerError);
  assert.throws(() => store.create({
    groupId: 7 as unknown as string, prompt: 'x', kind: 'interval', intervalMs: 60_000,
  }), TriggerError);
});

test('triggers: the handler rejects a mistyped field with a displayable payload error', async () => {
  const h = new AppHost();
  try {
    const [a, b] = await createAgents(h, ['A', 'B']);
    const g = await h.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a!.id, b!.id] }) as Group;
    const created = await h.dispatch(IPC_CHANNELS.triggerCreate, {
      groupId: g.id, prompt: 'ping', kind: 'interval', intervalMs: 60_000,
    }) as { trigger: { id: string; enabled: boolean } };
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.triggerUpdate, { triggerId: created.trigger.id, enabled: 'no' } as never),
      (e: unknown) => e instanceof ChannelPayloadError && /"enabled" must be true or false/.test(e.message),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.triggerCreate, { groupId: g.id, prompt: 5, kind: 'interval', intervalMs: 60_000 } as never),
      (e: unknown) => e instanceof ChannelPayloadError && /"prompt"/.test(e.message),
    );
    assert.equal(h.triggers.get(created.trigger.id)?.enabled, true);
  } finally { h.close(); }
});

// --- probe: latency follows the client clock -----------------------------------

test('probe: latency is measured on the client clock, not wall time', async () => {
  let now = 5000;
  const client = new ChatClient({
    credentials: new MemoryCredentialStore(),
    clock: () => now,
    fetchImpl: async () => {
      now += 42;
      return new Response(JSON.stringify({
        model: 'm',
        choices: [{ message: { content: 'pong' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const provider = {
    id: 'p', label: 'P', protocol: 'openai-chat' as const, baseUrl: 'https://api.example.com/v1',
    credentialRef: null, headers: {}, timeoutMs: 5000, local: false, createdAt: 0,
  };
  const r = await probeProvider(client, provider, 'm');
  assert.equal(r.ok, true);
  assert.equal(r.latencyMs, 42, 'the fake clock advanced 42ms; wall time would give another number');
  assert.match(r.detail, /answered in 42ms/);
});

test('probe: a frozen clock reports zero latency instead of wall time', async () => {
  const client = new ChatClient({
    credentials: new MemoryCredentialStore(),
    clock: () => 1234,
    fetchImpl: async () => new Response(JSON.stringify({
      model: 'm',
      choices: [{ message: { content: 'pong' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const provider = {
    id: 'p', label: 'P', protocol: 'openai-chat' as const, baseUrl: 'https://api.example.com/v1',
    credentialRef: null, headers: {}, timeoutMs: 5000, local: false, createdAt: 0,
  };
  const r = await probeProvider(client, provider, 'm');
  assert.equal(r.latencyMs, 0);
});

// --- domain validation on the fields that used to throw TypeError -------------

test('credentials: both stores reject a missing ref or a non-string secret', () => {
  const mem = new MemoryCredentialStore();
  assert.throws(() => mem.set('', 's'), CredentialError);
  assert.throws(() => mem.set('k', 5 as unknown as string), CredentialError);
  assert.equal(mem.list().length, 0);

  const writes: Record<string, string>[] = [];
  const persistent = new PersistentCredentialStore(() => ({}), (all) => { writes.push(all); });
  assert.throws(() => persistent.set(undefined as unknown as string, 's'), CredentialError);
  assert.throws(() => persistent.set('k', undefined as unknown as string), CredentialError);
  assert.equal(writes.length, 0);
});

test('registry: addProvider and addModel reject non-string fields with a domain error', () => {
  const r = new ModelRegistry(() => 1000);
  assert.throws(
    () => r.addProvider({ label: 5 as unknown as string, protocol: 'openai-chat', baseUrl: 'https://api.example.com/v1' }),
    RegistryError,
  );
  const p = r.addProvider({ label: 'P', protocol: 'openai-chat', baseUrl: 'https://api.example.com/v1' });
  assert.throws(() => r.addModel({ providerId: p.id, model: undefined as unknown as string }), RegistryError);
});

test('worktrees: a non-string base ref is a WorktreeError before any git command runs', async () => {
  const manager = new WorktreeManager({
    root: tmpdir(),
    runner: { run: async () => ({ code: 0, stdout: '', stderr: '', notFound: false }) },
  });
  await assert.rejects(
    () => manager.create({ agentId: 'a1', repoPath: join(tmpdir(), 'repo'), baseRef: 5 as unknown as string }),
    WorktreeError,
  );
});

test('skill parser: a non-string document is a document error, not a TypeError', () => {
  assert.throws(() => parseSkillDocument(5 as unknown as string), SkillDocumentError);
});

// --- host dispatch: mistyped fields are ChannelPayloadError, never TypeError ---

test('host: malformed fields on mutating channels are rejected with ChannelPayloadError', async () => {
  const h = new AppHost();
  try {
    const [a] = await createAgents(h, ['A']);
    const provider = await h.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'P', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1',
    }) as { providerId: string };
    const isPayload = (field: string) => (e: unknown): boolean =>
      e instanceof ChannelPayloadError && e.message.includes(`"${field}"`);

    await assert.rejects(() => h.dispatch(IPC_CHANNELS.agentCreate, { persona: 'p' } as never), isPayload('displayName'));
    await assert.rejects(() => h.dispatch(IPC_CHANNELS.groupCreate, { agentIds: [a!.id, 'x'] } as never), isPayload('title'));
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.groupCreate, { title: 'g', agentIds: 'a1,a2' } as never),
      isPayload('agentIds'),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.groupCreate, { title: 'g', agentIds: [a!.id, 'x'], turnPolicy: 'host' } as never),
      isPayload('turnPolicy'),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.providerAdd, { label: 5, protocol: 'openai-chat', baseUrl: 'https://api.example.com/v1' } as never),
      isPayload('label'),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.modelAdd, { providerId: provider.providerId } as never),
      isPayload('model'),
    );
    await assert.rejects(() => h.dispatch(IPC_CHANNELS.credentialSet, { ref: 'k' } as never), isPayload('secret'));
    await assert.rejects(() => h.dispatch(IPC_CHANNELS.credentialSet, { secret: 's' } as never), isPayload('ref'));
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.credentialSet, { ref: 'k', secret: 9 } as never),
      isPayload('secret'),
    );
    await assert.rejects(() => h.dispatch(IPC_CHANNELS.toolchainSetDirs, { dirs: 'C:/node' } as never), isPayload('dirs'));
    await assert.rejects(() => h.dispatch(IPC_CHANNELS.toolchainSetDirs, { dirs: [1, 2] } as never), isPayload('dirs'));
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.worktreeCreate, { agentId: a!.id, repoPath: 'C:/x', baseRef: 5 } as never),
      isPayload('baseRef'),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.skillInstall, { document: 5, source: 'x' } as never),
      isPayload('document'),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.remotePair, { code: 5, label: 'x' } as never),
      isPayload('code'),
    );
    assert.equal(h.credentials.list().length, 0, 'no partial credential write');
  } finally { h.close(); }
});

test('host: groupSubmit and groupRunRound refuse a missing body or event id', async () => {
  const h = new AppHost();
  try {
    const [a, b] = await createAgents(h, ['A', 'B']);
    const g = await h.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a!.id, b!.id] }) as Group;
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.groupSubmit, { groupId: g.id, eventId: 'e1' } as never),
      (e: unknown) => e instanceof ChannelPayloadError && /"body"/.test(e.message),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.groupSubmit, { groupId: g.id, body: 'hello' } as never),
      (e: unknown) => e instanceof ChannelPayloadError && /"eventId"/.test(e.message),
    );
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.groupRunRound, { groupId: g.id, eventId: 'e2' } as never),
      (e: unknown) => e instanceof ChannelPayloadError && /"body"/.test(e.message),
    );
    assert.equal(h.engine.history(g.id).length, 0, 'no half-formed message was stored');
  } finally { h.close(); }
});

test('host: model binding refuses an unknown agent or a half-specified target', async () => {
  const h = new AppHost();
  try {
    const provider = await h.dispatch(IPC_CHANNELS.providerAdd, {
      label: 'P', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1',
    }) as { providerId: string };
    await h.dispatch(IPC_CHANNELS.modelAdd, { providerId: provider.providerId, model: 'm1' });
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.agentBindModel, { agentId: 'ghost', providerId: provider.providerId, model: 'm1' }),
      /Unknown agent/,
    );
    const [a] = await createAgents(h, ['A']);
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.agentBindModel, { agentId: a!.id, providerId: provider.providerId } as never),
      (e: unknown) => e instanceof ChannelPayloadError && /"providerId" and "model"/.test(e.message),
    );
    assert.equal(h.bindings.size, 0);
  } finally { h.close(); }
});

// --- local HTTP surface: a non-object body is a 400, not a 500 -----------------

test('web: /api/invoke with a non-object JSON body answers 400 bad-request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-input-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>x</body></html>');
  const host = new AppHost();
  const server = new WebServer(host, { staticDir, port: 0, localToken: 'TOKEN' });
  const addr = await server.start();
  try {
    for (const raw of ['null', '[1,2]', '"text"']) {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-looma-local-token': 'TOKEN' },
        body: raw,
      });
      assert.equal(res.status, 400, `body ${raw}`);
      const body = await res.json() as { code?: string };
      assert.equal(body.code, 'bad-request');
    }
  } finally {
    await server.stop();
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web: a mistyped field answers 400 with the field named, not a generic failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-input-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>x</body></html>');
  const host = new AppHost();
  const server = new WebServer(host, { staticDir, port: 0, localToken: 'TOKEN' });
  const addr = await server.start();
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': 'TOKEN' },
      body: JSON.stringify({
        channel: IPC_CHANNELS.providerAdd,
        payload: { label: 5, protocol: 'openai-chat', baseUrl: 'https://api.example.com/v1' },
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { code?: string; error?: string };
    assert.equal(body.code, 'bad-request');
    assert.match(body.error ?? '', /"label" must be a string/);
  } finally {
    await server.stop();
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
