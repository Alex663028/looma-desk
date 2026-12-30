import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCost, formatTokens, formatRelativeTime, formatUntil, formatAgentState, toneForAgentState,
  formatStopReason, truncate,
} from '../src/renderer/view-model/format.ts';
import {
  agentNameMap, projectTimeline, summarizeGroup, groupIntoRounds, filterTimeline,
} from '../src/renderer/view-model/thread.ts';
import {
  EMPTY_COMPOSER, canSend, beginSend, sendSucceeded, sendFailed, retry, updateText,
  toggleMention, extractMentions,
} from '../src/renderer/view-model/composer.ts';
import {
  buildRemoteConsole, isElevated, labelCapability, projectDevices, projectAudit,
} from '../src/renderer/view-model/remote-view.ts';
import {
  budgetFieldsFor, groupBudgetStatus, parseBudgetFields, raiseFields, remainingTokens,
  type BudgetFields,
} from '../src/renderer/view-model/budget.ts';
import { conversationUsageRows } from '../src/renderer/view-model/usage-view.ts';
import type { Agent, Group, GroupBudget, Message, TrustedDevice, AuditRecord, UsageEntry } from '../src/contracts/domain.ts';
import { getLocale, setLocale } from '../src/renderer/view-model/i18n.ts';

// These expectations are English unless a test explicitly selects Chinese.
// Isolation is required because the full suite runs with shared module state.
const previousLocale = getLocale();
beforeEach(() => setLocale('en'));
afterEach(() => setLocale(previousLocale));

const model = { provider: 'local', model: 'x', parameters: {} };

function agent(id: string, name: string, state: Agent['state'] = 'idle'): Agent {
  return {
    id, displayName: name, avatarRef: null, persona: '', model,
    tools: { allowed: [], denied: [] }, skills: [], memoryScope: 'default',
    budgetLimit: null, state, createdAt: 0, updatedAt: 0,
  };
}

function msg(id: string, body: string, at: number, author: Message['author'], extra: Partial<Message> = {}): Message {
  return {
    id, eventId: id, groupId: 'g1', author, body, kind: 'text',
    replyTo: null, mentions: [], createdAt: at, usage: null, inert: false, ...extra,
  };
}

test('format: cost and tokens are machine-made but readable', () => {
  assert.equal(formatCost(0), '$0.00');
  assert.equal(formatCost(0.0042), '$0.0042');
  assert.equal(formatCost(0.5), '$0.500');
  assert.equal(formatCost(12.345), '$12.35');
  assert.equal(formatCost(Number.NaN), '—');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1500), '1.5k');
  assert.equal(formatTokens(25_000), '25k');
  assert.equal(formatTokens(2_400_000), '2.4M');
});

test('format: relative time has a stable vocabulary', () => {
  const now = 1_000_000;
  assert.equal(formatRelativeTime(now, now), 'just now');
  assert.equal(formatRelativeTime(now - 30_000, now), '30s ago');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h ago');
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), '2d ago');
  // Clock skew must not produce negative ages.
  assert.equal(formatRelativeTime(now + 5000, now), 'just now');
});

test('format: a future instant reads as a wait, not as just now', () => {
  const now = 1_000_000;
  // A scheduled trigger's next run is ahead of `now`; the past-tense helper clamped it
  // to "just now", which is what the trigger list used to show for every schedule.
  assert.equal(formatUntil(now + 25_000, now), 'in 25s');
  assert.equal(formatUntil(now + 5 * 60_000, now), 'in 5m');
  assert.equal(formatUntil(now + 3 * 3600_000, now), 'in 3h');
  assert.equal(formatUntil(now, now), 'right now');
  assert.equal(formatUntil(now - 5000, now), 'right now');
});

test('format: one status vocabulary across the UI', () => {
  assert.equal(formatAgentState('awaiting-input'), 'Awaiting input');
  assert.equal(toneForAgentState('blocked'), 'danger');
  assert.equal(toneForAgentState('running'), 'active');
  assert.equal(toneForAgentState('paused'), 'muted');
  assert.equal(formatStopReason('budget'), 'Budget reached');
  assert.equal(formatStopReason('weird'), 'weird');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('ab', 4), 'ab');
});

