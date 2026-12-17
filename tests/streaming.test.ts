import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatClient, MAX_RESPONSE_CHARS } from '../src/core/models/chat-client.ts';
import { MemoryCredentialStore } from '../src/core/models/credentials.ts';
import { ModelRegistry } from '../src/core/models/registry.ts';
import { GroupEngine } from '../src/core/conversation/group-engine.ts';
import type { AgentAdapter, AgentInvocation, AgentReply } from '../src/core/adapters/agent-adapter.ts';

/** A response body that arrives in the exact chunks a provider would send. */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function provider(
  protocol: 'openai-chat' | 'anthropic-messages' = 'openai-chat',
  timeoutMs?: number,
) {
  const registry = new ModelRegistry(() => 1000);
  return registry.addProvider({
    label: 'Fake',
    protocol,
    baseUrl: 'https://example.test/v1',
    local: true,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

function clientAccepting(responses: Response[]): { client: ChatClient; calls: () => number } {
  let calls = 0;
  const client = new ChatClient({
    credentials: new MemoryCredentialStore(),
    fetchImpl: async () => {
      const next = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      return next!;
    },
  });
  return { client, calls: () => calls };
}

const REQUEST = { model: 'test-model', messages: [{ role: 'user' as const, content: 'hi' }] };

test('stream: openai deltas arrive in order and the request asks for a stream', async () => {
  let sentBody: Record<string, unknown> = {};
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[{"delta":{"content":"!"}}],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n',
    'data: [DONE]\n\n',
  ];
  const client = new ChatClient({
    credentials: new MemoryCredentialStore(),
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse(chunks);
    },
  });
  const deltas: string[] = [];
  const out = await client.chat(provider(), REQUEST, { onDelta: (d) => deltas.push(d) });

  assert.equal(sentBody['stream'], true);
  assert.deepEqual(deltas, ['Hel', 'lo', '!']);
  assert.equal(out.text, 'Hello!');
  assert.equal(out.finishReason, 'stop');
  assert.equal(out.usage.tokensIn, 12);
  assert.equal(out.usage.tokensOut, 3);
});

test('stream: an event split across network chunks is reassembled', async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"con',
    'tent":"split"}}]}\n\ndata: {"choices":[{"delta":{"content":" answer"}}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const { client } = clientAccepting([sseResponse(chunks)]);
  const deltas: string[] = [];
  const out = await client.chat(provider(), REQUEST, { onDelta: (d) => deltas.push(d) });
  assert.equal(out.text, 'split answer');
  assert.deepEqual(deltas, ['split', ' answer']);
});

