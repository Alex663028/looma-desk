import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateLocalToken, tokenMatches, authorizeLocalRequest, PairRateLimiter,
  DEFAULT_PAIR_LIMIT,
} from '../src/host/local-auth.ts';
import {
  estimateTokens, selectContext, describeSelection, DEFAULT_CONTEXT_BUDGET,
} from '../src/core/conversation/context-budget.ts';
import type { Message } from '../src/contracts/domain.ts';

// --- local API token --------------------------------------------------------

test('auth: tokens are long, unique and URL-safe', () => {
  const a = generateLocalToken();
  const b = generateLocalToken();
  assert.notEqual(a, b, 'two launches must not share a token');
  assert.ok(a.length >= 40, `token was ${a.length} chars`);
  assert.match(a, /^[A-Za-z0-9_-]+$/, 'no characters that need escaping');
});

test('auth: comparison rejects wrong, empty and missing tokens', () => {
  const token = generateLocalToken();
  assert.equal(tokenMatches(token, token), true);
  assert.equal(tokenMatches(token, undefined), false);
  assert.equal(tokenMatches(token, null), false);
  assert.equal(tokenMatches(token, ''), false);
  assert.equal(tokenMatches(token, `${token}x`), false);
  // A same-length but different token must not pass.
  assert.equal(tokenMatches(token, 'a'.repeat(token.length)), false);
});

test('auth: a request without a valid token is refused with 401', () => {
  const token = generateLocalToken();
  const noHeader = authorizeLocalRequest(token, undefined, '/api/invoke');
  assert.equal(noHeader.allowed, false);
  assert.equal(noHeader.status, 401);

  const wrong = authorizeLocalRequest(token, 'nope', '/api/invoke');
  assert.equal(wrong.status, 401);

  const good = authorizeLocalRequest(token, token, '/api/invoke');
  assert.equal(good.allowed, true);
  assert.equal(good.status, 200);
});

test('auth: an unconfigured token refuses rather than opening up', () => {
  const decision = authorizeLocalRequest('', 'anything', '/api/invoke');
  assert.equal(decision.allowed, false, 'fail closed');
  assert.equal(decision.status, 503);
});

test('auth: health probes stay reachable so a supervisor can probe', () => {
  const token = generateLocalToken();
  const health = authorizeLocalRequest(token, undefined, '/api/health', ['/api/health']);
  assert.equal(health.allowed, true);
  // But the same missing token on the API is still refused.
  assert.equal(authorizeLocalRequest(token, undefined, '/api/invoke', ['/api/health']).allowed, false);
});

// --- pairing rate limiting --------------------------------------------------

test('pairing: five failures in a minute lock the client out', () => {
  let now = 1_000_000;
  const limiter = new PairRateLimiter({}, () => now);
  const key = '10.0.0.9';

  for (let i = 0; i < DEFAULT_PAIR_LIMIT.maxAttempts; i += 1) {
    assert.equal(limiter.check(key).allowed, true, `attempt ${i + 1} allowed`);
    limiter.recordFailure(key);
  }
  const verdict = limiter.check(key);
  assert.equal(verdict.allowed, false, 'the sixth attempt is refused');
  assert.ok(verdict.retryAfterMs > 0);
});

test('pairing: the lockout expires and attempts are allowed again', () => {
  let now = 1_000_000;
  const limiter = new PairRateLimiter({ maxAttempts: 2, windowMs: 1000, lockoutMs: 5000 }, () => now);
  const key = 'a';
  limiter.recordFailure(key);
  limiter.recordFailure(key);
  assert.equal(limiter.check(key).allowed, false);

  now += 5001;
  assert.equal(limiter.check(key).allowed, true, 'after the lockout the client may retry');
});

test('pairing: a success clears the counter', () => {
  let now = 1_000_000;
  const limiter = new PairRateLimiter({ maxAttempts: 3 }, () => now);
  const key = 'b';
  limiter.recordFailure(key);
  limiter.recordFailure(key);
  limiter.recordSuccess(key);
  // A fresh budget of three is available again.
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.check(key).allowed, true);
    limiter.recordFailure(key);
  }
  assert.equal(limiter.check(key).allowed, false);
});