test('thread: projects a timeline with author names and usage', () => {
  const names = agentNameMap([agent('a1', 'Writer'), agent('a2', 'Coder')]);
  const rows = projectTimeline(
    [
      msg('m1', 'Ship it', 1, { kind: 'human' }),
      msg('m2', 'On it', 2, { kind: 'agent', agentId: 'a1' }, {
        usage: { tokensIn: 100, tokensOut: 20, cost: 0.002 },
      }),
    ],
    names,
    { formatCost, formatTokens },
  );
  assert.equal(rows[0]?.authorLabel, 'You');
  assert.equal(rows[1]?.authorLabel, 'Writer');
  assert.equal(rows[1]?.kind, 'agent');
  assert.match(rows[1]?.usageLabel ?? '', /100→20 tok/);
});

test('thread: resolves reply references for quoting', () => {
  const rows = projectTimeline(
    [
      msg('m1', 'Original question', 1, { kind: 'human' }),
      msg('m2', 'Answer', 2, { kind: 'agent', agentId: 'a1' }, { replyTo: 'm1' }),
    ],
    {},
  );
  assert.equal(rows[1]?.isReply, true);
  assert.equal(rows[1]?.replyToBody, 'Original question');
  assert.equal(rows[0]?.isReply, false);
});

test('thread: unknown agent id degrades to the id, never blank', () => {
  const rows = projectTimeline([msg('m1', 'x', 1, { kind: 'agent', agentId: 'ghost' })], {});
  assert.equal(rows[0]?.authorLabel, 'ghost');
});

test('thread: summarises a group with budget label', () => {
  const group: Group = {
    id: 'g1', title: 'Room',
    members: [
      { agentId: 'a1', joinedAt: 0, role: 'member' },
      { agentId: 'a2', joinedAt: 0, role: 'member' },
    ],
    turnPolicy: { kind: 'round-robin', hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 3 },
    budget: { maxTokens: 10_000, maxCost: 1.5, maxTurns: null, timeoutMs: null },
    contextWindow: 'all', recentLimit: 20, createdAt: 0, updatedAt: 0,
  };
  const s = summarizeGroup(group, [msg('m1', 'hello', 5, { kind: 'human' })], formatCost);
  assert.equal(s.memberCount, 2);
  assert.equal(s.messageCount, 1);
  assert.equal(s.lastPreview, 'hello');
  assert.match(s.budgetLabel, /10000 tok cap/);
  assert.match(s.budgetLabel, /\$1\.50 cap/);

  const empty = summarizeGroup(group, [], formatCost);
  assert.equal(empty.lastPreview, 'No messages yet');
  assert.equal(empty.lastActivityAt, null);
  const noCap = summarizeGroup({ ...group, budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null } }, [], formatCost);
  assert.equal(noCap.budgetLabel, 'No budget cap');
});

test('thread: rounds split on human messages', () => {
  const names = {};
  const rows = projectTimeline(
    [
      msg('m1', 'u1', 1, { kind: 'human' }),
      msg('m2', 'a1', 2, { kind: 'agent', agentId: 'a' }),
      msg('m3', 'a2', 3, { kind: 'agent', agentId: 'b' }),
      msg('m4', 'u2', 4, { kind: 'human' }),
    ],
    names,
  );
  const rounds = groupIntoRounds(rows);
  assert.deepEqual(rounds, [{ startIndex: 0, size: 3 }, { startIndex: 3, size: 1 }]);
});

test('thread: search filters by body and author', () => {
  const rows = projectTimeline(
    [
      msg('m1', 'deploy window', 1, { kind: 'human' }),
      msg('m2', 'unrelated', 2, { kind: 'agent', agentId: 'a1' }),
    ],
    { a1: 'Writer' },
  );
  assert.equal(filterTimeline(rows, 'deploy').length, 1);
  assert.equal(filterTimeline(rows, 'writer').length, 1);
  assert.equal(filterTimeline(rows, '   ').length, 2);
});

test('composer: cannot send empty or while sending', () => {
  assert.equal(canSend(EMPTY_COMPOSER), false);
  const typed = updateText(EMPTY_COMPOSER, 'hello');
  assert.equal(canSend(typed), true);
  const sending = beginSend(typed, () => 'evt-1');
  assert.equal(canSend(sending), false);
});