test('stream: anthropic typed events become text and measured usage', async () => {
  const chunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":30,"output_tokens":0}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Bon"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"jour"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  const { client } = clientAccepting([sseResponse(chunks)]);
  const deltas: string[] = [];
  const out = await client.chat(provider('anthropic-messages'), REQUEST, {
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(out.text, 'Bonjour');
  assert.equal(out.model, 'claude-test');
  assert.equal(out.finishReason, 'end_turn');
  assert.equal(out.usage.tokensIn, 30);
  assert.equal(out.usage.tokensOut, 9);
  assert.deepEqual(deltas, ['Bon', 'jour']);
});

test('stream: a runtime that answers with plain JSON still reaches the view', async () => {
  const { client } = clientAccepting([jsonResponse({
    model: 'test-model',
    choices: [{ message: { content: 'whole answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  })]);
  const deltas: string[] = [];
  const out = await client.chat(provider(), REQUEST, { onDelta: (d) => deltas.push(d) });
  assert.equal(out.text, 'whole answer');
  assert.deepEqual(deltas, ['whole answer']);
});

test('stream: a failure after visible text is not retried into a duplicate answer', async () => {
  const encoder = new TextEncoder();
  // Emits one fragment, then fails with the same AbortError a request deadline
  // produces. That error is retryable, so this also proves the retry is
  // suppressed once text has reached the view.
  let pulled = 0;
  const stalled = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled++ === 0) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        return;
      }
      const error = new Error('stream aborted');
      error.name = 'AbortError';
      controller.error(error);
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const { client, calls } = clientAccepting([stalled, sseResponse(['data: [DONE]\n\n'])]);
  const deltas: string[] = [];

  await assert.rejects(
    () => client.chat(provider(), REQUEST, { onDelta: (d) => deltas.push(d) }),
    (e: unknown) => {
      assert.equal((e as { code?: string }).code, 'timeout');
      return true;
    },
  );
  assert.deepEqual(deltas, ['partial'], 'only the first attempt reached the view');
  assert.equal(calls(), 1, 'a retry would append a second answer to the first');
});

test('stream: an empty stream is a bad response, not an empty reply', async () => {
  const { client } = clientAccepting([sseResponse(['data: [DONE]\n\n'])]);
  await assert.rejects(
    () => client.chat(provider(), REQUEST, { onDelta: () => {} }),
    (e: unknown) => (e as { code?: string }).code === 'bad-response',
  );
});

test('stream: an endless provider is cut off at the response size limit', async () => {
  const chunk = 'x'.repeat(800_000);
  const event = `data: {"choices":[{"delta":{"content":"${chunk}"}}]}\n\n`;
  const { client } = clientAccepting([sseResponse([event, event, event, event])]);
  const deltas: string[] = [];
  await assert.rejects(
    () => client.chat(provider(), REQUEST, { onDelta: (d) => deltas.push(d) }),
    (e: unknown) => {
      assert.equal((e as { code?: string }).code, 'bad-response');
      assert.match((e as Error).message, /exceeded/);
      return true;
    },
  );
  assert.ok(deltas.join('').length <= MAX_RESPONSE_CHARS, 'no delta past the limit is shown');
  assert.equal(deltas.length, 2, 'only the chunks that fit were emitted');
});

test('response: an oversized non-streamed answer is refused too', async () => {
  const { client } = clientAccepting([jsonResponse({
    choices: [{ message: { content: 'y'.repeat(MAX_RESPONSE_CHARS + 1) }, finish_reason: 'stop' }],
  })]);
  await assert.rejects(
    () => client.chat(provider(), REQUEST, { maxRetries: 0 }),
    (e: unknown) => {
      assert.equal((e as { code?: string }).code, 'bad-response');
      assert.match((e as Error).message, /exceeded/);
      return true;
    },
  );
});

test('errors: a provider error body cannot echo the API key back', async () => {
  const secret = 'sk-live-secret-value-123456';
  const creds = new MemoryCredentialStore();
  creds.set('k', secret);
  const client = new ChatClient({
    credentials: creds,
    fetchImpl: async () => new Response(JSON.stringify({
      error: `invalid key ${secret}`,
      authorization: `Bearer ${secret}`,
      hint: 'sk-other-token-abcdef123456',
    }), { status: 401, headers: { 'content-type': 'application/json' } }),
  });
  const registry = new ModelRegistry(() => 1000);
  const p = registry.addProvider({
    label: 'Fake', protocol: 'openai-chat', baseUrl: 'https://example.test/v1', credentialRef: 'k',
  });
  await assert.rejects(
    () => client.chat(p, REQUEST, { maxRetries: 0 }),
    (e: unknown) => {
      const message = (e as Error).message;
      assert.equal((e as { code?: string }).code, 'auth');
      assert.ok(!message.includes(secret), 'the configured key is not in the error');
      assert.ok(!message.includes(secret.slice(-6)), 'not even a suffix survives');
      assert.ok(!message.includes('sk-other'), 'a token-shaped error body is scrubbed too');
      assert.match(message, /\[redacted\]/);
      return true;
    },
  );
});

/** Emits two fragments and resolves with the same text, like a real streaming adapter. */
class StreamingAdapter implements AgentAdapter {
  id = 'streaming';
  seenLive: string[] = [];
  capabilities(): string[] {
    return ['chat', 'streaming:true'];
  }
  async invoke(request: AgentInvocation): Promise<AgentReply> {
    request.onDelta?.('Hel');
    request.onDelta?.('lo');
    return {
      body: 'Hello',
      usage: { tokensIn: 10, tokensOut: 2, cost: 0, costEstimated: true },
      blocked: false,
    };
  }
  cancel(): void {}
}

test('stream: the engine exposes the answer so far and clears it when the turn ends', async () => {
  const adapter = new StreamingAdapter();
  const reports: { agentId: string; text: string }[] = [];
  const engine = new GroupEngine({
    adapter,
    clock: () => 1000,
    onAgentDelta: (agentId, text) => reports.push({ agentId, text }),
  });
  const group = engine.createGroup({
    title: 'Stream room',
    agentIds: ['a1', 'a2'],
    turnPolicy: { maxTurnsPerRound: 1 },
  });

  // Read the live view from inside the adapter callback, where a polling host
  // would also see it.
  adapter.invoke = async (request: AgentInvocation): Promise<AgentReply> => {
    request.onDelta?.('Hel');
    adapter.seenLive.push(engine.liveFor(group.id)?.text ?? '');
    request.onDelta?.('lo');
    adapter.seenLive.push(engine.liveFor(group.id)?.text ?? '');
    return {
      body: 'Hello',
      usage: { tokensIn: 10, tokensOut: 2, cost: 0, costEstimated: true },
      blocked: false,
    };
  };

  const result = await engine.runRound(group.id, {
    eventId: 'evt-stream', author: { kind: 'human' }, body: 'go', mentions: [],
  });

  assert.equal(result.turns, 1);
  assert.deepEqual(adapter.seenLive, ['Hel', 'Hello']);
  assert.deepEqual(reports, [
    { agentId: 'a1', text: 'Hel' },
    { agentId: 'a1', text: 'Hello' },
  ]);
  assert.equal(engine.liveFor(group.id), null);
  assert.equal(result.messages.at(-1)?.body, 'Hello');
});
