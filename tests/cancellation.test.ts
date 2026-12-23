import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatClient, MAX_HTTP_ERROR_BODY_BYTES } from '../src/core/models/chat-client.ts';
import { MemoryCredentialStore } from '../src/core/models/credentials.ts';
import { ModelError, type ProviderConfig } from '../src/core/models/types.ts';
import { GroupEngine } from '../src/core/conversation/group-engine.ts';
import { MockAgentAdapter, type AgentAdapter, type AgentInvocation, type AgentReply } from '../src/core/adapters/agent-adapter.ts';
import { ModelAgentAdapter } from '../src/core/models/model-adapter.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import { RoutingAgentAdapter } from '../src/core/adapters/routing-adapter.ts';

const provider: ProviderConfig = {
  id: 'p',
  label: 'Test provider',
  protocol: 'openai-chat',
  baseUrl: 'https://provider.test/v1',
  credentialRef: null,
  headers: {},
  timeoutMs: 20,
  local: false,
  createdAt: 0,
};

const request = { model: 'm', messages: [{ role: 'user' as const, content: 'hello' }] };
const human = { eventId: 'e', author: { kind: 'human' as const }, body: 'hello' };

function errorCode(error: unknown): unknown {
  assert.ok(error instanceof ModelError);
  return error.code;
}

test('chat timeout: the deadline aborts a stalled response body, not just headers', async () => {
  let requestSignal: AbortSignal | undefined;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requestSignal = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
        }, { once: true });
        // Send headers and one byte, then never finish the JSON body.
        controller.enqueue(new TextEncoder().encode('{"choices":['));
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });

  await assert.rejects(
    () => client.chat(provider, request, { maxRetries: 0 }),
    (error: unknown) => errorCode(error) === 'timeout',
  );
  assert.equal(requestSignal?.aborted, true, 'the same signal must reach the body read');
});

test('chat cancellation: caller cancellation aborts an in-flight body read', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requestSignal = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        init?.signal?.addEventListener('abort', () => {
          stream.error(new DOMException('The operation was aborted', 'AbortError'));
        }, { once: true });
        stream.enqueue(new TextEncoder().encode('{"choices":['));
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });

  const pending = client.chat(provider, request, { signal: controller.signal, maxRetries: 0 });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof ModelError && error.code === 'cancelled' && error.retryable === false,
  );
  assert.equal(requestSignal?.aborted, true);
});

test('chat cancellation: a retry delay is interruptible and does not start another request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl = (async (): Promise<Response> => {
    calls += 1;
    throw new TypeError('offline');
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });

  const pending = client.chat(provider, request, {
    signal: controller.signal,
    maxRetries: 2,
    retryDelayMs: 10_000,
  });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof ModelError && error.code === 'cancelled',
  );
  assert.equal(calls, 1, 'cancellation must beat the retry timer');
});

test('chat cancellation: a pre-aborted call never reads credentials or starts fetch', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  let credentialReads = 0;
  const credentials = new MemoryCredentialStore();
  const get = credentials.get.bind(credentials);
  credentials.get = (ref) => { credentialReads += 1; return get(ref); };
  const fetchImpl = (async (): Promise<Response> => {
    calls += 1;
    return new Response('{}');
  }) as typeof fetch;
  const client = new ChatClient({ credentials, fetchImpl });

  await assert.rejects(
    () => client.chat({ ...provider, credentialRef: 'missing' }, request, {
      signal: controller.signal,
      maxRetries: 2,
    }),
    (error: unknown) => error instanceof ModelError && error.code === 'cancelled' && error.retryable === false,
  );
  assert.equal(credentialReads, 0, 'cancellation wins even over credential validation');
  assert.equal(calls, 0, 'fetch must not receive an already-aborted request');
});

test('chat timeout: a stalled error body keeps the deadline and timeout classification', async () => {
  let requestSignal: AbortSignal | undefined;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requestSignal = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
        }, { once: true });
        controller.enqueue(new TextEncoder().encode('{"error":'));
      },
    });
    return new Response(body, { status: 401, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });

  await assert.rejects(
    () => client.chat(provider, request, { maxRetries: 0 }),
    (error: unknown) => error instanceof ModelError && error.code === 'timeout' && error.retryable === true,
  );
  assert.equal(requestSignal?.aborted, true);
});