test('composer: event id is stable across a retry (no duplicate message)', () => {
  let n = 0;
  const make = () => `evt-${++n}`;
  const typed = updateText(EMPTY_COMPOSER, 'hello');
  const first = beginSend(typed, make);
  assert.equal(first.eventId, 'evt-1');
  const failed = sendFailed(first, 'network down');
  assert.equal(failed.text, 'hello', 'draft is preserved on failure');
  const retried = retry(failed);
  assert.equal(retried.eventId, 'evt-1', 'retry reuses the same idempotency key');
  assert.equal(n, 1, 'no new id was generated');
});

test('composer: editing after a failure starts a new intent', () => {
  let n = 0;
  const make = () => `evt-${++n}`;
  const first = beginSend(updateText(EMPTY_COMPOSER, 'hello'), make);
  const failed = sendFailed(first, 'boom');
  const edited = updateText(failed, 'hello, fixed');
  assert.equal(edited.eventId, null, 'old id released when the text changes');
  assert.equal(edited.status, 'idle');
  const second = beginSend(edited, make);
  assert.equal(second.eventId, 'evt-2');
});

test('composer: success clears the draft and remembers the sent id', () => {
  const first = beginSend(updateText(EMPTY_COMPOSER, 'hello'), () => 'evt-9');
  const done = sendSucceeded(first);
  assert.equal(done.text, '');
  assert.equal(done.status, 'sent');
  assert.equal(done.lastSentEventId, 'evt-9');
});

test('composer: second message after success gets a fresh event id', () => {
  let n = 0; const make = () => `evt-${++n}`;
  const first = beginSend(updateText(EMPTY_COMPOSER, 'one'), make);
  const done = sendSucceeded(first);
  const second = beginSend(updateText(done, 'two'), make);
  assert.equal(second.eventId, 'evt-2');
  assert.notEqual(second.eventId, first.eventId);
});

test('composer: mention toggles and detection', () => {
  const s = toggleMention(EMPTY_COMPOSER, 'agent-1');
  assert.deepEqual(s.mentions, ['agent-1']);
  assert.deepEqual(toggleMention(s, 'agent-1').mentions, []);
  assert.deepEqual(extractMentions('hey @Writer take this', { 'a1': 'Writer' }), ['a1']);
  assert.deepEqual(extractMentions('no mentions', { 'a1': 'Writer' }), []);
});

function device(over: Partial<TrustedDevice> = {}): TrustedDevice {
  return {
    id: 'd1', label: 'phone', publicKey: 'k', pairedAt: 1000, lastSeenAt: 2000,
    revoked: false, grants: ['roster.read', 'group.read'], ...over,
  };
}

test('remote: capability labels and elevation', () => {
  assert.equal(labelCapability('input.control'), 'Control keyboard/mouse');
  assert.equal(labelCapability('unknown.cap'), 'unknown.cap');
  assert.equal(isElevated('input.control'), true);
  assert.equal(isElevated('screen.view'), true);
  assert.equal(isElevated('roster.read'), false);
});

test('remote: console headline reflects the security posture', () => {
  const rel = () => 'just now';
  const off = buildRemoteConsole({ enabled: false, devices: [], audit: [], now: 0, formatRelative: rel });
  assert.equal(off.headline, 'Remote access is off. Nothing is listening.');

  const onNoDevices = buildRemoteConsole({ enabled: true, devices: [], audit: [], now: 0, formatRelative: rel });
  assert.match(onNoDevices.headline, /no device is paired/);

  const withDevice = buildRemoteConsole({ enabled: true, devices: [device()], audit: [], now: 0, formatRelative: rel });
  assert.match(withDevice.headline, /1 device/);
  assert.equal(withDevice.warning, null);
});

test('remote: elevated grants raise a warning, denials are surfaced', () => {
  const rel = () => 'now';
  const risky = buildRemoteConsole({
    enabled: true, devices: [device({ grants: ['roster.read', 'input.control'] })],
    audit: [], now: 0, formatRelative: rel,
  });
  assert.equal(risky.devices[0]?.risky, true);
  assert.match(risky.warning ?? '', /control this computer/);

  const denied: AuditRecord[] = [{
    id: 'a1', at: 10, deviceId: 'd1', capability: 'group.send',
    target: 'g1', outcome: 'denied', detail: 'not granted',
  }];
  const withDenial = buildRemoteConsole({
    enabled: true, devices: [device()], audit: denied, now: 0, formatRelative: rel,
  });
  assert.equal(withDenial.deniedCount, 1);
  assert.match(withDenial.warning ?? '', /denied and logged/);
});

