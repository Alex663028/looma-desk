// Adapter plugins: the manifest contract, the process boundary and the routing rule.
//
// The boundary is a child process speaking line-delimited JSON, so these tests spawn
// one. A fake spawn would prove the host's bookkeeping and nothing about the things
// that actually break: a plugin that dies mid-turn, writes too much, or speaks a
// message kind this build never promised to understand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppHost, HostError } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { PLUGIN_PROTOCOL_VERSION, parsePluginManifest, ManifestError } from '../src/core/plugins/manifest.ts';
import { PluginAgentAdapter, PluginError, pluginEnvironment } from '../src/core/plugins/plugin-adapter.ts';
import { PluginRegistry } from '../src/core/plugins/plugin-registry.ts';
import { createCancelToken } from '../src/core/cancel-token.ts';
import type { PluginRecord, Message } from '../src/contracts/domain.ts';
import type { AgentInvocation } from '../src/core/adapters/agent-adapter.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/plugin-echo.mjs', import.meta.url));

/** A manifest that would install, with one field overridable per case. */
function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api: PLUGIN_PROTOCOL_VERSION,
    id: 'test.echo',
    name: 'Fixture echo plugin',
    version: '1.0.0',
    command: process.execPath,
    args: [FIXTURE, 'echo'],
    capabilities: ['chat'],
    timeoutMs: 10_000,
    ...overrides,
  };
}

function record(overrides: Record<string, unknown> = {}): PluginRecord {
  const parsed = parsePluginManifest(manifest(overrides));
  return { ...parsed, enabled: true, installedAt: 1, updatedAt: 1, commandPin: null, sandboxed: false };
}

function invocation(over: Partial<AgentInvocation> = {}): AgentInvocation {
  return {
    agentId: 'agent-1',
    prompt: 'hello there',
    context: 'hello there',
    skills: [],
    memories: [],
    remainingTokens: null,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------

test('plugins: a manifest is admitted only when every rule holds', () => {
  const minimal = parsePluginManifest(manifest({ args: undefined, timeoutMs: undefined }));
  assert.equal(minimal.pluginId, 'test.echo');
  assert.deepEqual(minimal.args, []);
  assert.equal(minimal.timeoutMs, 60_000, 'an absent timeout takes the documented default');
  assert.equal(minimal.maxOutputBytes, 1024 * 1024);

  // A plugin written against a different API is refused by naming both numbers: the
  // person has to know whether to update the plugin or the app, and "incompatible"
  // does not say which.
  assert.throws(() => parsePluginManifest(manifest({ api: 99 })), /speaks API 99.*speaks API 1/);

  // A capability the host does not implement would be a promise nobody keeps.
  assert.throws(() => parsePluginManifest(manifest({ capabilities: ['chat', 'telepathy'] })), /unknown capability "telepathy"/);

  // A bare command resolves against PATH at launch, so the same manifest can run a
  // different program tomorrow.
  assert.throws(() => parsePluginManifest(manifest({ command: 'node' })), /absolute path/);

  // An absolute path that does not exist: a typo must be caught at install, not at the
  // first turn.
  assert.throws(() => parsePluginManifest(manifest({ command: join(tmpdir(), 'looma-no-such-binary') })), /does not exist/);
  assert.throws(() => parsePluginManifest(manifest({ id: 'Test.Plugin' })), /lower-case/);
  assert.throws(() => parsePluginManifest(manifest({ version: 'one' })), /look like 1\.2\.3/);
  assert.throws(() => parsePluginManifest(manifest({ timeoutMs: 10 })), /timeoutMs/);
  assert.throws(() => parsePluginManifest(manifest({ maxOutputBytes: 99_999_999 })), /maxOutputBytes/);
  assert.throws(() => parsePluginManifest(manifest({ args: ['ok', 7] })), /args\[1\] is not a string/);
  // An adapter that cannot answer a turn has nothing to do in this app; saying so beats
  // loading it and failing on the first round.
  assert.throws(() => parsePluginManifest(manifest({ capabilities: ['session:resume'] })), /include "chat"/);
  assert.throws(() => parsePluginManifest('not a manifest'), ManifestError);
  assert.throws(() => parsePluginManifest([]), /must be a JSON object/);
});

test('plugins: every problem is reported at once, not one refusal at a time', () => {
  try {
    parsePluginManifest({ api: 9, id: 'Bad Id', name: '', version: '', command: '' });
    assert.fail('should have refused');
  } catch (error) {
    const message = (error as Error).message;
    for (const expected of ['speaks API 9', 'lower-case', 'name is required', 'version is required', 'command is required']) {
      assert.ok(message.includes(expected), `missing "${expected}" in: ${message}`);
    }
  }
});

// ---------------------------------------------------------------------------
// The process boundary
// ---------------------------------------------------------------------------

test('plugins: a turn is answered by the plugin process, deltas included', async () => {
  const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'stream'], capabilities: ['chat', 'streaming:delta'] }) });
  const deltas: string[] = [];
  const reply = await adapter.invoke(invocation({ onDelta: (d) => deltas.push(d) }));
  assert.deepEqual(deltas, ['hel', 'lo'], 'each delta reaches the observer in order');
  assert.equal(reply.body, 'hello', 'the committed reply is the value invoke resolves with');
  assert.ok(reply.usage.tokensIn > 0, 'a plugin that reports no usage still gets an estimate');
  assert.equal(reply.usage.cost, 0, 'an unpriced plugin must not bill invented money');
  assert.equal(reply.usage.costEstimated, true);
});