test('pairing: clients are limited independently', () => {
  let now = 1_000_000;
  const limiter = new PairRateLimiter({ maxAttempts: 1, lockoutMs: 60_000 }, () => now);
  limiter.recordFailure('attacker');
  assert.equal(limiter.check('attacker').allowed, false);
  assert.equal(limiter.check('honest-user').allowed, true, 'one bad client must not lock everyone out');
});

test('pairing: pruning does not grow forever', () => {
  let now = 1_000_000;
  const limiter = new PairRateLimiter({ maxAttempts: 5, windowMs: 1000, lockoutMs: 1000 }, () => now);
  for (let i = 0; i < 50; i += 1) limiter.recordFailure(`client-${i}`);
  assert.equal(limiter.attempts.size, 50);
  now += 10_000;
  limiter.pruneAll();
  assert.equal(limiter.attempts.size, 0, 'stale buckets are dropped');
});

// --- context budget ---------------------------------------------------------

const NAMES = { a1: 'Ada', a2: 'Bo' } as const;

function msg(i: number, body: string, author?: Partial<Message['author']>): Message {
  return {
    id: `m${i}`, eventId: `e${i}`, groupId: 'g',
    author: { kind: 'agent', agentId: 'a1', ...author } as Message['author'],
    body, kind: 'text', replyTo: null, mentions: [], createdAt: i, usage: null, inert: false,
  };
}

test('context: token estimate is conservative but sane', () => {
  assert.equal(estimateTokens(''), 1, 'never zero, so an empty message still costs');
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('a'.repeat(400)), 100);
});

test('context: CJK text counts about one token per character', () => {
  // Four characters per token undercounted Chinese by 2.5–4x, which made both the
  // cost cap and the context budget looser than they claimed to be.
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens('中'.repeat(100)), 100);
  assert.equal(estimateTokens('abcd中文'), 3);
});

test('context: short history is sent whole', () => {
  const messages = [msg(1, 'hello'), msg(2, 'hi there')];
  const selection = selectContext(messages, NAMES, { maxTokens: 10_000, keepRecent: 2, reserveForReply: 0 });
  assert.equal(selection.dropped, 0);
  assert.equal(selection.messages.length, 2);
  assert.equal(selection.stopReason, 'fits');
  assert.match(selection.text, /hello/);
  assert.doesNotMatch(describeSelection(selection), /trimmed/);
});

test('context: an overlong history is trimmed from the oldest end', () => {
  const messages = Array.from({ length: 50 }, (_, i) => msg(i, 'x'.repeat(400)));
  const selection = selectContext(messages, NAMES, { maxTokens: 500, keepRecent: 2, reserveForReply: 100 });
  assert.ok(selection.dropped > 0, 'older messages were dropped');
  assert.equal(selection.stopReason, 'budget');
  // The newest message must always survive: losing it would lose the question.
  assert.equal(selection.messages[selection.messages.length - 1]?.id, 'm49');
  assert.match(describeSelection(selection), /trimmed/);
});

test('context: the recent floor survives even when it alone exceeds the budget', () => {
  const messages = Array.from({ length: 10 }, (_, i) => msg(i, 'y'.repeat(4000)));
  const selection = selectContext(messages, NAMES, { maxTokens: 100, keepRecent: 3, reserveForReply: 0 });
  assert.ok(selection.messages.length >= 3, 'the floor is kept so the prompt is never empty');
  assert.equal(selection.stopReason, 'keep-recent-floor');
  assert.match(describeSelection(selection), /exceed the budget/);
});

test('context: empty history produces an empty selection, not a crash', () => {
  const selection = selectContext([], NAMES);
  assert.equal(selection.messages.length, 0);
  assert.equal(selection.text, '');
  assert.equal(selection.dropped, 0);
  assert.doesNotThrow(() => describeSelection(selection));
});

test('context: the reply reserve shrinks the usable history', () => {
  const messages = Array.from({ length: 20 }, (_, i) => msg(i, 'z'.repeat(400)));
  const generous = selectContext(messages, NAMES, { maxTokens: 4000, keepRecent: 1, reserveForReply: 0 });
  const reserved = selectContext(messages, NAMES, { maxTokens: 4000, keepRecent: 1, reserveForReply: 3000 });
  assert.ok(reserved.messages.length < generous.messages.length, 'reserving reply tokens trims more');
});

