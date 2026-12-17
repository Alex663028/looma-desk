// Selectors derive panel views from the store state without duplicating filters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore, INITIAL_STATE } from '../src/renderer/state/app-store.ts';
import {
  filterActiveAgents,
  isMemoryExpired,
  selectActiveAgentCount,
  selectActiveAgents,
  selectEnabledMcpServers,
  selectGroupTasks,
  selectLastRound,
  selectMemoryScopeCounts,
  selectModelsForProvider,
  selectProviderModels,
  selectRecentAudit,
  selectSelectedGroup,
  selectSelectedLastRound,
  selectSelectedLive,
  selectSelectedMessages,
  selectTaskDispatches,
  selectTasksForGroup,
  selectVisibleMemories,
} from '../src/renderer/state/selectors.ts';
import type { AppState } from '../src/renderer/state/app-state.ts';
import type {
  Agent, AuditRecord, Group, McpServerRecord, MemoryRecord, Message, TaskDispatch, WorkTask,
} from '../src/contracts/domain.ts';

function agent(id: string, state: string): Agent {
  return { id, state, displayName: id } as unknown as Agent;
}

function memory(id: string, scope: MemoryRecord['scope'], patch: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    scope,
    text: `text ${id}`,
    keywords: ['Alpha'],
    importance: 0.5,
    expiresAt: null,
    ...patch,
  } as unknown as MemoryRecord;
}

test('selectors: active agents drop archived rows and keep order', () => {
  const state: Pick<AppState, 'agents'> = {
    agents: [agent('a1', 'idle'), agent('a2', 'archived'), agent('a3', 'busy')],
  };
  assert.deepEqual(selectActiveAgents(state).map((a) => a.id), ['a1', 'a3']);
  assert.equal(selectActiveAgentCount(state), 2);
  assert.deepEqual(filterActiveAgents(state.agents).map((a) => a.id), ['a1', 'a3']);
});

test('selectors: selected conversation views are scoped to one group', () => {
  const group = { id: 'g1', title: 'One' } as unknown as Group;
  const message = { id: 'm1', groupId: 'g1', body: 'hello' } as unknown as Message;
  const base: Pick<AppState,
    'groups' | 'selectedGroupId' | 'messagesByGroup' | 'liveByGroup' | 'lastRoundByGroup'
  > = {
    groups: [group],
    selectedGroupId: 'g1',
    messagesByGroup: { g1: [message] },
    liveByGroup: { g1: { agentId: 'a1', text: 'partial' } },
    lastRoundByGroup: {
      g1: { reason: 'completed', detail: null, failovers: 0, servedBy: null },
      g2: { reason: 'budget', detail: null, failovers: 0, servedBy: null },
    },
  };
  assert.equal(selectSelectedGroup(base)?.id, 'g1');
  assert.deepEqual(selectSelectedMessages(base), [message]);
  assert.deepEqual(selectSelectedLive(base), { agentId: 'a1', text: 'partial' });
  assert.equal(selectLastRound(base, 'g2')?.reason, 'budget');
  assert.equal(selectSelectedLastRound(base)?.reason, 'completed');

  const none = { ...base, selectedGroupId: null };
  assert.equal(selectSelectedGroup(none), null);
  assert.deepEqual(selectSelectedMessages(none), []);
  assert.equal(selectSelectedLive(none), null);
  assert.equal(selectSelectedLastRound(none), null);
  assert.equal(selectLastRound(none, null), null);
});

test('selectors: models, tasks and dispatches filter by owner id', () => {
  const models = [
    { providerId: 'p1', model: 'm1', label: 'M1', priceLabel: '', contextWindow: null },
    { providerId: 'p2', model: 'm2', label: 'M2', priceLabel: '', contextWindow: null },
    { providerId: 'p1', model: 'm3', label: 'M3', priceLabel: '', contextWindow: null },
  ];
  assert.deepEqual(selectModelsForProvider(models, 'p1').map((m) => m.model), ['m1', 'm3']);
  assert.deepEqual(selectProviderModels({ models }, 'p2').map((m) => m.model), ['m2']);

  const tasks = [
    { id: 't1', groupId: 'g1' },
    { id: 't2', groupId: 'g2' },
    { id: 't3', groupId: 'g1' },
  ] as unknown as WorkTask[];
  assert.deepEqual(selectTasksForGroup(tasks, 'g1').map((t) => t.id), ['t1', 't3']);
  assert.deepEqual(selectGroupTasks({ tasks }, 'g1').map((t) => t.id), ['t1', 't3']);

  const dispatch = { id: 'd1', taskId: 't1' } as unknown as TaskDispatch;
  assert.deepEqual(selectTaskDispatches({ taskDispatches: { t1: [dispatch] } }, 't1'), [dispatch]);
  assert.deepEqual(selectTaskDispatches({ taskDispatches: {} }, 'missing'), []);
});

test('selectors: memory visibility applies scope, expiry and search together', () => {
  const now = 1_000;
  const records = [
    memory('active', 'long-term', { text: 'Deploy notes', keywords: ['release'] }),
    memory('expired', 'session', { expiresAt: now }),
    memory('later', 'persona', { expiresAt: now + 1, keywords: ['alpha'] }),
    memory('shared', 'shared', { text: 'Shared alpha' }),
  ];
  assert.equal(isMemoryExpired(records[1]!, now), true, 'expiresAt equal to now is already expired');
  assert.equal(isMemoryExpired(records[0]!, now), false);

  assert.deepEqual(
    selectVisibleMemories(records, { scope: 'all', stateFilter: 'active', query: '', now }).map((r) => r.id),
    ['active', 'later', 'shared'],
  );
  assert.deepEqual(
    selectVisibleMemories(records, { scope: 'session', stateFilter: 'expired', query: '', now }).map((r) => r.id),
    ['expired'],
  );
  assert.deepEqual(
    selectVisibleMemories(records, { scope: 'all', query: '  ALPHA ', now }).map((r) => r.id),
    ['expired', 'later', 'shared'],
    'search matches text or keywords case-insensitively',
  );
  assert.deepEqual(selectMemoryScopeCounts(records), { session: 1, 'long-term': 1, persona: 1, shared: 1 });
});

test('selectors: enabled servers, recent audit caps, and slice composition', () => {
  const servers = [
    { serverId: 's1', enabled: true },
    { serverId: 's2', enabled: false },
  ] as unknown as McpServerRecord[];
  assert.deepEqual(selectEnabledMcpServers({ mcpServers: servers }).map((s) => s.serverId), ['s1']);

  const audit = [
    { id: '1' }, { id: '2' }, { id: '3' },
  ] as unknown as AuditRecord[];
  assert.deepEqual(selectRecentAudit({ audit }, 2).map((a) => a.id), ['1', '2']);
  assert.deepEqual(selectRecentAudit({ audit }, 0), []);
  assert.deepEqual(selectRecentAudit({ audit }, -3), []);
  assert.deepEqual(selectRecentAudit({ audit }, 50).map((a) => a.id), ['1', '2', '3']);

  const store = new AppStore(async () => undefined);
  for (const method of [
    'loadCatalog', 'addProvider', 'createAgent', 'runRound', 'installPlugin',
    'createTrigger', 'createTask', 'writeMemory', 'startRemote', 'refresh',
  ] as const) {
    assert.equal(typeof store[method], 'function', `${method} is composed onto AppStore`);
  }
  assert.deepEqual(store.getSnapshot(), INITIAL_STATE);
});