test('plugins: a resumed turn is given the previous handle and echoes it back', async () => {
  const adapter = new PluginAgentAdapter({
    record: record({ args: [FIXTURE, 'session'], capabilities: ['chat', 'session:resume'] }),
  });
  const first = await adapter.invoke(invocation());
  assert.equal(first.body, 'resumed:none');
  assert.equal(first.sessionRef, 'sess-none');
  assert.equal(first.resumedFrom, null);
  assert.deepEqual(first.usage, { tokensIn: 3, tokensOut: 4, cost: 0.5, costEstimated: false });

  const second = await adapter.invoke(invocation({ sessionRef: 'sess-none' }));
  assert.equal(second.body, 'resumed:sess-none');
  assert.equal(second.resumedFrom, 'sess-none');
});

test('plugins: a handle without the capability is refused instead of stored and never used', async () => {
  const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'session'] }) });
  await assert.rejects(() => adapter.invoke(invocation()), /without declaring the "session:resume" capability/);
});

test('plugins: a plugin that exits without answering reports why', async () => {
  const exploding = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'explode'] }) });
  await assert.rejects(
    () => exploding.invoke(invocation()),
    (error: unknown) => {
      assert.ok(error instanceof PluginError);
      assert.equal(error.code, 'bad-response');
      assert.match(error.message, /exited with code 3: cannot reach the provider cluster/);
      return true;
    },
  );

  const silent = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'noreply'] }) });
  await assert.rejects(() => silent.invoke(invocation()), /exited without answering/);
});

test('plugins: a crash mid-stream clears the turn and the next turn starts clean', async () => {
  const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'flaky'], capabilities: ['chat', 'streaming:delta'] }) });
  const deltas: string[] = [];
  await assert.rejects(
    () => adapter.invoke(invocation({ prompt: 'please crash', onDelta: (d) => deltas.push(d) })),
    (error: unknown) => {
      assert.ok(error instanceof PluginError);
      assert.equal(error.code, 'bad-response');
      assert.match(error.message, /exited with code 4: backend died mid-stream/);
      return true;
    },
  );
  assert.deepEqual(deltas, ['partial'], 'deltas already emitted are not replayed or hidden');
  assert.equal(adapter.activeFor('agent-1'), 0, 'the crashed turn is no longer in flight');

  const reply = await adapter.invoke(invocation({ prompt: 'answer now' }));
  assert.equal(reply.body, 'recovered:answer now', 'a fresh process answers the next turn');
  assert.equal(adapter.activeFor('agent-1'), 0, 'the recovered turn also cleans up');

  await assert.rejects(
    () => adapter.invoke(invocation({ prompt: 'crash again' }), createCancelToken()),
    /exited with code 4/,
  );
  assert.equal(adapter.activeFor('agent-1'), 0, 'a token-bearing crashed turn is cleaned up too');
});

test('plugins: an unknown message kind is a protocol violation, not something to skip', async () => {
  const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'badkind'] }) });
  await assert.rejects(
    () => adapter.invoke(invocation()),
    (error: unknown) => {
      assert.ok(error instanceof PluginError);
      assert.equal(error.code, 'bad-response');
      assert.match(error.message, /unexpected message kind "telemetry"/);
      return true;
    },
  );
});

test('plugins: a plugin that outruns its byte ceiling is stopped', async () => {
  const adapter = new PluginAgentAdapter({
    record: record({ args: [FIXTURE, 'flood'], maxOutputBytes: 4096, capabilities: ['chat', 'streaming:delta'] }),
  });
  await assert.rejects(
    () => adapter.invoke(invocation()),
    (error: unknown) => {
      assert.ok(error instanceof PluginError);
      assert.match(error.message, /more than 4096 bytes/);
      return true;
    },
  );
});

