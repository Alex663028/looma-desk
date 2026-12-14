import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import {
  triggerMessageFor, pressWithConfirm, NO_CONFIRM,
} from '../src/renderer/view-model/message-actions.ts';
import { describeCounts, describeExport, type ExportView } from '../src/renderer/view-model/export-view.ts';
import { makeEventId } from '../src/renderer/view-model/composer.ts';
import { setLocale, t } from '../src/renderer/view-model/i18n.ts';
import { formatStopReason } from '../src/renderer/view-model/format.ts';
import type { Message } from '../src/contracts/domain.ts';

// Two buttons rendered for months and did nothing when pressed. These tests hold the
// three things that made "doing nothing" possible: no trigger lookup, no second-press
// gate, and an idempotency key that made a retry a no-op.

const agentMsg = (id: string): Message => ({
  id, eventId: id, groupId: 'g', author: { kind: 'agent', agentId: 'a1' },
  body: 'reply', kind: 'text', replyTo: null, mentions: [], createdAt: 0, usage: null, inert: false,
});
const humanMsg = (id: string, body = 'question'): Message => ({
  id, eventId: id, groupId: 'g', author: { kind: 'human' },
  body, kind: 'text', replyTo: null, mentions: [], createdAt: 0, usage: null, inert: false,
});

// --- the question behind a reply ---------------------------------------------

test('retry: the reply\'s own question is found, not the newest one', () => {
  // Two rounds. Retrying the first reply must re-ask "first", not the later question —
  // otherwise the person gets a reply to something they did not point at.
  const messages = [humanMsg('h1', 'first'), agentMsg('a1'), humanMsg('h2', 'second'), agentMsg('a2')];
  assert.equal(triggerMessageFor(messages, 'a1')?.body, 'first');
  assert.equal(triggerMessageFor(messages, 'a2')?.body, 'second');
});

test('retry: a reply with no question before it has no trigger', () => {
  assert.equal(triggerMessageFor([agentMsg('a1')], 'a1'), null);
  assert.equal(triggerMessageFor([humanMsg('h1'), agentMsg('a1')], 'missing'), null);
  assert.equal(triggerMessageFor([], 'a1'), null);
});

// --- second press to stop -----------------------------------------------------

test('confirm: one press arms, the next inside the window fires', () => {
  const key = 'stop:g1';
  const armed = pressWithConfirm(NO_CONFIRM, key, 1_000);
  assert.equal(armed.fire, false, 'a single click must not cancel a round');
  assert.equal(armed.gate.key, key);

  const fired = pressWithConfirm(armed.gate, key, 2_000);
  assert.equal(fired.fire, true);
  assert.equal(fired.gate.key, null, 'the gate closes after firing');
});

test('confirm: the window expires, a different control does not arm this one', () => {
  const armed = pressWithConfirm(NO_CONFIRM, 'stop:g1', 1_000);
  assert.equal(pressWithConfirm(armed.gate, 'stop:g1', 9_000).fire, false, 'too late; it re-arms');
  assert.equal(pressWithConfirm(armed.gate, 'stop:g2', 1_500).fire, false, 'another conversation is separate');
  assert.equal(pressWithConfirm(NO_CONFIRM, 'stop:g1', 1_000, 0).fire, false);
});

// --- the store calls ---------------------------------------------------------

interface Call { channel: string; payload: unknown }

function storeWith(handler: (channel: string, payload: unknown) => unknown): { store: AppStore; calls: Call[] } {
  const calls: Call[] = [];
  const store = new AppStore((async (channel: string, payload: unknown) => {
    calls.push({ channel, payload });
    return handler(channel, payload);
  }) as never);
  return { store, calls };
}

test('store: stopRound asks the host to stop and clears a previous error', async () => {
  const { store, calls } = storeWith(() => ({ stopped: true }));
  store.state = { ...store.state, error: 'something earlier failed' };

  await store.stopRound('g1');

  const call = calls.find((c) => c.channel === IPC_CHANNELS.groupStop);
  assert.deepEqual(call?.payload, { groupId: 'g1' });
  assert.equal(store.state.error, null);
  assert.equal(store.state.notice, t('groups.stopped'));
});

