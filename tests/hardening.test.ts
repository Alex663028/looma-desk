// Regression tests for the hardening pass of 2026-12-12.
//
// Each test names a defect that shipped in v0.5.0 and the behaviour that replaces
// it. They are grouped here because the defect they defend is the same one in
// different places: a capability that existed in code but had no caller, or a
// quantity that was reported under a name it did not mean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppHost, HostError } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { RemoteAccess } from '../src/core/remote/remote-access.ts';
import { ServerHandshake, MAX_PENDING_HANDSHAKES } from '../src/core/remote/handshake.ts';
import { generateIdentity } from '../src/core/remote/device-identity.ts';
import { lookupPrice } from '../src/core/models/pricing.ts';
import { ChatClient } from '../src/core/models/chat-client.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import { buildAgentMessages } from '../src/core/adapters/agent-request.ts';
import type { AgentAdapter, AgentReply } from '../src/core/adapters/agent-adapter.ts';
import type { AgentInstaller } from '../src/core/agents/agent-installer.ts';
import type { ProviderConfig } from '../src/core/models/types.ts';
import type { Message } from '../src/contracts/domain.ts';

// Fixed timestamps make the fixture metadata reproducible; each key is a real
// Ed25519 SPKI identity rather than a base64url-looking placeholder.
const KEYS = Array.from({ length: MAX_PENDING_HANDSHAKES + 1 }, () => generateIdentity(() => 0).publicKey);
const KEY = (n = 0): string => KEYS[n]!;

function remoteHarness() {
  let t = 1_000_000;
  const remote = new RemoteAccess({
    clock: () => t,
    pairingTtlMs: 60_000,
    sessionTtlMs: 30_000,
    codeFactory: () => 'CODE1234',
  });
  return { remote, advance: (ms: number) => { t += ms; } };
}

// --- pairing -----------------------------------------------------------------

test('host: a pairing without a usable device key is refused', () => {
  const { remote } = remoteHarness();
  remote.enable();
  remote.startPairing();
  // The desktop path used to write `key-<random>` as the public key, producing a
  // trusted record that could never complete a handshake while burning the code.
  const placeholder = remote.completePairing('CODE1234', 'phone', 'key-abc123');
  assert.equal(placeholder.ok, false);
  assert.match(placeholder.reason, /public key/i);
  assert.equal(remote.devices.list().length, 0, 'no ghost device is registered');

  const valid = remote.completePairing('CODE1234', 'phone', KEY(1));
  assert.equal(valid.ok, true);
});

test('host: a code dies after repeated failures instead of being ground down', () => {
  const { remote } = remoteHarness();
  remote.enable();
  remote.startPairing();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(remote.completePairing('WRONG', 'phone', KEY()).ok, false);
  }
  // Even the right code no longer works: the challenge was invalidated.
  assert.equal(remote.completePairing('CODE1234', 'phone', KEY()).ok, false);
  assert.equal(remote.devices.list().length, 0);
});

// --- the grant path that made "ask on the computer" true ----------------------

test('host: remote.devices lists paired devices and remote.grant unblocks sending', async () => {
  const h = new AppHost({ pairingCodeFactory: () => 'PAIR1234' });
  try {
    h.beginPairing();
    const paired = await h.dispatch(IPC_CHANNELS.remotePair, {
      code: 'PAIR1234', label: 'Pixel', publicKey: KEY(),
    }) as { deviceId: string };
    assert.ok(paired.deviceId);

    const list = await h.dispatch(IPC_CHANNELS.remoteDevices, undefined) as {
      devices: { id: string; label: string; grants: string[] }[];
    };
    assert.equal(list.devices.length, 1, 'the pane can finally show a device');
    assert.equal(list.devices[0]!.label, 'Pixel');
    assert.deepEqual(list.devices[0]!.grants, ['roster.read', 'group.read', 'artifact.read']);

    // Baseline is read-only.
    assert.equal(h.remote.authorize(paired.deviceId, 'group.send', 'g').decision.allowed, false);

    const grant = await h.dispatch(IPC_CHANNELS.remoteGrant, {
      deviceId: paired.deviceId, capability: 'group.send', ttlMs: 60_000, confirm: true,
    }) as { granted: boolean; expiresAt: number | null };
    assert.equal(grant.granted, true);
    assert.ok(grant.expiresAt && grant.expiresAt > h.clock());
    assert.equal(h.remote.authorize(paired.deviceId, 'group.send', 'g').decision.allowed, true);
  } finally {
    h.close();
  }
});