test('plugins: a plugin that never answers is stopped at its timeout', async () => {
  const adapter = new PluginAgentAdapter({
    record: record({ args: [FIXTURE, 'sleep'], timeoutMs: 1000 }),
  });
  const started = Date.now();
  await assert.rejects(
    () => adapter.invoke(invocation()),
    (error: unknown) => {
      assert.ok(error instanceof PluginError);
      assert.equal(error.code, 'timeout');
      assert.match(error.message, /within 1000 ms/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 4000, 'the turn must not wait for a process it abandoned');
});

test('plugins: cancellation reaches the child, not just the promise', async () => {
  const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'sleep'], timeoutMs: 30_000 }) });
  const token = createCancelToken();
  const pending = adapter.invoke(invocation(), token);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(adapter.activeFor('agent-1'), 1, 'the child is tracked while it runs');
  token.cancel();
  await assert.rejects(() => pending, (error: unknown) => {
    assert.ok(error instanceof PluginError);
    assert.equal(error.code, 'cancelled');
    return true;
  });
  assert.equal(adapter.activeFor('agent-1'), 0, 'a settled turn leaves nothing behind');
});

test('plugins: the child does not inherit a credential-shaped variable', async () => {
  process.env['LOOMA_TEST_SECRET'] = 'sk-should-not-be-forwarded';
  try {
    const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'env'] }) });
    const reply = await adapter.invoke(invocation());
    const seen = JSON.parse(reply.body) as { secret: string | null; api: string | null; hasPath: boolean };
    assert.equal(seen.secret, null, 'a key in the launching environment is not handed to third-party code');
    assert.equal(seen.api, String(PLUGIN_PROTOCOL_VERSION), 'the child still knows which API it is speaking');
    assert.equal(seen.hasPath, true, 'an ordinary variable is kept: this is a default, not a sandbox');
  } finally {
    delete process.env['LOOMA_TEST_SECRET'];
  }
});

test('plugins: the environment filter keeps ordinary values and drops secrets', () => {
  const env = pluginEnvironment({ PATH: '/bin', MY_API_KEY: 'k', HOME: '/home/x', AUTH_TOKEN: 't' }, { EXTRA: '1' });
  assert.equal(env['PATH'], '/bin');
  assert.equal(env['HOME'], '/home/x');
  assert.equal(env['EXTRA'], '1');
  assert.equal(env['MY_API_KEY'], undefined);
  assert.equal(env['AUTH_TOKEN'], undefined);
});

// ---------------------------------------------------------------------------
// The registry and routing
// ---------------------------------------------------------------------------

test('plugins: a duplicate install is refused instead of replaced', () => {
  const registry = new PluginRegistry();
  registry.install(manifest());
  assert.throws(() => registry.install(manifest({ version: '2.0.0' })), /already installed/);
  assert.equal(registry.list().length, 1);
});

test('plugins: binding to a disabled plugin is refused, and disabling revokes routing', () => {
  const registry = new PluginRegistry();
  registry.install(manifest());
  registry.setEnabled('test.echo', false);
  assert.throws(() => registry.bind('agent-1', 'test.echo'), /disabled/);

  registry.setEnabled('test.echo', true);
  registry.bind('agent-1', 'test.echo');
  assert.ok(registry.adapterFor('agent-1'), 'an enabled, bound plugin answers');

  registry.setEnabled('test.echo', false);
  assert.equal(registry.adapterFor('agent-1'), null, 'revocation is immediate, not after the next turn');
  assert.throws(() => registry.bind('agent-2', 'test.echo'), /disabled/, 'and a new binding cannot revive it');
});

test('plugins: removing a plugin unbinds the agents that pointed at it', () => {
  const registry = new PluginRegistry();
  registry.install(manifest());
  registry.bind('agent-1', 'test.echo');
  registry.bind('agent-2', 'test.echo');
  const result = registry.remove('test.echo');
  assert.deepEqual(result, { removed: true, unbound: 2 });
  assert.equal(registry.bindingFor('agent-1'), null);
  assert.equal(registry.list().length, 0);
});

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

async function hostWithRoom(dbPath = ':memory:') {
  const h = new AppHost({ dbPath });
  await h.dispatch(IPC_CHANNELS.pluginInstall, { document: JSON.stringify(manifest()), confirm: true });
  const a = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' }) as { id: string };
  const b = await h.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: 'b' }) as { id: string };
  const group = await h.dispatch(IPC_CHANNELS.groupCreate, { title: 'Room', agentIds: [a.id, b.id] }) as { id: string };
  return { h, a, b, group };
}

