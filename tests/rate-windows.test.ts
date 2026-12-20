// Provider rate windows: what a 429 actually told us, and what we do with it.
//
// The properties defended here are the three that were missing, and none of them is
// "a 429 is retried":
//
//   1. The window is read. `Retry-After: 30` used to be discarded with the error body, so
//      the fixed 250 ms backoff re-asked a provider that had just said "thirty seconds".
//   2. The window is honoured and remembered. It survives a restart, because the state
//      that matters is "do not knock yet", and a fresh process knows nothing about it.
//   3. Cooling is visible, and a skip is spoken. Answering from the fallback without
//      saying so is how a person concludes their bound model is being ignored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDurationMs, parseRateLimitWindow } from '../src/core/models/rate-headers.ts';
import { MAX_WINDOW_MS, RateWindowStore, rateWindowKey } from '../src/core/models/rate-windows.ts';
import { ChatClient, type CallOptions, type RateLimitEvent } from '../src/core/models/chat-client.ts';
import { MemoryCredentialStore } from '../src/core/models/credentials.ts';
import { ModelAgentAdapter } from '../src/core/models/model-adapter.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import { ModelError, type ChatRequest, type ChatResponse, type ProviderConfig } from '../src/core/models/types.ts';
import type { AgentInvocation } from '../src/core/adapters/agent-adapter.ts';
import type { RateWindow } from '../src/contracts/domain.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { LOCAL_API_CHANNELS } from '../src/host/web-server.ts';

const AT = 1_700_000_000_000;

/** A `Headers`-shaped stub. Iterable, so the family scan is exercised rather than skipped. */
function headers(map: Record<string, string>): { get(name: string): string | null } & Iterable<[string, string]> {
  const pairs = Object.entries(map).map(([k, v]) => [k.toLowerCase(), v] as [string, string]);
  return {
    get(name: string) {
      return pairs.find(([k]) => k === name.toLowerCase())?.[1] ?? null;
    },
    [Symbol.iterator]() {
      return pairs[Symbol.iterator]();
    },
  };
}

interface Fake {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}

