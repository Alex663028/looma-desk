import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupEngine, type RoundEndedSummary } from '../src/core/conversation/group-engine.ts';
import { MockAgentAdapter } from '../src/core/adapters/agent-adapter.ts';
import { shouldNotify, formatRoundNotice } from '../src/core/notifications/policy.ts';

const payload = {
  groupTitle: 'Product room',
  reason: 'completed' as const,
  detail: null,
  lastReply: 'The release notes are ready.\nSecond line.',
};

test('notifications: a focused window is not interrupted', () => {
  const state = { enabled: true, supported: true, windowVisible: true, windowFocused: true };
  assert.equal(shouldNotify(state, payload), false);
});

test('notifications: hidden, minimized or unfocused windows are notified', () => {
  const base = { enabled: true, supported: true };
  assert.equal(shouldNotify({ ...base, windowVisible: false, windowFocused: false }, payload), true);
  assert.equal(shouldNotify({ ...base, windowVisible: false, windowFocused: true }, payload), true);
  assert.equal(shouldNotify({ ...base, windowVisible: true, windowFocused: false }, payload), true);
});

test('notifications: opt-out and unsupported systems stay quiet', () => {
  const state = { enabled: false, supported: true, windowVisible: false, windowFocused: false };
  assert.equal(shouldNotify(state, payload), false);
  assert.equal(shouldNotify({ ...state, enabled: true, supported: false }, payload), false);
});

test('notifications: a user-requested stop is not announced back', () => {
  const state = { enabled: true, supported: true, windowVisible: false, windowFocused: false };
  assert.equal(shouldNotify(state, { ...payload, reason: 'cancelled' }), false);
});

test('notifications: failures still notify, with their detail', () => {
  const state = { enabled: true, supported: true, windowVisible: false, windowFocused: false };
  assert.equal(shouldNotify(state, { ...payload, reason: 'adapter-blocked' }), true);
  const notice = formatRoundNotice({
    ...payload,
    reason: 'adapter-blocked',
    detail: 'auth: the provider rejected the API key',
    lastReply: null,
  });
  assert.match(notice.title, /Product room/);
  assert.match(notice.body, /auth: the provider rejected the API key/);
});

test('notifications: the body is a single collapsed excerpt', () => {
  const notice = formatRoundNotice({ ...payload, lastReply: 'x'.repeat(500) });
  assert.equal(notice.body.includes('\n'), true, 'reason line stays separate from the excerpt');
  const excerpt = notice.body.split('\n')[1] ?? '';
  assert.ok(excerpt.length <= 140, `excerpt was ${excerpt.length} chars`);
  assert.match(excerpt, /…$/);
  assert.doesNotMatch(excerpt, /  /, 'newlines and runs of spaces collapse');
});

test('notifications: an empty group title still produces a usable title', () => {
  const notice = formatRoundNotice({ ...payload, groupTitle: '   ' });
  assert.equal(notice.title, 'Round ended');
});

// --- engine hook ------------------------------------------------------------

test('notifications: a finished round reports one summary with its last reply', async () => {
  const summaries: RoundEndedSummary[] = [];
  const engine = new GroupEngine({
    adapter: new MockAgentAdapter(),
    onRoundEnded: (summary) => summaries.push(summary),
  });
  const group = engine.createGroup({ title: 'Product room', agentIds: ['a1', 'a2'] });
  const result = await engine.runRound(group.id, {
    eventId: 'evt-1', author: { kind: 'human' }, body: 'Ship it', mentions: [],
  });

  assert.equal(summaries.length, 1, 'exactly one notification per round');
  const summary = summaries[0]!;
  assert.equal(summary.groupId, group.id);
  assert.equal(summary.groupTitle, 'Product room');
  assert.equal(summary.reason, result.stopReason);
  assert.equal(summary.turns, result.turns);
  assert.ok(summary.turns > 0);
  assert.equal(summary.lastReply, result.messages[result.messages.length - 1]?.body);
});

test('notifications: a failing hook cannot fail the round', async () => {
  const engine = new GroupEngine({
    adapter: new MockAgentAdapter(),
    onRoundEnded: () => { throw new Error('no notification service'); },
  });
  const group = engine.createGroup({ title: 'Product room', agentIds: ['a1', 'a2'] });
  const result = await engine.runRound(group.id, {
    eventId: 'evt-1', author: { kind: 'human' }, body: 'Ship it', mentions: [],
  });
  assert.equal(result.stopReason, 'completed');
  assert.ok(result.turns > 0);
});
