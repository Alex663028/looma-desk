import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { t } from '../src/renderer/view-model/i18n.ts';

// State-machine coverage for the store itself: refresh fan-out and degradation,
// round lifecycle (busy, activity, live preview, outcome), late poll results after
// a round settled, budget outcome clearing, and subscription semantics.

interface Call { channel: string; payload: unknown }
type Handler = (payload: unknown) => unknown;

function makeStore(overrides: Partial<Record<string, Handler>> = {}): { store: AppStore; calls: Call[] } {
  const calls: Call[] = [];
  const store = new AppStore((async (channel: string, payload: unknown) => {
    calls.push({ channel, payload });
    const handler = overrides[channel];
    if (handler) return handler(payload);
    switch (channel) {
      case IPC_CHANNELS.agentList: return [];
      case IPC_CHANNELS.groupList: return [];
      case IPC_CHANNELS.skillList: return [];
      case IPC_CHANNELS.memoryList: return [];
      case IPC_CHANNELS.usageSummary: return { total: { tokensIn: 0, tokensOut: 0, cost: 0 }, byAgent: {}, byGroup: {}, hardStops: [] };
      case IPC_CHANNELS.remoteStatus: return { enabled: false };
      case IPC_CHANNELS.remoteDevices: return { devices: [] };
      case IPC_CHANNELS.providerList: return { providers: [] };
      case IPC_CHANNELS.modelList: return { models: [] };
      case IPC_CHANNELS.modelPresets: return { presets: [] };
      case IPC_CHANNELS.agentBindings: return { bindings: {} };
      case IPC_CHANNELS.worktreeList: return [];
      case IPC_CHANNELS.pluginList: return { plugins: [], bindings: [] };
      case IPC_CHANNELS.triggerList: return [];
      case IPC_CHANNELS.modelRateWindows: return { windows: [], at: 0 };
      case IPC_CHANNELS.mcpList: return [];
      case IPC_CHANNELS.taskList: return [];
      case IPC_CHANNELS.memoryInjections: return [];
      case IPC_CHANNELS.groupHistory: return [];
      default: return undefined;
    }
  }) as never);
  return { store, calls };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('store: refresh defaults to the first group, preserves a selection and degrades optional channels', async () => {
  const groups = [
    { id: 'g2', title: 'Two', members: [], budget: {} },
    { id: 'g3', title: 'Three', members: [], budget: {} },
  ];
  const { store, calls } = makeStore({
    [IPC_CHANNELS.groupList]: () => groups,
    [IPC_CHANNELS.groupHistory]: (payload) => [{ id: `${(payload as { groupId: string }).groupId}-m` }],
    [IPC_CHANNELS.remoteDevices]: () => { throw new Error('older host'); },
    [IPC_CHANNELS.modelRateWindows]: () => { throw new Error('older host'); },
    [IPC_CHANNELS.mcpList]: () => { throw new Error('older host'); },
    [IPC_CHANNELS.taskList]: () => { throw new Error('older host'); },
    [IPC_CHANNELS.memoryInjections]: () => { throw new Error('older host'); },
  });

  await store.refresh();
  assert.equal(store.state.ready, true);
  assert.equal(store.state.error, t('common.partialRefresh'), 'a missing optional list is reported, not hidden');
  assert.equal(store.state.selectedGroupId, 'g2', 'no prior selection defaults to the first group');
  assert.equal(store.state.messagesByGroup.g2?.length, 1);
  assert.equal(store.state.messagesByGroup.g3?.length, 1);
  assert.deepEqual(store.state.devices, []);
  assert.deepEqual(store.state.rateWindows, []);
  assert.deepEqual(store.state.mcpServers, []);
  assert.deepEqual(store.state.tasks, []);
  assert.deepEqual(store.state.memoryInjections, []);
  assert.ok(calls.some((c) => c.channel === IPC_CHANNELS.agentBindings), 'bindings are read after the fan-out');

  await store.selectGroup('g3');
  await store.refresh();
  assert.equal(store.state.selectedGroupId, 'g3', 'a refresh must not jump back to the first group');
});

test('store: a failed refresh sets the error and keeps the previous state', async () => {
  const { store } = makeStore({
    [IPC_CHANNELS.groupList]: () => { throw new Error('host down'); },
  });
  store.set({ notice: 'keep me' });

  await store.refresh();

  assert.equal(store.state.ready, true, 'the interface leaves its loading state even on failure');
  assert.equal(store.state.error, 'host down');
  assert.equal(store.state.notice, 'keep me', 'a failed refresh must not blank what was already shown');
});

test('store: subscriptions fire on set and stop after unsubscribe', () => {
  const { store } = makeStore();
  let notifications = 0;
  const unsubscribe = store.subscribe(() => { notifications += 1; });
  assert.equal(store.getSnapshot(), store.state);

  store.set({ busy: true });
  assert.equal(notifications, 1);

  unsubscribe();
  store.set({ busy: false });
  assert.equal(notifications, 1, 'an unsubscribed listener must not be called');
});

test('store: runRound sets roundBusy without locking unrelated forms, polls activity, and clears the live preview only for its own group', async () => {
  let releaseRound!: (value: unknown) => void;
  const { store } = makeStore({
    [IPC_CHANNELS.agentActivity]: () => ({ active: ['a1'] }),
    [IPC_CHANNELS.groupRunRound]: () => new Promise((resolve) => { releaseRound = resolve; }),
  });
  let refreshes = 0;
  store.refresh = async () => { refreshes += 1; };
  store.set({
    liveByGroup: { g1: { agentId: 'a1', text: 'stale partial' }, g2: { agentId: 'a2', text: 'other live' } },
  });

  const pending = store.runRound('g1', 'e1', 'hello');
  try {
    assert.equal(store.state.roundBusy, true, 'roundBusy is set before the host call returns');
    assert.equal(store.state.busy, false, 'a long round does not lock model/agent/skill forms');
    await tick();
    assert.deepEqual(store.state.activeAgentIds, ['a1'], 'activity is polled while the round runs');
  } finally {
    releaseRound({ reason: 'completed', detail: null, failovers: 1, servedBy: { providerId: 'p1', model: 'm1' } });
  }
  const outcome = await pending;

  assert.deepEqual(outcome, { reason: 'completed', detail: null, failovers: 1, servedBy: { providerId: 'p1', model: 'm1' } });
  assert.equal(refreshes, 1);
  assert.equal(store.state.roundBusy, false);
  assert.equal(store.state.busy, false);
  assert.deepEqual(store.state.activeAgentIds, [], 'activity is cleared when the round settles');
  assert.equal(store.state.liveByGroup.g1, undefined, 'the committed reply replaces the preview');
  assert.deepEqual(store.state.liveByGroup.g2, { agentId: 'a2', text: 'other live' });
  assert.deepEqual(store.state.lastRoundByGroup.g1, outcome);
  assert.equal(store.state.error, null);
});

test('store: a failed round rejects, reports the error and still clears busy and previews', async () => {
  const { store } = makeStore({
    [IPC_CHANNELS.agentActivity]: () => ({ active: ['a1'] }),
    [IPC_CHANNELS.groupRunRound]: () => { throw new Error('engine exploded'); },
  });
  store.refresh = async () => {};
  store.set({ liveByGroup: { g1: { agentId: 'a1', text: 'partial' } } });

  await assert.rejects(() => store.runRound('g1', 'e1', 'hello'), /engine exploded/);

  assert.equal(store.state.busy, false);
  assert.equal(store.state.error, 'engine exploded');
  assert.deepEqual(store.state.activeAgentIds, []);
  assert.equal(store.state.liveByGroup.g1, undefined);
  assert.equal(store.state.lastRoundByGroup.g1, undefined, 'a failed round must not record an outcome');
});

test('store: an activity poll that resolves after the round settled is ignored', async () => {
  let releaseActivity!: (value: unknown) => void;
  const { store } = makeStore({
    [IPC_CHANNELS.agentActivity]: () => new Promise((resolve) => { releaseActivity = resolve; }),
    [IPC_CHANNELS.groupRunRound]: () => ({ reason: 'completed' }),
  });
  store.refresh = async () => {};

  await store.runRound('g1', 'e1', 'hello');
  assert.equal(store.state.busy, false);

  releaseActivity({ active: ['ghost'] });
  await tick();
  await tick();
  assert.deepEqual(store.state.activeAgentIds, [], 'a stopped poller cannot write after the round ended');
});

test('store: updateBudget clears a stale blocked outcome only when the host unblocks', async () => {
  const stale = { reason: 'budget', detail: null, failovers: 0, servedBy: null };
  const { store } = makeStore({
    [IPC_CHANNELS.groupUpdateBudget]: () => ({ maxTokens: 20_000, maxCost: 3, maxTurns: 6, blocked: false }),
  });
  store.refresh = async () => {};
  store.set({
    error: 'old failure',
    lastRoundByGroup: { g1: stale, g2: stale },
  });

  await store.updateBudget('g1', { maxCost: 3 });

  assert.equal(store.state.error, null);
  assert.equal(store.state.busy, false);
  assert.equal(store.state.lastRoundByGroup.g1, undefined, 'an unblocked group clears its stale budget stop');
  assert.deepEqual(store.state.lastRoundByGroup.g2, stale, 'another group keeps its own outcome');
  assert.equal(store.state.notice, t('groups.budgetUpdated'));
});

test('store: a rejected budget update keeps the previous outcome and clears busy', async () => {
  const stale = { reason: 'budget', detail: null, failovers: 0, servedBy: null };
  const { store } = makeStore({
    [IPC_CHANNELS.groupUpdateBudget]: () => { throw new Error('denied'); },
  });
  store.refresh = async () => {};
  store.set({ lastRoundByGroup: { g1: stale } });

  await assert.rejects(() => store.updateBudget('g1', { maxCost: 3 }), /denied/);

  assert.equal(store.state.busy, false);
  assert.equal(store.state.error, 'denied');
  assert.deepEqual(store.state.lastRoundByGroup.g1, stale);
});

test('store: refresh calls arriving mid-flight share one trailing fan-out', async () => {
  let releaseFirst: (() => void) | null = null;
  let agentListCalls = 0;
  const { store } = makeStore({
    [IPC_CHANNELS.agentList]: () => {
      agentListCalls += 1;
      if (agentListCalls === 1) {
        return new Promise((resolve) => { releaseFirst = () => resolve([]); });
      }
      return [];
    },
  });

  const first = store.refresh();
  const second = store.refresh();
  const third = store.refresh();
  await tick();
  assert.equal(agentListCalls, 1, 'only the first fan-out is in flight');
  releaseFirst!();
  await Promise.all([first, second, third]);
  assert.equal(agentListCalls, 2, 'both mid-flight callers share one trailing fan-out');

  await store.refresh();
  assert.equal(agentListCalls, 3, 'a refresh after the burst starts normally again');
});