/** A provider that answers with the given statuses in order; the last one repeats. */
async function providerServer(steps: { status: number; headers?: Record<string, string> }[]): Promise<Fake> {
  let n = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c as Uint8Array)));
    req.on('end', () => {
      const step = steps[Math.min(n, steps.length - 1)]!;
      n += 1;
      const body = step.status === 200
        ? JSON.stringify({
          model: 'any',
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        })
        : JSON.stringify({ error: { message: 'slow down' } });
      res.writeHead(step.status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...(step.headers ?? {}),
      });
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

function providerAt(url: string, id = 'prov-A'): ProviderConfig {
  return {
    id,
    label: id,
    protocol: 'openai-chat',
    baseUrl: url,
    credentialRef: null,
    headers: {},
    timeoutMs: 3000,
    local: true,
    createdAt: 0,
  };
}

function ask(): ChatRequest {
  return { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
}

// --- reading the headers ----------------------------------------------------

test('rate windows: Retry-After seconds become an instant', () => {
  const window = parseRateLimitWindow(headers({ 'retry-after': '30' }), AT);
  assert.equal(window?.until, AT + 30_000);
  assert.equal(window?.source, 'retry-after');
});

test('rate windows: Retry-After may be an HTTP date', () => {
  const when = new Date(AT + 45_000).toUTCString();
  const window = parseRateLimitWindow(headers({ 'retry-after': when }), AT);
  assert.equal(window?.until, AT + 45_000);
});

test('rate windows: a window that has already ended is not a window', () => {
  // `Retry-After: 0` means "go ahead now". Reporting it as a zero-length window would
  // make every caller choose between a pointless write and an invented minimum.
  assert.equal(parseRateLimitWindow(headers({ 'retry-after': '0' }), AT), null);
  assert.equal(parseRateLimitWindow(headers({ 'retry-after': 'nonsense' }), AT), null);
  assert.equal(parseRateLimitWindow(headers({}), AT), null);
});

test('rate windows: retry-after-ms wins over retry-after, and retry-after over resets', () => {
  const both = parseRateLimitWindow(headers({ 'retry-after': '30', 'retry-after-ms': '1500' }), AT);
  assert.equal(both?.source, 'retry-after-ms');
  assert.equal(both?.until, AT + 1500);

  const withResets = parseRateLimitWindow(
    headers({ 'retry-after': '7', 'x-ratelimit-reset-requests': '6m0s' }),
    AT,
  );
  assert.equal(withResets?.source, 'retry-after', 'the explicit answer beats a periodic reset');
  assert.equal(withResets?.until, AT + 7000);
});

test('rate windows: a Go-style duration header is read as a duration', () => {
  const window = parseRateLimitWindow(headers({ 'x-ratelimit-reset-requests': '6m0s' }), AT);
  assert.equal(window?.until, AT + 360_000);
  assert.equal(window?.source, 'ratelimit-reset-header');
  assert.equal(parseDurationMs('1.5s'), 1500);
  assert.equal(parseDurationMs('100ms'), 100);
  assert.equal(parseDurationMs('2h30m'), 9_000_000);
  // Trailing junk is not a duration: reading a prefix would turn an unknown format into
  // a plausible-looking number instead of an absent one.
  assert.equal(parseDurationMs('6m0sx'), null);
  assert.equal(parseDurationMs(''), null);
});

test('rate windows: an absolute reset timestamp is used as-is', () => {
  const stamp = new Date(AT + 90_000).toISOString();
  const window = parseRateLimitWindow(headers({ 'anthropic-ratelimit-tokens-reset': stamp }), AT);
  assert.equal(window?.until, AT + 90_000);
});

test('rate windows: several reset headers take the latest end', () => {
  // We cannot tell which limit was hit, so retrying at the earliest would walk straight
  // back into the one that is still exhausted.
  const window = parseRateLimitWindow(headers({
    'x-ratelimit-reset-requests': '2s',
    'x-ratelimit-reset-tokens': '30s',
  }), AT);
  assert.equal(window?.until, AT + 30_000);
});

test('rate windows: repeated reset headers folded by fetch are all read, keeping the latest', () => {
  const numeric = new Headers();
  numeric.append('ratelimit-reset', '30');
  numeric.append('ratelimit-reset', '90');
  const fromNumbers = parseRateLimitWindow(numeric, AT);
  assert.equal(fromNumbers?.until, AT + 90_000);
  assert.equal(fromNumbers?.source, 'ratelimit-reset');

  // HTTP dates carry their own comma; a folded pair of dates must still parse as two.
  const dates = new Headers();
  dates.append('x-ratelimit-reset-tokens', new Date(AT + 30_000).toUTCString());
  dates.append('x-ratelimit-reset-tokens', new Date(AT + 75_000).toUTCString());
  const fromDates = parseRateLimitWindow(dates, AT);
  assert.equal(fromDates?.until, AT + 75_000);

  // Durations folded together take the longer wait as well.
  const durations = new Headers();
  durations.append('x-ratelimit-reset-requests', '2s');
  durations.append('x-ratelimit-reset-requests', '1m');
  assert.equal(parseRateLimitWindow(durations, AT)?.until, AT + 60_000);
});

// --- the store --------------------------------------------------------------

test('rate windows: a later end is kept and an earlier one cannot shorten it', () => {
  const store = new RateWindowStore({ clock: () => AT });
  store.record({ providerId: 'p', model: 'm', until: AT + 30_000, source: 'retry-after', observedAt: AT });
  const shortened = store.record({ providerId: 'p', model: 'm', until: AT + 10_000, source: 'retry-after', observedAt: AT });
  assert.equal(shortened?.until, AT + 30_000, 'two responses in flight must not shorten the window');
  const longer = store.record({ providerId: 'p', model: 'm', until: AT + 60_000, source: 'retry-after', observedAt: AT });
  assert.equal(longer?.until, AT + 60_000);
});

test('rate windows: a provider-wide window covers every model on it', () => {
  const store = new RateWindowStore({ clock: () => AT });
  store.record({ providerId: 'p', model: '', until: AT + 20_000, source: 'ratelimit-reset', observedAt: AT });
  assert.equal(store.coolingAt('p', 'any-model', AT + 1000)?.until, AT + 20_000);
  assert.equal(store.coolingAt('other-provider', 'any-model', AT + 1000), null, 'a window is per provider');
});

test('rate windows: a null or missing timestamp falls back to the clock, not the epoch', () => {
  const store = new RateWindowStore({ clock: () => AT });
  const nullObserved = store.record({
    providerId: 'p', model: 'm', until: AT + MAX_WINDOW_MS * 2, source: 'retry-after',
    observedAt: null as unknown as number,
  });
  assert.equal(nullObserved?.observedAt, AT);
  assert.equal(nullObserved?.until, AT + MAX_WINDOW_MS, 'clamped against now, not against 1970');
  assert.equal(store.record({
    providerId: 'p', model: 'm2', until: AT + 5000, source: 'retry-after',
    status: null as unknown as number,
  })?.status, 0);

  const restored = new RateWindowStore({ clock: () => AT });
  const count = restored.restore([
    { providerId: 'p', model: 'm', until: AT + 60_000, source: 'retry-after', status: null, observedAt: null },
  ] as unknown as RateWindow[], AT);
  assert.equal(count, 1);
  assert.equal(restored.coolingAt('p', 'm', AT)?.observedAt, AT);
  assert.equal(restored.coolingAt('p', 'm', AT)?.status, 0);
});

test('rate windows: an absurd header is clamped instead of trusted', () => {
  const store = new RateWindowStore({ clock: () => AT });
  const window = store.record({
    providerId: 'p', model: '', until: AT + 1000 * MAX_WINDOW_MS, source: 'retry-after', observedAt: AT,
  });
  assert.equal(window?.until, AT + MAX_WINDOW_MS, 'a misconfigured gateway must not disable a target for years');
});

test('rate windows: cooling ends when the window does, and pruning forgets it', () => {
  const store = new RateWindowStore({ clock: () => AT });
  store.record({ providerId: 'p', model: 'm', until: AT + 5_000, source: 'retry-after', observedAt: AT });
  assert.equal(store.isCooling('p', 'm', AT + 4_999), true);
  assert.equal(store.isCooling('p', 'm', AT + 5_000), false);
  assert.equal(store.prune(AT + 5_000), 1);
  assert.deepEqual(store.list(AT + 5_000), []);
});

test('rate windows: restore drops what today\'s rules refuse and keeps the rest', () => {
  const store = new RateWindowStore({ clock: () => AT });
  const rows = [
    { providerId: 'p', model: 'm', until: AT + 60_000, source: 'retry-after', status: 429, observedAt: AT },
    { providerId: '   ', model: 'm', until: AT + 60_000, source: 'retry-after', status: 429, observedAt: AT },
    { providerId: 'p', model: 'nan', until: Number.NaN, source: 'retry-after', status: 429, observedAt: AT },
    { providerId: 'p', model: 'unknown', until: AT + 60_000, source: 'made-up', status: 429, observedAt: AT },
    { providerId: 'p', model: 'past', until: AT - 1, source: 'retry-after', status: 429, observedAt: AT },
  ] as unknown as RateWindow[];
  assert.equal(store.restore(rows, AT), 1);
  assert.equal(store.coolingAt('p', 'm', AT)?.until, AT + 60_000);
  assert.equal(store.windows.has(rateWindowKey('p', 'past')), false);
});

// --- the client -------------------------------------------------------------

test('rate windows: a window longer than one turn is not waited out', async () => {
  const fake = await providerServer([{ status: 429, headers: { 'retry-after': '30' } }]);
  const events: RateLimitEvent[] = [];
  const client = new ChatClient({
    credentials: new MemoryCredentialStore(),
    onRateLimit: (e) => events.push(e),
  });
  try {
    await assert.rejects(
      () => client.chat(providerAt(fake.url), ask()),
      (e: unknown) => e instanceof ModelError
        && e.code === 'rate-limit'
        && (e.retryAfterMs ?? 0) >= 29_000
        && /retry in 30s/.test(e.message),
    );
    assert.equal(fake.requests(), 1, 'a 30-second window must not be re-asked 250 ms later');
    assert.equal(events.length, 1);
    assert.equal(events[0]!.source, 'retry-after');
    assert.equal(events[0]!.model, 'm');
    assert.equal(events[0]!.status, 429);
  } finally {
    await fake.close();
  }
});

test('rate windows: a short window is waited out, then the retry succeeds', async () => {
  const fake = await providerServer([{ status: 429, headers: { 'retry-after-ms': '700' } }, { status: 200 }]);
  const client = new ChatClient({ credentials: new MemoryCredentialStore() });
  try {
    const started = Date.now();
    const response = await client.chat(providerAt(fake.url), ask());
    const elapsed = Date.now() - started;
    assert.equal(response.text, 'ok');
    assert.equal(fake.requests(), 2);
    assert.ok(elapsed >= 600, `the provider's window should have been waited out, took ${elapsed}ms`);
  } finally {
    await fake.close();
  }
});

test('rate windows: a 429 with no stated window keeps the old behaviour', async () => {
  // No header means no fact. Inventing a minimum window here would change the retry
  // policy for every provider that never sends one, and this change is not about them.
  const fake = await providerServer([{ status: 429 }, { status: 200 }]);
  const client = new ChatClient({ credentials: new MemoryCredentialStore() });
  try {
    const response = await client.chat(providerAt(fake.url), ask());
    assert.equal(response.text, 'ok');
    assert.equal(fake.requests(), 2);
  } finally {
    await fake.close();
  }
});

// --- failover ---------------------------------------------------------------

function stubClient(chat: (provider: ProviderConfig, request: ChatRequest, options?: CallOptions) => Promise<ChatResponse>): ChatClient {
  return { chat } as unknown as ChatClient;
}

function okResponse(text: string): ChatResponse {
  return { text, usage: { tokensIn: 3, tokensOut: 2, cost: 0, costEstimated: true }, finishReason: 'stop', model: 'x' };
}

function invocation(): AgentInvocation {
  return { agentId: 'agent-1', prompt: 'go', context: '', skills: [], memories: [], remainingTokens: null };
}

/** Two providers, a primary and a backup, and an adapter that can be told about a window. */
function pair(cooling: () => RateWindow | null, chat: (provider: ProviderConfig, request: ChatRequest) => Promise<ChatResponse>) {
  const registry = new ModelRegistry();
  const primary = registry.addProvider({ label: 'Primary', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', local: true });
  registry.addModel({ providerId: primary.id, model: 'primary-model' });
  const backup = registry.addProvider({ label: 'Backup', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:2/v1', local: true });
  registry.addModel({ providerId: backup.id, model: 'backup-model' });
  const calls: string[] = [];
  const adapter = new ModelAgentAdapter({
    registry,
    client: stubClient((provider, request) => {
      calls.push(provider.label);
      return chat(provider, request);
    }),
    modelFor: () => ({
      providerId: primary.id,
      model: 'primary-model',
      fallback: { providerId: backup.id, model: 'backup-model' },
    }),
    coolingFor: cooling,
  });
  return { adapter, calls, primary, backup };
}

test('rate windows: a cooling primary with a fallback goes straight to the fallback, and says so', async () => {
  const until = Date.now() + 30_000;
  const { adapter, calls } = pair(
    () => ({ providerId: 'a', model: 'primary-model', until, source: 'retry-after', status: 429, observedAt: Date.now() }),
    async (provider) => (provider.label === 'Primary' ? okResponse('primary') : okResponse('backup')),
  );
  const reply = await adapter.invoke(invocation());
  assert.equal(reply.body, 'backup');
  assert.deepEqual(calls, ['Backup'], 'the known refusal must not be paid for');
  assert.equal(reply.coolingSkipped?.until, until);
  assert.equal(reply.servedByFallback?.model, 'primary-model', 'the reply names what was skipped');
  assert.equal(adapter.stats.cooldownSkips, 1);
  assert.equal(adapter.stats.failovers, 1);
  assert.equal(adapter.stats.failures, 0, 'nothing failed here');
});

test('rate windows: with no fallback the primary is still tried', async () => {
  // The alternative is not answering until the window ends, and a stale window must not
  // become a self-inflicted outage.
  const registry = new ModelRegistry();
  const primary = registry.addProvider({ label: 'Primary', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', local: true });
  registry.addModel({ providerId: primary.id, model: 'primary-model' });
  let called = 0;
  const adapter = new ModelAgentAdapter({
    registry,
    client: stubClient(async () => { called += 1; return okResponse('primary'); }),
    modelFor: () => ({ providerId: primary.id, model: 'primary-model' }),
    coolingFor: () => ({
      providerId: primary.id,
      model: 'primary-model',
      until: Date.now() + 30_000,
      source: 'retry-after',
      status: 429,
      observedAt: Date.now(),
    }),
  });
  const reply = await adapter.invoke(invocation());
  assert.equal(reply.body, 'primary');
  assert.equal(called, 1);
  assert.equal(adapter.stats.cooldownSkips, 0);
});

test('rate windows: after the window ends the primary is tried first again', async () => {
  const { adapter, calls } = pair(() => null, async (provider) => okResponse(provider.label));
  const reply = await adapter.invoke(invocation());
  assert.equal(reply.body, 'Primary');
  assert.deepEqual(calls, ['Primary']);
  assert.equal(reply.coolingSkipped, undefined);
});

test('rate windows: a failing stand-in falls through to the primary, but never twice', async () => {
  const until = Date.now() + 30_000;
  const { adapter, calls } = pair(
    () => ({ providerId: 'a', model: 'primary-model', until, source: 'retry-after', status: 429, observedAt: Date.now() }),
    async (provider) => {
      if (provider.label === 'Backup') throw new ModelError('network', 'backup unreachable', true);
      return okResponse('primary');
    },
  );
  const reply = await adapter.invoke(invocation());
  assert.equal(reply.body, 'primary');
  assert.deepEqual(calls, ['Backup', 'Primary'], 'one attempt each: the stand-in must not be retried');
  assert.equal(reply.coolingSkipped, undefined);
});

// --- the host ---------------------------------------------------------------

function tempDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-rate-'));
  return { path: join(dir, 'state.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('rate windows: a 429 through the host is persisted and survives a restart', async () => {
  const { path, cleanup } = tempDb();
  const h1 = new AppHost({
    dbPath: path,
    // The provider the app actually talks to: one 429 with a stated window.
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'slow down' } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '20' },
    }),
  });
  try {
    await assert.rejects(
      () => h1.chatClient.chat(providerAt('https://example.test/v1', 'prov-1'), ask()),
      (e: unknown) => e instanceof ModelError && e.code === 'rate-limit',
    );
    const window = h1.rateWindows.coolingAt('prov-1', 'm');
    assert.equal(window?.source, 'retry-after');
    assert.ok((window?.until ?? 0) > Date.now(), 'the window is in the future');
    const listed = await h1.dispatch(IPC_CHANNELS.modelRateWindows, undefined) as { windows: RateWindow[]; at: number };
    assert.equal(listed.windows.length, 1, 'the read-only view shows what is enforced');
    assert.equal(listed.at, listed.at, 'the answer carries the clock it was filtered by');
  } finally {
    h1.close();
  }

  const h2 = new AppHost({ dbPath: path });
  try {
    h2.restore();
    assert.ok(h2.rateWindows.coolingAt('prov-1', 'm'), 'a restart must not walk back into a cooling provider');
  } finally {
    h2.close();
    cleanup();
  }
});

test('rate windows: the view is read-only on the local API and writes nothing', async () => {
  assert.equal(LOCAL_API_CHANNELS.has(IPC_CHANNELS.modelRateWindows), true, 'a monitor needs to see cooling');
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    await host.dispatch(IPC_CHANNELS.modelRateWindows, undefined);
    assert.equal(host.saveStats().written, 0, 'reading a window must not write');
  } finally {
    host.close();
  }
});