test('chat cancellation: a stalled error body is cancelled rather than reported as auth', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requestSignal = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        init?.signal?.addEventListener('abort', () => {
          stream.error(new DOMException('The operation was aborted', 'AbortError'));
        }, { once: true });
        stream.enqueue(new TextEncoder().encode('{"error":'));
      },
    });
    return new Response(body, { status: 401 });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });

  const pending = client.chat(provider, request, { signal: controller.signal, maxRetries: 0 });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof ModelError && error.code === 'cancelled' && error.retryable === false,
  );
  assert.equal(requestSignal?.aborted, true);
});

test('chat errors: an oversized provider error body is read bounded and cancelled', async () => {
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(1024).fill(65);
  const fetchImpl = (async (): Promise<Response> => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled > 4 * 1024 * 1024) {
          controller.close();
          return;
        }
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    return new Response(body, { status: 500 });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });

  await assert.rejects(
    () => client.chat(provider, request, { maxRetries: 0 }),
    (error: unknown) => {
      assert.ok(error instanceof ModelError);
      assert.equal(error.code, 'network');
      assert.ok(error.message.length < 500, 'the diagnostic excerpt stays short');
      return true;
    },
  );
  assert.ok(pulled <= MAX_HTTP_ERROR_BODY_BYTES + 8 * 1024, `pulled ${pulled} bytes from an unbounded error stream`);
  assert.equal(cancelled, true, 'the unread rest of the error stream is released');
});

test('group timeout: a stalled turn is cancelled and the round ends as timeout', async () => {
  // The controller exists before the round starts: with a 20 ms budget the
  // timeout can fire before invoke() runs under load, and a cancel that
  // landed on a not-yet-created controller would leave the turn hanging.
  const controller = new AbortController();
  let settled = false;
  const adapter: AgentAdapter = {
    id: 'stalled',
    capabilities: () => ['chat'],
    cancel: () => { controller.abort(); },
    invoke: async (): Promise<AgentReply> => new Promise<AgentReply>((_resolve, reject) => {
      const onAbort = (): void => {
        settled = true;
        const error = new Error('cancelled') as Error & { code: string };
        error.code = 'cancelled';
        reject(error);
      };
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
    }),
  };
  const engine = new GroupEngine({ adapter });
  const group = engine.createGroup({
    title: 'stalled', agentIds: ['a', 'b'], budget: { timeoutMs: 20 },
  });

  const result = await engine.runRound(group.id, human);
  assert.equal(settled, true, 'the timeout reached the in-flight adapter call');
  assert.equal(result.stopReason, 'timeout');
  assert.equal(result.turns, 0);
});

test('group stop: stop() reaches the active adapter and ends as cancelled', async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let cancelled = false;
  const adapter: AgentAdapter = {
    id: 'stalled',
    capabilities: () => ['chat'],
    cancel: () => {
      cancelled = true;
      started();
    },
    invoke: async (): Promise<AgentReply> => new Promise((_resolve, reject) => {
      ready.then(() => {
        const error = new Error('cancelled') as Error & { code: string };
        error.code = 'cancelled';
        reject(error);
      });
    }),
  };
  const engine = new GroupEngine({ adapter });
  const group = engine.createGroup({ title: 'stalled', agentIds: ['a', 'b'] });

  const pending = engine.runRound(group.id, human);
  await Promise.resolve();
  engine.stop(group.id);
  const result = await pending;
  assert.equal(cancelled, true);
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(result.turns, 0);
});

test('model adapter: cancel aborts the exact request signal passed to ChatClient', async () => {
  const registry = new ModelRegistry();
  const local = registry.addProvider({
    label: 'Local', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', local: true,
  });
  registry.addModel({ providerId: local.id, model: 'unlisted-local-model' });
  let requestSignal: AbortSignal | undefined;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requestSignal = init?.signal as AbortSignal | undefined;
    started();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      }, { once: true });
    });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({ providerId: local.id, model: 'unlisted-local-model' }),
  });

  const pending = adapter.invoke({
    agentId: 'a', prompt: 'x', context: '', skills: [], memories: [], remainingTokens: null,
  });
  await ready;
  adapter.cancel('a');
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof ModelError && error.code === 'cancelled',
  );
  assert.equal(requestSignal?.aborted, true);
  assert.equal(adapter.inflight.size, 0, 'cancellation cleans up the active invocation');
});