function replyFor(messages: Message[], agentId: string): Message {
  const found = messages.find((m) => m.author.kind === 'agent' && m.author.agentId === agentId);
  assert.ok(found, `no reply for ${agentId}`);
  return found;
}

test('plugins: only the bound agent is answered by the plugin', async () => {
  const { h, a, b, group } = await hostWithRoom();
  try {
    await h.dispatch(IPC_CHANNELS.pluginBind, { agentId: a.id, pluginId: 'test.echo' });
    const round = await h.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'e1', body: 'ship it',
    }) as { messages: Message[] };
    assert.match(replyFor(round.messages, a.id).body, /^plugin:/, 'the bound agent went to the plugin');
    assert.match(replyFor(round.messages, b.id).body, /^\[agent-/, 'the unbound agent kept the offline adapter');
  } finally {
    h.close();
  }
});

test('plugins: disabling a plugin puts the agent back on its previous route', async () => {
  const { h, a, group } = await hostWithRoom();
  try {
    await h.dispatch(IPC_CHANNELS.pluginBind, { agentId: a.id, pluginId: 'test.echo' });
    await h.dispatch(IPC_CHANNELS.pluginEnable, { pluginId: 'test.echo', enabled: false });
    const round = await h.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId: group.id, eventId: 'e2', body: 'again',
    }) as { messages: Message[] };
    assert.match(replyFor(round.messages, a.id).body, /^\[agent-/, 'the fallback answers once the plugin is off');
  } finally {
    h.close();
  }
});

test('plugins: the binding is refused for an agent that does not exist', async () => {
  const { h } = await hostWithRoom();
  try {
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.pluginBind, { agentId: 'agent-nope', pluginId: 'test.echo' }),
      HostError,
    );
  } finally {
    h.close();
  }
});

test('plugins: a document that is not JSON is reported as that, not as a crash', async () => {
  const h = new AppHost();
  try {
    await assert.rejects(
      () => h.dispatch(IPC_CHANNELS.pluginInstall, { document: '{ not json', confirm: true }),
      /not valid JSON/,
    );
    await assert.rejects(() => h.dispatch(IPC_CHANNELS.pluginInstall, { document: '   ', confirm: true }), /manifest is required/);
  } finally {
    h.close();
  }
});

test('plugins: a plugin and its binding survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-plugins-'));
  const dbPath = join(dir, 'state.sqlite');
  const first = await hostWithRoom(dbPath);
  const agentId = first.a.id;
  const groupId = first.group.id;
  await first.h.dispatch(IPC_CHANNELS.pluginBind, { agentId, pluginId: 'test.echo' });
  first.h.close();

  const second = new AppHost({ dbPath });
  second.restore();
  try {
    assert.equal(second.plugins.list().length, 1, 'the plugin record came back');
    assert.equal(second.plugins.bindingFor(agentId)?.pluginId, 'test.echo', 'the route came back');
    const round = await second.dispatch(IPC_CHANNELS.groupRunRound, {
      groupId, eventId: 'e3', body: 'after restart',
    }) as { messages: Message[] };
    assert.match(replyFor(round.messages, agentId).body, /^plugin:/, 'and it still routes after a restart');
  } finally {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugins: a stored record that today\'s rules refuse is dropped on restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-plugins-bad-'));
  const dbPath = join(dir, 'state.sqlite');
  const host = new AppHost({ dbPath });
  const agent = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' }) as { id: string };
  // Written straight into the table, the way a hand-edited or older-build row would be:
  // a well-formed record whose manifest this build would refuse.
  host.db.put('plugins', 'bad.plugin', { ...record(), pluginId: 'bad.plugin', api: 99 }, { kind: 'plugin' });
  host.db.put('plugin_bindings', agent.id, { agentId: agent.id, pluginId: 'bad.plugin', boundAt: 1 }, { kind: 'plugin-binding' });
  host.db.put('plugins', 'test.echo', record(), { kind: 'plugin' });
  host.close();

  const restored = new AppHost({ dbPath });
  restored.restore();
  try {
    const ids = restored.plugins.list().map((p) => p.pluginId);
    assert.deepEqual(ids, ['test.echo'], 'the refused manifest is dropped and the valid one is kept');
    assert.equal(restored.plugins.bindingFor(agent.id), null, 'its binding goes too');
  } finally {
    restored.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugins: deltas without the streaming capability are refused', async () => {
  const adapter = new PluginAgentAdapter({ record: record({ args: [FIXTURE, 'stream'] }) });
  await assert.rejects(
    () => adapter.invoke(invocation()),
    /without declaring the "streaming:delta" capability/,
  );
});
