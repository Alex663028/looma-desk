import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import type { Agent, Group, Message } from '../src/contracts/domain.ts';
import {
  mobileTabs, defaultGroupFor, buildInbox, buildAgents, buildUsage, buildSettings, normaliseTab,
} from '../src/renderer/mobile/mobile-model.ts';
import {
  clientChallengeTranscript, clientProofTranscript, signingPayload,
  toBase64Url, fromBase64Url, requestDigest, createIdentity, signBytes, verifyBytes, fingerprintOf,
  isEd25519PublicKey,
} from '../src/renderer/mobile/phone-crypto.ts';
import {
  MobileRequestError, classifyMobileRefreshFailure, isCapabilityRefusal, isSessionFailure,
} from '../src/renderer/mobile/mobile-session.ts';
import { getLocale, setLocale, t } from '../src/renderer/view-model/i18n.ts';

// The browser modules use the global WebCrypto; Node exposes the same API.
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const model = { provider: 'local', model: 'x', parameters: {} };
const agent = (id: string, name: string, state: Agent['state'] = 'idle', at = 1000): Agent => ({
  id, displayName: name, avatarRef: null, persona: '', model,
  tools: { allowed: [], denied: [] }, skills: [], memoryScope: 'default',
  budgetLimit: null, state, createdAt: at, updatedAt: at,
});
const message = (id: string, groupId: string, body: string, at: number, author: Message['author']): Message => ({
  id, eventId: id, groupId, author, body, kind: 'text', replyTo: null,
  mentions: [], createdAt: at, usage: null, inert: false,
});
const group = (id: string, title: string, at = 1000): Group => ({
  id, title,
  members: [
    { agentId: 'a1', joinedAt: 0, role: 'member' },
    { agentId: 'a2', joinedAt: 0, role: 'member' },
  ],
  turnPolicy: { kind: 'round-robin', hostAgentId: null, maxTurnsPerRound: 2, maxRelayDepth: 3 },
  budget: { maxTokens: null, maxCost: null, maxTurns: null, timeoutMs: null },
  contextWindow: 'all', recentLimit: 20, createdAt: at, updatedAt: at,
});

const rel = (at: number, now: number): string => `${Math.max(0, Math.round((now - at) / 1000))}s`;
const fmtCost = (n: number): string => `$${n.toFixed(2)}`;
const fmtTokens = (n: number): string => String(n);

const previousLocale = getLocale();
beforeEach(() => setLocale('en'));
afterEach(() => setLocale(previousLocale));

test('mobile: tab list is stable regardless of write permission', () => {
  const readOnly = mobileTabs(false);
  const writable = mobileTabs(true);
  assert.deepEqual(readOnly, writable, 'permission must not reshape navigation');
  assert.deepEqual(readOnly.map((t) => t.id), ['inbox', 'agents', 'usage', 'settings']);
});

test('mobile: unknown tab falls back to the inbox', () => {
  assert.equal(normaliseTab('inbox'), 'inbox');
  assert.equal(normaliseTab('agents'), 'agents');
  assert.equal(normaliseTab('nonsense'), 'inbox');
  assert.equal(normaliseTab(null), 'inbox');
  assert.equal(normaliseTab(undefined), 'inbox');
});

test('mobile: opens on the most recently active conversation', () => {
  const groups = [group('g1', 'Old'), group('g2', 'New')];
  const messages = {
    g1: [message('m1', 'g1', 'old', 100, { kind: 'human' })],
    g2: [message('m2', 'g2', 'new', 500, { kind: 'human' })],
  };
  assert.equal(defaultGroupFor(groups, messages), 'g2');
  // No messages at all: fall back to the newest group timestamp.
  assert.equal(defaultGroupFor([group('g1', 'A', 10), group('g2', 'B', 90)], {}), 'g2');
  assert.equal(defaultGroupFor([], {}), null);
});

test('mobile: inbox sorts newest first and names the last author', () => {
  const agents = [agent('a1', 'Writer'), agent('a2', 'Coder')];
  const groups = [group('g1', 'Alpha'), group('g2', 'Beta')];
  const messages = {
    g1: [message('m1', 'g1', 'first', 100, { kind: 'human' })],
    g2: [message('m2', 'g2', 'second', 300, { kind: 'agent', agentId: 'a1' })],
  };
  const screen = buildInbox(groups, messages, agents, { canWrite: false, formatRelative: rel, now: 400 });
  assert.equal(screen.tab, 'inbox');
  assert.equal(screen.cards.length, 2);
  assert.equal(screen.cards[0]?.title, 'Beta', 'newest conversation first');
  assert.match(screen.cards[0]?.subtitle ?? '', /^Writer: second/);
  assert.equal(screen.cards[0]?.badge, '1');
  assert.equal(screen.cards[1]?.subtitle, 'You: first');
  assert.equal(screen.canWrite, false, 'read-only devices see read-only inbox');
});