test('routing adapter: cancellation reaches the model adapter, not only the fallback', async () => {
  const fallback = new MockAgentAdapter();
  const chosen = new MockAgentAdapter();
  const router = new RoutingAgentAdapter({ fallback, selectFor: () => chosen });
  const request: AgentInvocation = {
    agentId: 'a', prompt: 'x', context: '', skills: [], memories: [], remainingTokens: null,
  };
  const pending = router.invoke(request);
  router.cancel('a');
  await pending;
  assert.deepEqual(fallback.cancelled, ['a']);
  assert.deepEqual(chosen.cancelled, ['a']);
});

// Regression (H4): two in-flight requests for the SAME agent must not overwrite
// each other's controller. With the old agent-keyed map the second invoke
// replaced the first entry, so cancel(agent) aborted request #2 and left #1
// running — asymmetric and order-dependent. Request-keyed entries make the
// outcome symmetric: every in-flight request of the agent is aborted, none is
// left behind, and the map drains completely.
test('model adapter: two concurrent requests for one agent — cancel aborts both, in any order', async () => {
  const registry = new ModelRegistry();
  const local = registry.addProvider({
    label: 'Local', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', local: true,
  });
  registry.addModel({ providerId: local.id, model: 'unlisted-local-model' });
  const signals: (AbortSignal | undefined)[] = [];
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signals.push(init?.signal as AbortSignal | undefined);
    started();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      }, { once: true });
    });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({ providerId: local.id, model: 'unlisted-local-model' }),
  });
  const req = {
    agentId: 'a', prompt: 'x', context: '', skills: [], memories: [], remainingTokens: null,
  };

  const p1 = adapter.invoke(req);
  const p2 = adapter.invoke(req);
  await ready; // both fetches started
  assert.equal(signals.length, 2, 'both requests must be in flight');
  assert.equal(adapter.inflight.size, 2, 'each in-flight request owns its own entry');

  adapter.cancel('a');
  const aborted = signals.filter((s) => s?.aborted);
  assert.equal(aborted.length, 2, 'cancel(agent) aborts every in-flight request of that agent');
  assert.equal(adapter.inflight.size, 0, 'cancellation cleans up every entry');
  await assert.rejects(() => p1, (e: unknown) => e instanceof ModelError && e.code === 'cancelled');
  await assert.rejects(() => p2, (e: unknown) => e instanceof ModelError && e.code === 'cancelled');
});

// Regression (H4, engine level): stop() on a group whose agent also has a turn
// running in another group must abort that agent's in-flight turn in the stopped
// group only. With the old agent-keyed map the surviving turn was whichever
// controller was written last — one round hung until the budget timeout instead
// of ending cancelled. Now stop() ends the stopped group's round promptly and
// leaves the other conversation running.
test('group engine: stop ends only the stopped group, a same-agent turn elsewhere keeps running', async () => {
  const registry = new ModelRegistry();
  const local = registry.addProvider({
    label: 'Local', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', local: true,
  });
  registry.addModel({ providerId: local.id, model: 'unlisted-local-model' });
  let started!: () => void;
  let release!: () => void;
  const startedP = new Promise<void>((resolve) => { started = resolve; });
  const releaseP = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    started();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      }, { once: true });
      // The second group's turn stays in flight until the test releases it.
      void releaseP.then(() => {
        _resolve(new Response(JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      });
    });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });
  const adapter = new ModelAgentAdapter({
    registry,
    client,
    modelFor: () => ({ providerId: local.id, model: 'unlisted-local-model' }),
  });
  const engine = new GroupEngine({ adapter });
  const g1 = engine.createGroup({ title: 'g1', agentIds: ['a', 'b'], budget: { timeoutMs: 60_000 } });
  const g2 = engine.createGroup({ title: 'g2', agentIds: ['a', 'c'], budget: { timeoutMs: 60_000 } });

  const p1 = engine.runRound(g1.id, human);
  const p2 = engine.runRound(g2.id, human);
  await startedP; // both groups have a turn in flight
  engine.stop(g1.id); // stop ONLY g1; g2 must be untouched
  const r1 = await p1;
  assert.equal(r1.stopReason, 'cancelled', 'stopped group ends cancelled without waiting out the timeout');

  // g2 was never stopped and its in-flight turn must still be alive, not
  // collateral damage of the agent-wide cancel.
  assert.equal(adapter.inflight.size, 1, 'the other group turn is still in flight');
  release();
  const r2 = await p2;
  assert.equal(r2.stopReason, 'completed', 'the other conversation finishes normally');
  assert.equal(r2.turns, 2, 'both of its members got to speak');
  assert.equal(adapter.inflight.size, 0, 'everything drained');
});