test('host: only the documented capability can be granted, and a grant is bounded', async () => {
  const h = new AppHost({ pairingCodeFactory: () => 'PAIR1234' });
  try {
    h.beginPairing();
    const { deviceId } = await h.dispatch(IPC_CHANNELS.remotePair, {
      code: 'PAIR1234', label: 'Pixel', publicKey: KEY(),
    }) as { deviceId: string };

    const forbidden = await h.dispatch(IPC_CHANNELS.remoteGrant, {
      deviceId, capability: 'input.control', ttlMs: 60_000, confirm: true,
    }) as { granted: boolean; reason: string };
    assert.equal(forbidden.granted, false);
    assert.match(forbidden.reason, /cannot be granted/i);

    const huge = await h.dispatch(IPC_CHANNELS.remoteGrant, {
      deviceId, capability: 'group.send', ttlMs: 365 * 24 * 60 * 60_000, confirm: true,
    }) as { granted: boolean; expiresAt: number };
    assert.equal(huge.granted, true);
    // Ceiling is one hour, not a year.
    assert.ok(huge.expiresAt - h.clock() <= 60 * 60_000);
  } finally {
    h.close();
  }
});

// --- unauthenticated handshake is bounded ------------------------------------

test('remote: pending handshakes are capped so an anonymous peer cannot grow them', () => {
  const handshake = new ServerHandshake(generateIdentity(), () => 1_000_000);
  for (let i = 0; i < MAX_PENDING_HANDSHAKES; i += 1) {
    handshake.acceptHello({ clientPublicKey: KEY(i), clientNonce: `nonce-${i}-0123456789` });
  }
  assert.throws(
    () => handshake.acceptHello({
      clientPublicKey: KEY(MAX_PENDING_HANDSHAKES),
      clientNonce: `nonce-${MAX_PENDING_HANDSHAKES}-0123456789`,
    }),
    /too many pending handshakes/,
  );
});

// --- cost accounting ---------------------------------------------------------

test('pricing: a dated model name matches the most specific entry', () => {
  // `startsWith` over insertion order matched "gpt-4o" first: about 16x the price.
  assert.deepEqual(lookupPrice('gpt-4o-mini-2024-11-20'), { input: 0.15, output: 0.6 });
  assert.deepEqual(lookupPrice('gpt-4o-2024-11-20'), { input: 2.5, output: 10 });
  assert.deepEqual(lookupPrice('claude-sonnet-4-5-20250929'), { input: 3, output: 15 });
});

test('model: a provider that omits usage is charged an estimate, never zero', async () => {
  const credentials = { get: () => 'sk-test', set() {}, remove() {}, list: () => [] };
  const client = new ChatClient({
    credentials,
    // A compatible endpoint that returns no `usage` block at all.
    fetchImpl: (async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'hello there' }, finish_reason: 'stop' }],
      model: 'gpt-4o-mini',
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  });
  const provider: ProviderConfig = {
    id: 'p1', label: 'test', protocol: 'openai-chat', baseUrl: 'https://example.test/v1',
    credentialRef: 'k', headers: {}, timeoutMs: 5_000, local: false, createdAt: 0,
  };
  const r = await client.chat(provider, {
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'say hello to the world' }],
  }, { maxRetries: 0 });
  assert.ok(r.usage.tokensIn > 0, 'input tokens are estimated when the provider reports none');
  assert.ok(r.usage.tokensOut > 0, 'output tokens are estimated too');
  assert.ok(r.usage.cost > 0, 'a priced model therefore has a cost');
  assert.equal(r.usage.costEstimated, true, 'and the estimate is labelled as one');
});