test('store: a failed stop is reported instead of swallowed', async () => {
  const { store } = storeWith(() => { throw new Error('host unavailable'); });
  await store.stopRound('g1');
  assert.equal(store.state.error, 'host unavailable');
  assert.equal(store.state.notice, null);
});

test('store: retry re-asks with a new event id, or the host would replay and do nothing', async () => {
  const { store, calls } = storeWith(() => ({ messages: [], reason: 'completed' }));
  store.refresh = async () => {};

  const outcome = await store.retryRound('g1', 'the question');
  assert.deepEqual(outcome, { reason: 'completed', detail: null, failovers: 0, servedBy: null });

  const round = calls.find((c) => c.channel === IPC_CHANNELS.groupRunRound);
  const payload = round?.payload as { groupId: string; eventId: string; body: string };
  assert.equal(payload.body, 'the question');
  assert.equal(payload.groupId, 'g1');
  assert.ok(payload.eventId.startsWith('retry-'), 'retry ids are distinguishable in a log');
  assert.notEqual(payload.eventId, 'ui-1', 'an id the host has already seen would be replayed silently');
  assert.equal(store.state.busy, false, 'the spinner must clear even so');
});

test('store: two retries never share an event id', async () => {
  const { store, calls } = storeWith(() => ({ messages: [], reason: 'completed' }));
  store.refresh = async () => {};
  await store.retryRound('g1', 'q');
  await store.retryRound('g1', 'q');
  const ids = calls
    .filter((c) => c.channel === IPC_CHANNELS.groupRunRound)
    .map((c) => (c.payload as { eventId: string }).eventId);
  assert.equal(new Set(ids).size, 2, 'the second press must run inference again');
  assert.equal(makeEventId('retry').startsWith('retry-'), true);
});

test('store: refresh reads every conversation at once, not one after another', async () => {
  // A workspace with several conversations used to cost one round trip per group, in
  // series, and the whole redraw waited on the slowest. The contract is that no
  // history request waits for the previous one to answer.
  const groups = ['g1', 'g2', 'g3'].map((id) => ({ id, title: id, members: [], budget: {} }));
  const pending = new Map<string, (value: unknown) => void>();
  let inFlight = 0;
  let maxInFlight = 0;

  const store = new AppStore((async (channel: string, payload: unknown) => {
    switch (channel) {
      case IPC_CHANNELS.agentList: return [];
      case IPC_CHANNELS.groupList: return groups;
      case IPC_CHANNELS.skillList: return [];
      case IPC_CHANNELS.memoryList: return [];
      case IPC_CHANNELS.usageSummary: return {
        total: { tokensIn: 0, tokensOut: 0, cost: 0 },
        byAgent: {}, byGroup: {}, hardStops: [],
      };
      case IPC_CHANNELS.remoteStatus: return { enabled: false, devices: 0 };
      case IPC_CHANNELS.remoteDevices: return { devices: [] };
      case IPC_CHANNELS.providerList: return { providers: [] };
      case IPC_CHANNELS.modelList: return { models: [] };
      case IPC_CHANNELS.modelPresets: return { presets: [] };
      case IPC_CHANNELS.agentBindings: return { bindings: {} };
      case IPC_CHANNELS.pluginList: return { plugins: [], bindings: [] };
      case IPC_CHANNELS.groupHistory: {
        const groupId = (payload as { groupId: string }).groupId;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((resolve) => {
          pending.set(groupId, (v) => { inFlight -= 1; resolve(v); });
        });
      }
      default: return undefined;
    }
  }) as never);

  let done = false;
  const refresh = store.refresh().then(() => { done = true; });

  // Answer whatever has been asked for, repeatedly, so the test finishes whether the
  // reads go out together or one at a time — the measurement is `maxInFlight`.
  for (let round = 0; round < 20 && !done; round += 1) {
    for (const [groupId, resolve] of [...pending]) {
      pending.delete(groupId);
      resolve([agentMsg(`${groupId}-m`)]);
    }
    await new Promise((r) => setImmediate(r));
  }
  await refresh;

  assert.equal(maxInFlight, 3, 'all history reads must be outstanding together');
  assert.equal(store.state.ready, true);
  for (const g of groups) {
    assert.equal(store.state.messagesByGroup[g.id]?.length, 1, `${g.id} history landed`);
  }
});