// Regression (H2): a deadline must never be the reason the process is still alive.
//
// Measured before the fix: a test whose assertion failed 27 ms into a round left the
// process running for 60.5 s — the provider timeout in `ChatClient.once()` was a
// ref'd timer, so Node waited out the whole deadline for work nobody was awaiting.
// That is a bad failure mode twice over: a red test run costs minutes, and a live
// round that the caller abandons pins the app's event loop for the full timeout.
//
// The assertion is on the timers the code creates, not on the global handle count:
// the test runner keeps timers of its own and counting all of them made this test
// depend on which other test ran first.
test('deadlines are unref\'d: starting a round adds no ref\'d timer', async () => {
  const registry = new ModelRegistry();
  const local = registry.addProvider({
    label: 'Local', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', local: true,
  });
  registry.addModel({ providerId: local.id, model: 'unlisted-local-model' });
  let started!: () => void;
  const startedP = new Promise<void>((resolve) => { started = resolve; });
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    started();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      }, { once: true });
    });
  }) as typeof fetch;
  const client = new ChatClient({ credentials: new MemoryCredentialStore(), fetchImpl });
  const adapter = new ModelAgentAdapter({
    registry, client, modelFor: () => ({ providerId: local.id, model: 'unlisted-local-model' }),
  });
  const engine = new GroupEngine({ adapter });
  // A long timeout on purpose: with a ref'd deadline this round could not end before
  // it fired, which is precisely the defect.
  const group = engine.createGroup({ title: 'g', agentIds: ['a', 'b'], budget: { timeoutMs: 60_000 } });

  const realSetTimeout = globalThis.setTimeout;
  const created: ReturnType<typeof setTimeout>[] = [];
  let pending: Promise<{ stopReason: string }>;
  try {
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = realSetTimeout(...args);
      created.push(timer);
      return timer;
    }) as typeof setTimeout;
    pending = engine.runRound(group.id, human);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  await startedP;

  // Both the provider deadline and the round deadline are live at this point.
  //
  // The ref state is snapshotted *before* the round is stopped, so the assertion
  // describes the deadlines as the code actually left them. The round is always
  // stopped and every captured timer cleared in `finally` before any assertion
  // runs: an assertion that throws with the round still live reproduces the very
  // hang it is meant to catch. `created.length >= 2` used to fail in 20 ms and then
  // leave the process waiting 60 s for a deadline nobody would ever clear.
  const liveCount = created.length;
  const refdCount = created.filter((timer) => timer.hasRef()).length;
  let result: { stopReason: string } | undefined;
  try {
    engine.stop(group.id);
    result = await pending;
  } finally {
    for (const timer of created) clearTimeout(timer);
  }

  assert.ok(liveCount >= 2, `expected the provider and round deadlines, saw ${liveCount}`);
  assert.equal(refdCount, 0, 'every deadline must be unref\'d or an abandoned round outlives its work');
  assert.equal(result?.stopReason, 'cancelled');
});

test('group engine: a second round for the same group is rejected while one is running', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const startedP = new Promise<void>((resolve) => { started = resolve; });
  const adapter: AgentAdapter = {
    id: 'gated',
    capabilities: () => ['chat'],
    cancel: () => release(),
    invoke: async (): Promise<AgentReply> => {
      started();
      await gate;
      return {
        body: 'ok',
        blocked: false,
        usage: { tokensIn: 1, tokensOut: 1, cost: 0 },
      };
    },
  };
  const engine = new GroupEngine({ adapter });
  const group = engine.createGroup({ title: 'serial', agentIds: ['a', 'b'] });

  const first = engine.runRound(group.id, human);
  await startedP;
  await assert.rejects(
    () => engine.runRound(group.id, { ...human, eventId: 'second' }),
    /already running/,
    'a concurrent round must not overwrite the active token or interleave messages',
  );
  release();
  const result = await first;
  assert.equal(result.turns, 2);
  assert.equal(result.stopReason, 'completed');
});