test('model: a retried request is still charged for the abandoned attempt', async () => {
  let calls = 0;
  const credentials = { get: () => 'sk-test', set() {}, remove() {}, list: () => [] };
  const client = new ChatClient({
    credentials,
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) {
        // Retryable: a 500 may have been generated and billed upstream.
        return new Response('upstream exploded', { status: 500 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 2 },
        model: 'gpt-4o-mini',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  const provider: ProviderConfig = {
    id: 'p1', label: 'test', protocol: 'openai-chat', baseUrl: 'https://example.test/v1',
    credentialRef: 'k', headers: {}, timeoutMs: 5_000, local: false, createdAt: 0,
  };
  const r = await client.chat(provider, {
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'a reasonably long question' }],
  }, { maxRetries: 1, retryDelayMs: 1 });
  assert.equal(calls, 2);
  assert.ok(r.usage.tokensIn > 11, 'the failed attempt is counted on top of the successful one');
});

test('model: the instruction is not sent twice when the transcript already has it', () => {
  const once = buildAgentMessages({
    agentId: 'a', prompt: 'Ship it', context: 'user: Ship it', promptInContext: true,
    skills: [], memories: [], remainingTokens: null,
  });
  assert.equal(once.length, 1);
  assert.equal(once[0]!.content, 'user: Ship it');

  const fallback = buildAgentMessages({
    agentId: 'a', prompt: 'Ship it', context: 'assistant: earlier', skills: [], memories: [], remainingTokens: null,
  });
  assert.match(fallback[0]!.content, /^Ship it\n\nConversation so far:/, 'trimmed context keeps the instruction');
});

test('model: a remote plain-http provider and an unknown protocol are refused', () => {
  const registry = new ModelRegistry(() => 1);
  assert.throws(() => registry.addProvider({
    label: 'x', protocol: 'openai-chat', baseUrl: 'http://api.example.com/v1',
  }), /https/);
  assert.throws(() => registry.addProvider({
    label: 'x', protocol: 'mystery' as never, baseUrl: 'https://api.example.com/v1',
  }), /protocol/i);
  // Loopback http stays available: that is how Ollama and LM Studio are reached.
  assert.ok(registry.addProvider({
    label: 'local', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1',
  }).local);
});

// --- memory is actually retrieved, and the injection is audited --------------

test('memory: a relevant fact reaches the turn and the injection is logged', async () => {
  const h = new AppHost({ dbPath: ':memory:' });
  try {
    const a = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const g = await h.dispatch(IPC_CHANNELS.groupCreate, { title: 'room', agentIds: [a.id, b.id] }) as { id: string };
    await h.dispatch(IPC_CHANNELS.memoryWrite, { text: 'Deploys happen on Tuesdays at 14:00 UTC', scope: 'long-term' });

    // The query used to be the agent id, which shares no keyword with any memory, so
    // retrieval returned nothing and the audit log stayed empty for ever.
    const hits = h.recallFor(a.id, g.id, 'When do deploys happen?');
    assert.equal(hits.length, 1);
    assert.match(hits[0]!, /Tuesdays/);
    assert.equal(h.memory.injections.length, 1, 'the injection is recorded');
    assert.equal(h.memory.injections[0]!.recordIds.length, 1);

    const unrelated = h.recallFor(a.id, g.id, 'What colour is the sky?');
    assert.equal(unrelated.length, 0, 'an unrelated question injects nothing');
  } finally {
    h.close();
  }
});

// --- durability inside a round ----------------------------------------------

test('host: a round saves the question before the model answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-durable-'));
  const dbPath = join(dir, 'state.sqlite');
  const observed: number[] = [];
  const adapter: AgentAdapter = {
    id: 'inspecting',
    capabilities: () => ['chat'],
    cancel: () => {},
    invoke: async (): Promise<AgentReply> => {
      // Read the file from a separate connection while the round is in flight.
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare('SELECT COUNT(*) AS n FROM messages').get();
      observed.push(Number(row?.['n'] ?? 0));
      db.close();
      return { body: 'answer', usage: { tokensIn: 1, tokensOut: 1, cost: 0 }, blocked: false };
    },
  };
  const host = new AppHost({ dbPath, adapter });
  try {
    const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: '' }) as { id: string };
    const g = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'durable', agentIds: [a.id, b.id] }) as { id: string };

    const result = await host.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId: g.id, eventId: 'e1', body: 'a question that must survive a crash',
    }) as { messages: Message[] };
    assert.ok(result.messages.length >= 1);
    assert.ok(observed[0]! >= 1, 'the question was on disk before the first inference');
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the installer gate lives on the host ------------------------------------