test('store: refresh retains real group usage and restored hard stops', async () => {
  const byGroup = {
    g1: { tokensIn: 100, tokensOut: 50, cost: 0.02 },
    g2: { tokensIn: 300, tokensOut: 100, cost: 0.09 },
  };
  const { store } = storeWith((channel) => {
    switch (channel) {
      case IPC_CHANNELS.groupList: return [
        { id: 'g1', title: 'One', members: [], budget: {} },
        { id: 'g2', title: 'Two', members: [], budget: {} },
      ];
      case IPC_CHANNELS.usageSummary: return {
        total: { tokensIn: 400, tokensOut: 150, cost: 0.11 },
        byAgent: { 'agent-only': { tokensIn: 1, tokensOut: 1, cost: 1 } },
        byGroup,
        hardStops: ['g2'],
      };
      case IPC_CHANNELS.remoteStatus: return { enabled: false };
      case IPC_CHANNELS.providerList: return { providers: [] };
      case IPC_CHANNELS.modelList: return { models: [] };
      case IPC_CHANNELS.modelPresets: return { presets: [] };
      case IPC_CHANNELS.agentBindings: return { bindings: {} };
      case IPC_CHANNELS.pluginList: return { plugins: [], bindings: [] };
      default: return [];
    }
  });

  await store.refresh();

  assert.equal(store.state.error, null);
  assert.deepEqual(store.state.usageByGroup, byGroup);
  assert.deepEqual(store.state.hardStops, ['g2']);
  assert.deepEqual(store.state.usageByAgent, { 'agent-only': { tokensIn: 1, tokensOut: 1, cost: 1 } });
  assert.equal(store.state.usageByGroup.g2?.cost, 0.09);
});

test('store: an older host without group usage does not invent rows from byAgent', async () => {
  const { store } = storeWith((channel) => {
    switch (channel) {
      case IPC_CHANNELS.groupList: return [{ id: 'g1', title: 'One', members: [], budget: {} }];
      case IPC_CHANNELS.usageSummary: return {
        total: { tokensIn: 10, tokensOut: 5, cost: 0.01 },
        byAgent: { g1: { tokensIn: 10, tokensOut: 5, cost: 0.01 } },
      };
      case IPC_CHANNELS.remoteStatus: return { enabled: false };
      case IPC_CHANNELS.providerList: return { providers: [] };
      case IPC_CHANNELS.modelList: return { models: [] };
      case IPC_CHANNELS.modelPresets: return { presets: [] };
      case IPC_CHANNELS.agentBindings: return { bindings: {} };
      case IPC_CHANNELS.pluginList: return { plugins: [], bindings: [] };
      default: return [];
    }
  });

  await store.refresh();

  assert.equal(store.state.error, null);
  assert.deepEqual(store.state.usageByGroup, {});
  assert.deepEqual(store.state.hardStops, []);
});