test('remote: audit is newest-first and names the device', () => {
  const rel = (at: number) => `t${at}`;
  const rows = projectAudit(
    [
      { id: 'a1', at: 10, deviceId: 'd1', capability: 'roster.read', target: 'x', outcome: 'allowed', detail: 'ok' },
      { id: 'a2', at: 20, deviceId: 'd1', capability: 'group.send', target: 'y', outcome: 'denied', detail: 'no' },
    ],
    [device()], rel, 0,
  );
  assert.equal(rows[0]?.id, 'a2', 'newest first');
  assert.equal(rows[0]?.deviceLabel, 'phone');
  assert.equal(rows[0]?.capabilityLabel, 'Send messages');
});

test('remote: revoked devices are marked but still listed', () => {
  const rows = projectDevices([device({ revoked: true })], 0, () => 'now');
  assert.equal(rows[0]?.revoked, true);
  assert.equal(rows.length, 1);
});

test('format and projections: Chinese is selected explicitly and unknowns stay raw', () => {
  setLocale('zh');
  assert.equal(formatRelativeTime(1_000_000, 1_000_000), '刚刚');
  assert.equal(formatRelativeTime(970_000, 1_000_000), '30 秒前');
  assert.equal(formatRelativeTime(700_000, 1_000_000), '5 分钟前');
  assert.equal(formatRelativeTime(280_000, 1_000_000), '12 分钟前');
  assert.equal(formatRelativeTime(-171_800_000, 1_000_000), '2 天前');
  assert.equal(formatUntil(1_025_000, 1_000_000), '25 秒后');
  assert.equal(formatUntil(1_300_000, 1_000_000), '5 分钟后');
  assert.equal(formatUntil(1_000_000, 1_000_000), '就是现在');
  assert.equal(formatAgentState('awaiting-input'), '等待输入');
  assert.equal(formatAgentState('future-state'), 'future-state');
  assert.equal(formatStopReason('budget'), '已达到预算上限');
  assert.equal(formatStopReason('future-reason'), 'future-reason');

  const [row] = projectTimeline(
    [msg('m1', 'hello', 1, { kind: 'human' }, { usage: { tokensIn: 100, tokensOut: 20, cost: 0 } })],
    {},
    { formatCost, formatTokens },
  );
  assert.equal(row?.authorLabel, '你');
  assert.match(row?.usageLabel ?? '', /100→20 token/);
  const [system] = projectTimeline([msg('m2', 'event', 1, { kind: 'system' })], {});
  assert.equal(system?.authorLabel, '系统');

  const group: Group = {
    id: 'g1', title: 'Room', members: [],
    turnPolicy: { kind: 'round-robin', hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 3 },
    budget: { maxTokens: 10_000, maxCost: 1.5, maxTurns: null, timeoutMs: null },
    contextWindow: 'all', recentLimit: 20, createdAt: 0, updatedAt: 0,
  };
  const summary = summarizeGroup(group, [], formatCost);
  assert.equal(summary.lastPreview, '还没有消息');
  assert.match(summary.budgetLabel, /10000 token 上限/);
  assert.match(summary.budgetLabel, /\$1\.50 上限/);

  assert.equal(labelCapability('group.send'), '发送消息');
  assert.equal(labelCapability('future.capability'), 'future.capability');
  const relative = () => 'now';
  const off = buildRemoteConsole({ enabled: false, devices: [], audit: [], now: 0, formatRelative: relative });
  assert.equal(off.headline, '远程访问已关闭，没有服务在监听。');
  const risky = buildRemoteConsole({
    enabled: true, devices: [device({ grants: ['input.control'] })], audit: [], now: 0, formatRelative: relative,
  });
  assert.match(risky.warning ?? '', /可以控制这台电脑/);

  setLocale('en');
});

// --- budget editing and per-conversation usage ---------------------------------

const cappedBudget: GroupBudget = { maxTokens: 10_000, maxCost: 1.5, maxTurns: 3, timeoutMs: null };
const ledgerUsage: UsageEntry = { tokensIn: 3_000, tokensOut: 1_500, cost: 0.5 };