test('mobile: inbox shows an actionable empty state', () => {
  const screen = buildInbox([], {}, [], { canWrite: true, formatRelative: rel, now: 0 });
  assert.equal(screen.cards.length, 0);
  assert.match(screen.emptyHint ?? '', /Create one on the computer/);
});

test('mobile: agents screen maps state to a tone and hides archived', () => {
  const agents = [
    agent('a1', 'Running', 'running'),
    agent('a2', 'Blocked', 'blocked'),
    agent('a3', 'Paused', 'paused'),
    agent('a4', 'Gone', 'archived'),
  ];
  const screen = buildAgents(agents, { canWrite: true, formatRelative: rel, now: 1000 });
  assert.equal(screen.cards.length, 3, 'archived agents are hidden');
  const tones = Object.fromEntries(screen.cards.map((c) => [c.title, c.tone]));
  assert.equal(tones['Running'], 'active');
  assert.equal(tones['Blocked'], 'danger');
  assert.equal(tones['Paused'], 'muted');
  assert.equal(screen.title, 'Agents (3)');
});

test('mobile: usage screen ranks spend and formats machine values', () => {
  // The ledger's usage keys are group ids, not agent ids; rows are labelled by
  // conversation title, falling back to the id when the group is gone.
  const screen = buildUsage(
    { tokensIn: 900, tokensOut: 300, cost: 1.5 },
    {
      g1: { tokensIn: 400, tokensOut: 100, cost: 0.5 },
      g2: { tokensIn: 500, tokensOut: 200, cost: 1.0 },
    },
    [group('g1', 'Alpha'), group('g2', 'Beta')],
    { canWrite: false, formatCost: fmtCost, formatTokens: fmtTokens },
  );
  assert.equal(screen.title, 'Spend $1.50');
  assert.equal(screen.cards[0]?.title, 'Beta', 'highest spend first');
  assert.equal(screen.cards[0]?.meta, '$1.00');
  assert.equal(screen.cards[0]?.subtitle, '500 in · 200 out');
  assert.equal(screen.cards[1]?.title, 'Alpha');
});

test('mobile: usage rows fall back to the group id when the group no longer exists', () => {
  const screen = buildUsage(
    { tokensIn: 10, tokensOut: 5, cost: 0.02 },
    { g9: { tokensIn: 10, tokensOut: 5, cost: 0.02 } },
    [group('g1', 'Alpha')],
    { canWrite: false, formatCost: fmtCost, formatTokens: fmtTokens },
  );
  assert.equal(screen.cards[0]?.title, 'g9', 'a deleted group keeps its row, labelled by id');
});

test('mobile: only 401 and 403 trigger the session recovery path', () => {
  assert.equal(isSessionFailure(new MobileRequestError(401, 'expired')), true);
  assert.equal(isSessionFailure(new MobileRequestError(403, 'capability not granted')), true);
  assert.equal(isSessionFailure(new MobileRequestError(500, 'host failed')), false);
  assert.equal(isSessionFailure(new Error('network down')), false);
});

test('mobile: a capability refusal requires the stable code, not translated text', () => {
  for (const locale of ['en', 'zh'] as const) {
    setLocale(locale);
    const translated = t('remote.capability.group.send');
    assert.equal(
      isCapabilityRefusal(new MobileRequestError(403, translated, 'capability-not-granted')),
      true,
    );
    assert.equal(isCapabilityRefusal(new MobileRequestError(403, translated)), false);
    assert.equal(isCapabilityRefusal(new MobileRequestError(401, translated, 'capability-not-granted')), false);
  }
});

test('mobile: a clean refresh clears an older failure without parsing prose', () => {
  assert.equal(classifyMobileRefreshFailure([], 5), null);
});

test('mobile: partial refresh failures remain visible while successful reads survive', () => {
  const network = new Error('network down');
  const refusal = new MobileRequestError(403, '局部错误', 'capability-not-granted');
  for (const failures of [[network], [refusal], [network, refusal]]) {
    assert.deepEqual(classifyMobileRefreshFailure(failures, 5), { kind: 'error', message: failures[0] === network ? 'network down' : '局部错误' });
  }
});