test('store: round reason and detail stay separate and switching groups cannot leak either', async () => {
  const { store } = storeWith((_channel, payload) => {
    const { groupId } = payload as { groupId: string };
    if (groupId === 'g1') return { messages: [], reason: 'adapter-blocked', detail: 'bad key for g1' };
    return { messages: [], reason: 'budget', detail: 'cost cap for g2' };
  });
  store.refresh = async () => {};

  const first = await store.runRound('g1', 'event-1', 'first question');
  assert.deepEqual(first, { reason: 'adapter-blocked', detail: 'bad key for g1', failovers: 0, servedBy: null });
  // This helper now delegates to the locale dictionary; select the locale whose
  // sentence this assertion is about instead of inheriting process-global state.
  setLocale('en');
  assert.equal(formatStopReason(first.reason), 'Runtime blocked', 'reason remains translatable');

  await store.selectGroup('g2');
  assert.equal(store.lastRoundFor(store.state.selectedGroupId), null, 'g2 has not run yet');
  assert.equal(store.lastRoundFor('g1')?.detail, 'bad key for g1');

  await store.runRound('g2', 'event-2', 'second question');
  await store.selectGroup('g1');
  assert.deepEqual(store.lastRoundFor(store.state.selectedGroupId), {
    reason: 'adapter-blocked', detail: 'bad key for g1', failovers: 0, servedBy: null,
  });
  assert.deepEqual(store.lastRoundFor('g2'), { reason: 'budget', detail: 'cost cap for g2', failovers: 0, servedBy: null });

  // Selecting a group is not a round outcome and must not create a new one.
  await store.selectGroup('g3');
  assert.equal(store.lastRoundFor(store.state.selectedGroupId), null);
  assert.equal(store.lastRoundFor(null), null);
});

test('store: updateBudget sends only the partial caps and returns the host verdict', async () => {
  const current = { maxTokens: 20_000, maxCost: 3, maxTurns: 6, blocked: false };
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.groupUpdateBudget) return current;
    throw new Error(`unexpected channel ${channel}`);
  });
  let refreshes = 0;
  store.refresh = async () => { refreshes += 1; };

  const result = await store.updateBudget('g1', { maxCost: 3 });

  assert.deepEqual(result, current);
  assert.deepEqual(calls, [{ channel: IPC_CHANNELS.groupUpdateBudget, payload: { groupId: 'g1', maxCost: 3 } }]);
  assert.equal(refreshes, 1);
  assert.equal(store.state.busy, false);
});

test('store: a budget update that is still blocked reports it instead of claiming success', async () => {
  const current = { maxTokens: null, maxCost: 0.25, maxTurns: null, blocked: true };
  const { store } = storeWith(() => current);
  store.refresh = async () => {};

  const result = await store.updateBudget('g1', { maxCost: 0.25 });

  assert.equal(result.blocked, true);
  assert.equal(store.state.notice, t('groups.budgetStillStopped'));
});

// --- what the export says ----------------------------------------------------

function view(over: Partial<ExportView> = {}): ExportView {
  return {
    ok: true, reason: null, filename: 'looma-desk-backup-1.json', path: null,
    document: '{}', counts: { agents: 2, groups: 1, messages: 7 }, redactions: [],
    ...over,
  };
}

test('export: written, ready and empty are three different sentences', () => {
  const saved = describeExport(view({ path: 'D:/data/backups/x.json' }));
  assert.match(saved, /D:\/data\/backups\/x\.json/, 'the person is told where the file is');

  const ready = describeExport(view());
  assert.notEqual(ready, saved, 'a document with no file must not claim to be saved');

  const empty = describeExport(view({ ok: false, reason: 'empty', document: null }));
  assert.equal(empty, t('settings.exportEmpty'));
  assert.notEqual(empty, ready);
});

test('export: a write failure still hands over the archive, and says why', () => {
  const failedWrite = describeExport(view({ reason: 'write-failed: EACCES', path: null }));
  assert.match(failedWrite, /EACCES/, 'the reason is shown, not swallowed');
  assert.notEqual(failedWrite, t('settings.exportReady'), 'this is not the ordinary browser case');

  const thrown = describeExport(view({ ok: false, reason: 'host unavailable', document: null }));
  assert.match(thrown, /host unavailable/);
});

test('export: counts name only what is actually there', () => {
  assert.equal(describeCounts({ agents: 0, groups: 0, messages: 0 }), '');
  const line = describeCounts({ agents: 2, groups: 1, messages: 0, memories: 4 });
  assert.match(line, /2/);
  assert.match(line, /4/);
  assert.equal(line.split(' · ').length, 3, 'a zero count is omitted, not printed as 0');
});
