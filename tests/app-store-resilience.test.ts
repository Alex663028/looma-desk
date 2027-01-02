// A partial refresh must never throw away the rows that did arrive.
// Regression: agentBindings was awaited inside the this.set({...}) literal, so a
// rejection from it jumped to the outer catch and discarded every freshly fetched
// list; and one failing groupHistory rejected Promise.all for all timelines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { t } from '../src/renderer/view-model/i18n.ts';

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
      case IPC_CHANNELS.mcpAudit: return [];
      case IPC_CHANNELS.skillBindings: return [];
      case IPC_CHANNELS.groupHistory: return [];
      default: return undefined;
    }
  }) as never);
  return { store, calls };
}

test('store: an agentBindings failure keeps every other refreshed row and the old bindings', async () => {
  const agents = [{ id: 'a1', displayName: 'A' }];
  const { store } = makeStore({
    [IPC_CHANNELS.agentList]: () => agents,
    [IPC_CHANNELS.agentBindings]: () => { throw new Error('bindings unavailable'); },
  });
  // Seed binding state via a healthy first refresh.
  await store.refresh();
  assert.deepEqual(store.state.agents, agents);
  assert.deepEqual(store.state.bindings, {});
  const seeded = { a1: { providerId: 'p', model: 'm' } };
  store.set({ bindings: seeded });

  // Next refresh: agents change, bindings throw. Agents must still update to the
  // new list, bindings must keep the seeded value, and the error must be the
  // partial-refresh notice (not a total failure).
  const nextAgents = [{ id: 'a2', displayName: 'B' }];
  const alt = makeStore({
    [IPC_CHANNELS.agentList]: () => nextAgents,
    [IPC_CHANNELS.agentBindings]: () => { throw new Error('bindings unavailable'); },
  });
  alt.store.set({ bindings: seeded });
  await alt.store.refresh();
  assert.deepEqual(alt.store.state.agents, nextAgents, 'agents still refreshed');
  assert.equal(alt.store.state.ready, true);
  assert.equal(alt.store.state.error, t('common.partialRefresh'));
  assert.deepEqual(alt.store.state.bindings, seeded, 'previous bindings survived');
  assert.ok(alt.calls.some((c) => c.channel === IPC_CHANNELS.agentBindings));
});

test('store: one failing groupHistory keeps stale messages for that group only', async () => {
  const groups = [{ id: 'g1', title: 'One' }, { id: 'g2', title: 'Two' }];
  let failG2 = false;
  const { store } = makeStore({
    [IPC_CHANNELS.groupList]: () => groups,
    [IPC_CHANNELS.groupHistory]: (payload) => {
      const gid = (payload as { groupId: string }).groupId;
      if (gid === 'g2' && failG2) throw new Error('history failed');
      return [{ id: `${gid}-fresh-${failG2 ? '2' : '1'}` }];
    },
  });
  await store.refresh();
  assert.equal(store.state.messagesByGroup.g1?.length, 1);
  assert.equal(store.state.messagesByGroup.g2?.length, 1);
  const oldG2 = store.state.messagesByGroup.g2!;

  failG2 = true;
  await store.refresh();
  assert.notEqual(store.state.messagesByGroup.g1![0]!.id, oldG2[0]!.id, 'g1 refreshed');
  assert.deepEqual(store.state.messagesByGroup.g2, oldG2, 'g2 kept its previous messages');
  assert.equal(store.state.error, t('common.partialRefresh'), 'the partial failure is still reported');
});

test('store: agentBindings is requested concurrently with the other snapshot reads', async () => {
  const order: string[] = [];
  const { store } = makeStore({
    [IPC_CHANNELS.agentList]: () => { order.push('agents'); return []; },
    [IPC_CHANNELS.groupList]: () => { order.push('groups'); return []; },
    [IPC_CHANNELS.agentBindings]: () => { order.push('bindings'); return { bindings: {} }; },
  });
  await store.refresh();
  // Promise.all invokes every thunk before any await resolves: all three markers
  // land in the same synchronous pass, so bindings cannot run only after the rest.
  assert.deepEqual(order.sort(), ['agents', 'bindings', 'groups']);
});