function usageGroup(id: string, title: string): Group {
  return {
    id, title, members: [],
    turnPolicy: { kind: 'round-robin', hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 3 },
    budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
    contextWindow: 'all', recentLimit: 20, createdAt: 0, updatedAt: 0,
  };
}

const emptyBudgetFields: BudgetFields = { tokens: '', cost: '', turns: '', timeout: '' };

test('budget parse: blank caps mean unlimited, and all four caps round-trip', () => {
  assert.deepEqual(parseBudgetFields({ tokens: ' 10000 ', cost: '1.5', turns: '3', timeout: '30000' }), {
    ok: true,
    patch: { maxTokens: 10_000, maxCost: 1.5, maxTurns: 3, timeoutMs: 30_000 },
  });
  assert.deepEqual(parseBudgetFields({ tokens: '', cost: '   ', turns: '', timeout: '' }), {
    ok: true,
    patch: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
  });
  assert.deepEqual(budgetFieldsFor(cappedBudget), { tokens: '10000', cost: '1.5', turns: '3', timeout: '' });
  assert.deepEqual(budgetFieldsFor(undefined), emptyBudgetFields);
});

test('budget parse: malformed, nonpositive and non-finite values identify the bad field', () => {
  for (const tokens of ['0', '-1', 'NaN', 'Infinity', '1e999', 'abc']) {
    assert.deepEqual(
      parseBudgetFields({ tokens, cost: '1', turns: '2', timeout: '' }),
      { ok: false, field: 'tokens' },
      tokens,
    );
  }
  for (const cost of ['0', '-0.01', 'NaN', 'Infinity', '1e999', 'abc']) {
    assert.deepEqual(
      parseBudgetFields({ tokens: '1', cost, turns: '2', timeout: '' }),
      { ok: false, field: 'cost' },
      cost,
    );
  }
  for (const turns of ['0', '-1', '1.5', 'NaN', 'Infinity', '1e999', '2x']) {
    assert.deepEqual(
      parseBudgetFields({ tokens: '1', cost: '1', turns, timeout: '' }),
      { ok: false, field: 'turns' },
      turns,
    );
  }
  for (const timeout of ['0', '-1', '1.5', 'NaN', 'Infinity', '1e999', '2x']) {
    assert.deepEqual(
      parseBudgetFields({ tokens: '1', cost: '1', turns: '2', timeout }),
      { ok: false, field: 'timeout' },
      timeout,
    );
  }
});

test('budget parse: token, turn and timeout caps match the host safe-integer contract', () => {
  for (const field of ['tokens', 'turns', 'timeout'] as const) {
    for (const raw of ['1.5', '9007199254740992']) {
      assert.deepEqual(
        parseBudgetFields({ ...emptyBudgetFields, [field]: raw }),
        { ok: false, field },
        `${field}=${raw}`,
      );
    }
    assert.equal(
      parseBudgetFields({ ...emptyBudgetFields, [field]: '9007199254740991' }).ok,
      true,
      `${field} accepts the largest safe integer`,
    );
  }
  assert.deepEqual(parseBudgetFields({ ...emptyBudgetFields, cost: '0.125' }), {
    ok: true,
    patch: { maxTokens: null, maxCost: 0.125, maxTurns: null, timeoutMs: null },
  });
});

test('budget raise: every safely increasable cap increases, while unlimited stays unlimited', () => {
  const budget = { ...cappedBudget, timeoutMs: 15_000 };
  const raised = raiseFields(budget);
  assert.deepEqual(raised, { tokens: '20000', cost: '3', turns: '6', timeout: '30000' });
  const parsed = parseBudgetFields(raised);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.ok(parsed.patch.maxTokens! > budget.maxTokens!);
    assert.ok(parsed.patch.maxCost! > budget.maxCost!);
    assert.ok(parsed.patch.maxTurns! > budget.maxTurns!);
    assert.ok(parsed.patch.timeoutMs! > budget.timeoutMs!);
  }
  assert.deepEqual(raiseFields(undefined), emptyBudgetFields);
  assert.deepEqual(
    raiseFields({ maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null }),
    emptyBudgetFields,
  );
});