test('context: message authors are labelled for the model', () => {
  const messages = [
    msg(1, 'q', { kind: 'human' }),
    msg(2, 'a', { kind: 'agent', agentId: 'a2' }),
  ];
  const selection = selectContext(messages, NAMES, { maxTokens: 10_000 });
  assert.match(selection.text, /^user: q/);
  // A known agent is labelled with its name, which reads better than a generic role.
  assert.match(selection.text, /Bo: a/);

  // An unknown agent falls back to a role label rather than an undefined id.
  const unknown = selectContext([msg(1, 'x', { kind: 'agent', agentId: 'nobody' })], NAMES, { maxTokens: 10_000 });
  assert.match(unknown.text, /assistant: x/);
});

test('context: defaults are bounded and leave room for a reply', () => {
  assert.ok(DEFAULT_CONTEXT_BUDGET.maxTokens > 1000);
  assert.ok(DEFAULT_CONTEXT_BUDGET.reserveForReply < DEFAULT_CONTEXT_BUDGET.maxTokens);
  assert.ok(DEFAULT_CONTEXT_BUDGET.keepRecent > 0);
  assert.ok(DEFAULT_CONTEXT_BUDGET.digestMaxTokens > 0, 'compaction gets its own small budget');
});

// --- context compaction -----------------------------------------------------

test('context: trimmed history is summarized instead of silently vanishing', () => {
  const messages = Array.from({ length: 40 }, (_, i) =>
    msg(i, `topic-${i} ${'detail '.repeat(60)}`, i === 0 ? { kind: 'human' } : undefined));
  const selection = selectContext(messages, NAMES, {
    maxTokens: 800, keepRecent: 2, reserveForReply: 100, digestMaxTokens: 120,
  });

  assert.ok(selection.dropped > 0);
  assert.ok(selection.summarized > 0, 'the dropped prefix contributes to the digest');
  assert.ok(selection.digestTokens > 0);
  assert.ok(selection.digestTokens <= 120, `digest used ${selection.digestTokens} tokens`);
  assert.match(selection.text, /^\[earlier context summary\]/, 'the digest is labelled, not passed off as verbatim');
  assert.match(selection.text, /topic-0/, 'the oldest message is at least referenced');
  assert.ok(selection.text.includes('topic-39'), 'the newest message stays verbatim');
  assert.match(describeSelection(selection), /summarized/);
  // The digest is paid for from the same budget, not bolted on top of it.
  assert.ok(selection.estimatedTokens <= 800 - 100, `total ${selection.estimatedTokens} exceeded the budget`);
});

test('context: compaction is deterministic', () => {
  const messages = Array.from({ length: 30 }, (_, i) => msg(i, `line-${i} ${'x'.repeat(300)}`));
  const config = { maxTokens: 600, keepRecent: 2, reserveForReply: 50, digestMaxTokens: 100 };
  const first = selectContext(messages, NAMES, config);
  const second = selectContext(messages, NAMES, config);
  assert.equal(first.text, second.text);
  assert.equal(first.summarized, second.summarized);
  assert.equal(first.digestTokens, second.digestTokens);
});

test('context: a history that fits is never rewritten', () => {
  const messages = [msg(1, 'one'), msg(2, 'two')];
  const selection = selectContext(messages, NAMES, { maxTokens: 10_000 });
  assert.equal(selection.summarized, 0);
  assert.equal(selection.digestTokens, 0);
  assert.doesNotMatch(selection.text, /earlier context summary/);
  assert.equal(selection.text, 'Ada: one\nAda: two');
});

test('context: the digest budget can be switched off', () => {
  const messages = Array.from({ length: 30 }, (_, i) => msg(i, 'z'.repeat(400)));
  const selection = selectContext(messages, NAMES, {
    maxTokens: 500, keepRecent: 2, reserveForReply: 100, digestMaxTokens: 0,
  });
  assert.ok(selection.dropped > 0);
  assert.equal(selection.summarized, 0);
  assert.equal(selection.digestTokens, 0);
  assert.equal(selection.text, selection.messages.map((m) => `Ada: ${m.body}`).join('\n'));
});