test('mobile: only an all-read 403 or any 401 invalidates the session', () => {
  const expired = new MobileRequestError(401, '会话已失效');
  assert.deepEqual(classifyMobileRefreshFailure([new Error('offline'), expired], 5), { kind: 'session-invalid' });

  const forbidden = new MobileRequestError(403, '权限不足');
  assert.deepEqual(classifyMobileRefreshFailure([forbidden], 5), { kind: 'error', message: '权限不足' });
  assert.deepEqual(
    classifyMobileRefreshFailure(Array.from({ length: 5 }, () => forbidden), 5),
    { kind: 'session-invalid' },
  );
  assert.deepEqual(
    classifyMobileRefreshFailure([forbidden, new Error('offline')], 2),
    { kind: 'session-invalid' },
    'the 403 proves invalidity when every attempted read failed',
  );

  const failure = new MobileRequestError(500, '主机错误');
  assert.deepEqual(classifyMobileRefreshFailure([failure], 1), { kind: 'error', message: '主机错误' });
});

test('mobile: settings states the trust posture in plain words', () => {
  const readOnly = buildSettings({
    serverLabel: 'desk.lan', deviceLabel: 'Pixel 9',
    capabilities: ['roster.read'], canWrite: false, sessionExpiresInMs: 60_000,
  }, { formatRelative: rel, now: 0 });
  assert.equal(readOnly.cards[1]?.badge, 'Read only');

  const writable = buildSettings({
    serverLabel: 'desk.lan', deviceLabel: 'Pixel 9',
    capabilities: ['roster.read', 'group.send'], canWrite: true, sessionExpiresInMs: 60_000,
  }, { formatRelative: rel, now: 0 });
  assert.equal(writable.cards[1]?.badge, 'Can act');
  assert.match(writable.cards[1]?.meta ?? '', /group\.send/);

  const expired = buildSettings({
    serverLabel: 'desk.lan', deviceLabel: 'Pixel 9',
    capabilities: [], canWrite: false, sessionExpiresInMs: 0,
  }, { formatRelative: rel, now: 0 });
  assert.equal(expired.cards[2]?.subtitle, 'no session');
  assert.equal(expired.cards[2]?.tone, 'danger');
});

test('mobile: the view-model follows the selected language', () => {
  setLocale('zh');
  assert.deepEqual(mobileTabs(false).map((item) => item.label), ['收件箱', '智能体', '用量', '设置']);
  const inbox = buildInbox(
    [group('g1', 'Alpha')],
    { g1: [message('m1', 'g1', '你好', 100, { kind: 'human' })] },
    [],
    { canWrite: false, formatRelative: rel, now: 200 },
  );
  assert.equal(inbox.title, '会话');
  assert.equal(inbox.cards[0]?.subtitle, '你: 你好');

  const emptyInbox = buildInbox([], {}, [], { canWrite: false, formatRelative: rel, now: 0 });
  assert.equal(emptyInbox.emptyHint, '请先在电脑上创建一个会话。');
  const agents = buildAgents([agent('a1', 'Writer', 'running')], { canWrite: false, formatRelative: rel, now: 2000 });
  assert.equal(agents.title, '智能体（1）');
  assert.equal(agents.cards[0]?.badge, '运行中');
  assert.equal(agents.cards[0]?.subtitle, '未设置角色描述');

  const usage = buildUsage(
    { tokensIn: 900, tokensOut: 300, cost: 1.5 },
    { g1: { tokensIn: 500, tokensOut: 200, cost: 1 } },
    [group('g1', 'Alpha')],
    { canWrite: false, formatCost: fmtCost, formatTokens: fmtTokens },
  );
  assert.equal(usage.title, '花费 $1.50');
  assert.equal(usage.cards[0]?.subtitle, '输入 500 · 输出 200');

  const settings = buildSettings({
    serverLabel: 'desk.lan', deviceLabel: 'Pixel',
    capabilities: ['roster.read'], canWrite: false, sessionExpiresInMs: 0,
  }, { formatRelative: rel, now: 0 });
  assert.equal(settings.cards[1]?.badge, '只读');
  assert.equal(settings.cards[2]?.subtitle, '无会话');
});

// --- cross-implementation compatibility -------------------------------------

test('phone crypto: base64url round-trips arbitrary bytes', () => {
  for (const bytes of [new Uint8Array([0]), new Uint8Array([0, 255, 128]), new Uint8Array([1, 2, 3, 250, 251])]) {
    assert.deepEqual([...fromBase64Url(toBase64Url(bytes))], [...bytes]);
  }
  // No padding or padding-unsafe characters may leak into the wire format.
  const encoded = toBase64Url(new Uint8Array([251, 255, 191]));
  assert.doesNotMatch(encoded, /[+/=]/);
});