test('catalog: an unverified package cannot be installed without an explicit confirmation', async () => {
  let installed = 0;
  const installer = {
    catalog: [{
      id: 'unverified', name: 'Unverified CLI', publisher: 'x', description: '',
      kind: 'npm', packageName: 'unverified-cli', binary: 'unverified', license: 'MIT',
      homepage: null, verified: false,
    }],
    install: async () => {
      installed += 1;
      return { ok: true, command: 'npm install --global unverified-cli', detail: 'ok', version: '1.0.0' };
    },
    log: () => {},
  } as unknown as AgentInstaller;
  const h = new AppHost({ dbPath: ':memory:', agentInstaller: installer });
  try {
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.agentCatalogInstall, { id: 'unverified' } as never),
      HostError,
    );
    assert.equal(installed, 0, 'nothing is spawned without the confirmation');
    await h.dispatch(IPC_CHANNELS.agentCatalogInstall, { id: 'unverified', confirm: true });
    assert.equal(installed, 1);
  } finally {
    h.close();
  }
});

// --- the desktop path exists at all ------------------------------------------

test('shell: the desktop assigns the host a remote controller', async () => {
  // The defect this guards is one line long and invisible at runtime until a person
  // clicks the button in a packaged build: `remoteController` was assigned only by
  // serve.ts, so the desktop's remote.start answered "run with --remote" for ever.
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const shell = readFileSync(fileURLToPath(new URL('../src/shell/main.ts', import.meta.url)), 'utf8');
  assert.match(
    shell,
    /host\.remoteController\s*=\s*remoteControllerFor\(/,
    'the desktop must give the host a controller; otherwise the phone companion is unreachable in the packaged app',
  );
  // No preload bridge exists, so registering the same channels on ipcMain produced
  // handlers nothing could call. If one comes back, it needs a preload with it.
  assert.equal(
    /ipcMain\.handle\(/.test(shell),
    false,
    'ipcMain handlers are unreachable without a preload; the renderer uses loopback HTTP',
  );
});

// --- schema history is frozen ------------------------------------------------

test('storage: the frozen migrations still add up to the current schema', async () => {
  const { MIGRATIONS, DDL } = await import('../src/core/storage/schema.ts');
  const statements = MIGRATIONS.flatMap((m) => m.statements);
  assert.deepEqual(DDL, statements, 'DDL is the concatenation, not a second definition');
  // v1 is a literal list. Deriving it from the live DDL is what let a later edit
  // silently change what an old database had been created with.
  assert.equal(MIGRATIONS[0]!.name, 'initial schema');
  assert.ok(MIGRATIONS[0]!.statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS agents')));
  assert.ok(!MIGRATIONS[0]!.statements.some((s) => s.includes('ledger_hard_stops')));
  // v3 adds worktrees without rewriting any earlier version.
  assert.ok(MIGRATIONS[2]!.statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS worktrees')));
  assert.ok(!MIGRATIONS[0]!.statements.some((s) => s.includes('worktrees')));
});