test('budget raise: numeric overflow never produces an invalid suggested cap', () => {
  const ceiling = {
    maxTokens: Number.MAX_SAFE_INTEGER,
    maxCost: Number.MAX_VALUE,
    maxTurns: Number.MAX_SAFE_INTEGER,
    timeoutMs: Number.MAX_SAFE_INTEGER,
  };
  const raised = raiseFields(ceiling);
  assert.deepEqual(raised, {
    tokens: String(Number.MAX_SAFE_INTEGER),
    cost: String(Number.MAX_VALUE),
    turns: String(Number.MAX_SAFE_INTEGER),
    timeout: String(Number.MAX_SAFE_INTEGER),
  });
  assert.equal(parseBudgetFields(raised).ok, true, 'the suggestion remains savable');
});

test('budget remaining: subtract this group\'s input and output tokens, then clamp at zero', () => {
  assert.equal(remainingTokens(cappedBudget, ledgerUsage), 5_500);
  assert.equal(remainingTokens(cappedBudget, undefined), 10_000);
  assert.equal(remainingTokens(cappedBudget, { tokensIn: 9_000, tokensOut: 2_000, cost: 0 }), 0);
  assert.equal(remainingTokens(undefined, ledgerUsage), null);
  assert.equal(remainingTokens({ ...cappedBudget, maxTokens: null }, ledgerUsage), null);
});

test('budget status: a restored hard stop blocks even with unlimited caps and no usage', () => {
  const status = groupBudgetStatus({ budget: undefined, usage: undefined, hardStopped: true });
  assert.equal(status.restoredHardStop, true);
  assert.equal(status.budgetStopped, true);
  assert.equal(status.tokensExhausted, false);
  assert.equal(status.costExhausted, false);
  assert.equal(status.tokensLeft, null);
  assert.equal(status.lowTokens, false);
});

test('budget status: token and cost-only exhaustion are independent', () => {
  const exhaustedTokens = groupBudgetStatus({
    budget: { ...cappedBudget, maxTokens: 4_000 }, usage: ledgerUsage, hardStopped: false,
  });
  assert.equal(exhaustedTokens.tokensLeft, 0);
  assert.equal(exhaustedTokens.tokensExhausted, true);
  assert.equal(exhaustedTokens.budgetStopped, true);
  assert.equal(exhaustedTokens.lowTokens, false, 'zero headroom is exhausted, not merely low');

  const exhaustedCost = groupBudgetStatus({
    budget: { maxTokens: null, maxCost: 0.4, maxTurns: null, timeoutMs: null },
    usage: ledgerUsage,
    hardStopped: false,
  });
  assert.equal(exhaustedCost.tokensLeft, null);
  assert.equal(exhaustedCost.tokensExhausted, false);
  assert.equal(exhaustedCost.costExhausted, true);
  assert.equal(exhaustedCost.budgetStopped, true);
});

test('budget status: positive headroom is usable and only small headroom warns', () => {
  const healthy = groupBudgetStatus({ budget: cappedBudget, usage: ledgerUsage, hardStopped: false });
  assert.equal(healthy.tokensUsed, 4_500);
  assert.equal(healthy.costUsed, 0.5);
  assert.equal(healthy.tokensLeft, 5_500);
  assert.equal(healthy.budgetStopped, false);
  assert.equal(healthy.lowTokens, false);

  const low = groupBudgetStatus({
    budget: { ...cappedBudget, maxTokens: 6_000 }, usage: ledgerUsage, hardStopped: false,
  });
  assert.equal(low.tokensLeft, 1_500);
  assert.equal(low.budgetStopped, false);
  assert.equal(low.lowTokens, true);
});

test('conversation usage: rows come from byGroup, use group titles, and keep orphaned ids', () => {
  const groups = [usageGroup('a1', 'Writer and Coder'), usageGroup('g2', 'Planning')];
  const rows = conversationUsageRows({
    a1: { tokensIn: 10, tokensOut: 5, cost: 0.2 },
    g2: { tokensIn: 20, tokensOut: 10, cost: 1.5 },
    removed: { tokensIn: 1, tokensOut: 1, cost: 0.5 },
  }, groups);
  assert.deepEqual(rows.map((r) => r.id), ['g2', 'removed', 'a1']);
  assert.deepEqual(rows.map((r) => r.label), ['Planning', 'removed', 'Writer and Coder']);
  assert.equal(rows[2]?.usage.tokensIn, 10);
});