test('phone crypto: transcripts match the desktop protocol byte for byte', () => {
  // These strings are the contract between src/core/remote/*.ts and the browser.
  const clientNonce = 'cn';
  const serverNonce = 'sn';
  const clientKey = 'CK';
  const serverKey = 'SK';

  const expectedChallenge = ['v1', 'server-proof', clientNonce, serverNonce, clientKey, serverKey].join('\u0000');
  assert.equal(clientChallengeTranscript(clientNonce, serverNonce, clientKey, serverKey), expectedChallenge);

  const expectedProof = ['v1', 'client-proof', serverNonce, clientNonce, serverKey, clientKey].join('\u0000');
  assert.equal(clientProofTranscript(serverNonce, clientNonce, serverKey, clientKey), expectedProof);

  const expectedPayload = ['v1', 'request', 'dev', 'n1', '1700', 'looma:agent.list', 'D'].join('\u0000');
  assert.equal(signingPayload('dev', 'n1', 1700, 'looma:agent.list', 'D'), expectedPayload);
});

test('phone crypto: request digest matches the server-side canonical form', async () => {
  const { createHash } = await import('node:crypto');
  const cases: [string, unknown][] = [
    ['looma:agent.list', undefined],
    ['looma:group.history', { groupId: 'g1' }],
    ['looma:group.run-round', { groupId: 'g1', eventId: 'e', body: 'héllo 世界' }],
  ];
  for (const [channel, payload] of cases) {
    const canonical = JSON.stringify({ channel, payload: payload ?? null });
    const expected = createHash('sha256').update(canonical, 'utf8').digest('base64url');
    assert.equal(await requestDigest(channel, payload), expected, `digest for ${channel}`);
  }
});

test('phone crypto: WebCrypto identity signs what node:crypto verifies', async () => {
  const identity = await createIdentity();
  assert.match(identity.fingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);

  const message = clientProofTranscript('sn', 'cn', 'SK', identity.publicKey);
  const signature = await signBytes(identity, message);
  // Verify with Node's own Ed25519 implementation — a different code path.
  const { verifyBytes: nodeVerify } = await import('../src/core/remote/device-identity.ts');
  assert.equal(nodeVerify(identity.publicKey, message, signature), true, 'node verifies a browser signature');

  // And reject a tampered transcript.
  assert.equal(nodeVerify(identity.publicKey, `${message}x`, signature), false);

  // The browser can verify its own signature too.
  assert.equal(await verifyBytes(identity.publicKey, message, signature), true);
  assert.equal(await verifyBytes(identity.publicKey, `${message}x`, signature), false);
});

test('phone crypto: fingerprint matches the desktop implementation', async () => {
  const identity = await createIdentity();
  const { fingerprintOf: nodeFingerprint } = await import('../src/core/remote/device-identity.ts');
  assert.equal(await fingerprintOf(identity.publicKey), nodeFingerprint(identity.publicKey));
});

test('phone crypto: canonical Ed25519 validation agrees with the desktop', async () => {
  const { isEd25519PublicKey: nodeAccepts } = await import('../src/core/remote/device-identity.ts');
  const identity = await createIdentity();
  const canonical = identity.publicKey;
  assert.equal(isEd25519PublicKey(canonical), true);
  assert.equal(isEd25519PublicKey(`${canonical}=`), false);
  const standardBase64 = Buffer.from(canonical, 'base64url').toString('base64');
  assert.notEqual(standardBase64, canonical, 'standard base64 contains a different wire form');
  assert.equal(isEd25519PublicKey(standardBase64), false);
  assert.equal(isEd25519PublicKey('key-placeholder'), false);
  await assert.rejects(() => fingerprintOf(`${canonical}=`), /canonical Ed25519 SPKI/);
  assert.equal(await verifyBytes(`${canonical}=`, 'message', 'signature'), false);

  const { generateKeyPairSync } = await import('node:crypto');
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
  const ecSpki = Buffer.from(ec.export({ type: 'spki', format: 'der' })).toString('base64url');
  assert.equal(isEd25519PublicKey(ecSpki), false);
  for (const key of [canonical, `${canonical}=`, ecSpki, 'key-placeholder']) {
    assert.equal(isEd25519PublicKey(key), nodeAccepts(key), `both implementations agree for ${key.slice(0, 12)}…`);
  }
});
