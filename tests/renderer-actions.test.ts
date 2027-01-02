// Renderer store coverage for the MCP, task-board and memory controls.
//
// These actions must report what happened: a refused write shows its message on the
// panel (not silence and not a success notice), busy flags always clear, and cached
// tool lists / dispatch histories are dropped when their parent row disappears.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { getLocale, setLocale } from '../src/renderer/view-model/i18n.ts';

const previousLocale = getLocale();
beforeEach(() => setLocale('zh'));
afterEach(() => setLocale(previousLocale));

interface Call {
  channel: string;
  payload: unknown;
}

function storeWith(
  handler: (channel: string, payload: unknown) => unknown,
): { store: AppStore; calls: Call[] } {
  const calls: Call[] = [];
  const store = new AppStore((async (channel: string, payload: unknown) => {
    calls.push({ channel, payload });
    return handler(channel, payload);
  }) as never);
  return { store, calls };
}

/** Answers the shared refresh() fan-out so a follow-up read does not blank the store. */
function refreshDefault(channel: string): unknown {
  switch (channel) {
    case IPC_CHANNELS.usageSummary:
      return {
        total: { tokensIn: 0, tokensOut: 0, cost: 0 },
        byAgent: {}, byGroup: {}, hardStops: [],
      };
    case IPC_CHANNELS.remoteStatus:
      return { enabled: false };
    case IPC_CHANNELS.providerList:
      return { providers: [] };
    case IPC_CHANNELS.modelList:
      return { models: [] };
    case IPC_CHANNELS.modelPresets:
      return { presets: [] };
    case IPC_CHANNELS.agentBindings:
      return { bindings: {} };
    case IPC_CHANNELS.remoteDevices:
      return { devices: [] };
    case IPC_CHANNELS.modelRateWindows:
      return { windows: [], at: 0 };
    case IPC_CHANNELS.pluginList:
      return { plugins: [], bindings: [] };
    default:
      return [];
  }
}

// --- MCP ------------------------------------------------------------------------

test('store: installing an MCP server refreshes the list and reports success', async () => {
  const server = {
    serverId: 'stub', name: 'Stub', command: 'node', args: [], workdir: null,
    envKeys: [], timeoutMs: 30_000, enabled: true, installedAt: 1, updatedAt: 2,
  };
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.mcpInstall) return server;
    if (channel === IPC_CHANNELS.mcpList) return [server];
    return refreshDefault(channel);
  });

  const ok = await store.installMcpServer('{"id":"stub"}');

  assert.equal(ok, true);
  assert.equal(store.state.mcpBusy, false);
  assert.equal(store.state.mcpError, null);
  assert.ok(store.state.notice, 'a success notice must appear');
  assert.equal(store.state.mcpServers.length, 1);
  assert.equal(store.state.mcpServers[0]?.serverId, 'stub');
  assert.ok(calls.some((call) => call.channel === IPC_CHANNELS.mcpList));
});

test('store: a rejected MCP install shows the host message and no notice', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.mcpInstall) throw new Error('That is not valid JSON');
    return refreshDefault(channel);
  });
  store.set({ notice: null });

  const ok = await store.installMcpServer('{broken');

  assert.equal(ok, false);
  assert.equal(store.state.mcpBusy, false);
  assert.equal(store.state.mcpError, 'That is not valid JSON');
  assert.equal(store.state.notice, null);
});

test('store: disabling an MCP server drops its cached tools and call result only', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.mcpEnable) return { serverId: 'stub', enabled: false };
    return refreshDefault(channel);
  });
  store.set({
    mcpTools: { stub: [{ name: 'echo' } as never], other: [{ name: 'keep' } as never] },
    mcpCallResult: { serverId: 'stub', tool: 'echo', text: 'hi', isError: false },
  });

  await store.setMcpEnabled('stub', false);

  assert.equal(store.state.mcpBusy, false);
  assert.equal(store.state.mcpError, null);
  assert.equal('stub' in store.state.mcpTools, false);
  assert.equal(store.state.mcpTools.other?.length, 1);
  assert.equal(store.state.mcpCallResult, null);
});

test('store: enabling and loading MCP tools caches the list and calling keeps the outcome', async () => {
  const { store, calls } = storeWith((channel, payload) => {
    if (channel === IPC_CHANNELS.mcpEnable) return { serverId: 'stub', enabled: true };
    if (channel === IPC_CHANNELS.mcpTools) {
      return [{ name: 'echo', description: 'Echo', inputSchema: {} }];
    }
    if (channel === IPC_CHANNELS.mcpCall) {
      const p = payload as { serverId: string; tool: string; args: Record<string, unknown> };
      if (p.tool === 'fail') {
        assert.deepEqual(p, { serverId: 'stub', tool: 'fail', args: { x: 1 }, confirm: true });
        return { text: 'tool failed on purpose', isError: true };
      }
      return { text: '', isError: false };
    }
    return refreshDefault(channel);
  });

  await store.setMcpEnabled('stub', true);
  await store.loadMcpTools('stub');
  assert.deepEqual(store.state.mcpTools.stub?.map((tool) => tool.name), ['echo']);

  await store.callMcpTool('stub', 'fail', { x: 1 });
  assert.deepEqual(store.state.mcpCallResult, {
    serverId: 'stub', tool: 'fail', text: 'tool failed on purpose', isError: true,
  });
  assert.equal(store.state.mcpBusy, false);
  assert.equal(store.state.mcpError, null);

  await store.callMcpTool('stub', 'empty');
  assert.equal(store.state.mcpCallResult?.text, '');
  assert.equal(store.state.mcpCallResult?.isError, false);
  assert.ok(calls.some((call) => call.channel === IPC_CHANNELS.mcpCall));
});

test('store: MCP tool errors land on mcpError without leaving a busy flag', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.mcpTools) throw new Error('server disabled');
    if (channel === IPC_CHANNELS.mcpCall) throw new Error('server crashed');
    return refreshDefault(channel);
  });

  await store.loadMcpTools('stub');
  assert.equal(store.state.mcpError, 'server disabled');
  assert.equal(store.state.mcpTools.stub, undefined);
  assert.equal(store.state.mcpBusy, false);

  store.set({ mcpCallResult: { serverId: 'stub', tool: 'old', text: 'old', isError: false } });
  await store.callMcpTool('stub', 'echo');
  assert.equal(store.state.mcpError, 'server crashed');
  assert.equal(store.state.mcpCallResult, null, 'stale call output is cleared when a new call starts');
  assert.equal(store.state.mcpBusy, false);
});

test('store: removing an MCP server clears its cache and refuses to claim success on false', async () => {
  let removed = true;
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.mcpRemove) return { removed };
    return refreshDefault(channel);
  });
  store.set({
    mcpTools: { stub: [{ name: 'echo' } as never] },
    mcpCallResult: { serverId: 'stub', tool: 'echo', text: 'hi', isError: false },
  });

  await store.removeMcpServer('stub');
  assert.equal(store.state.mcpError, null);
  assert.equal('stub' in store.state.mcpTools, false);
  assert.equal(store.state.mcpCallResult, null);
  assert.ok(store.state.notice);

  removed = false;
  store.set({ notice: null });
  await store.removeMcpServer('stub');
  assert.equal(store.state.mcpError, '操作失败，请重试');
  assert.equal(store.state.notice, null);
  assert.equal(store.state.mcpBusy, false);
});

// --- tasks ----------------------------------------------------------------------

const task = {
  id: 't1', groupId: 'g1', title: 'Write tests', detail: '', status: 'pending',
  ownerAgentId: null, dependsOn: [], createdBy: 'person', createdAt: 1, updatedAt: 1,
  blockedReason: null,
};

const dispatch = {
  id: 'd1', taskId: 't1', agentId: 'a1', attempt: 1, status: 'running',
  startedAt: 1, endedAt: null, note: null,
};

test('store: creating and updating a task sends the fields and refreshes the board', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskList) return [task];
    if (channel === IPC_CHANNELS.taskCreate) return task;
    if (channel === IPC_CHANNELS.taskUpdate) return { ...task, title: 'Renamed' };
    return refreshDefault(channel);
  });

  const created = await store.createTask({
    groupId: 'g1', title: 'Write tests', detail: 'cover memory', dependsOn: ['t0'],
  });
  assert.deepEqual(created, { ok: true, detail: '' });
  assert.equal(store.state.tasks.length, 1);
  assert.equal(store.state.taskBusy, false);
  assert.equal(store.state.taskError, null);
  assert.ok(store.state.notice);
  const createCall = calls.find((call) => call.channel === IPC_CHANNELS.taskCreate);
  assert.deepEqual(createCall?.payload, {
    groupId: 'g1', title: 'Write tests', detail: 'cover memory', dependsOn: ['t0'],
  });

  const updated = await store.updateTask('t1', { title: 'Renamed' });
  assert.equal(updated.ok, true);
  const updateCall = calls.find((call) => call.channel === IPC_CHANNELS.taskUpdate);
  assert.deepEqual(updateCall?.payload, { taskId: 't1', title: 'Renamed' });
});

test('store: a thrown task write is reported on taskError and clears busy', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskCreate) throw new Error('Unknown dependency: t0');
    return refreshDefault(channel);
  });
  store.set({ notice: null });

  const result = await store.createTask({ groupId: 'g1', title: 'Bad' });

  assert.equal(result.ok, false);
  assert.equal(result.detail, 'Unknown dependency: t0');
  assert.equal(store.state.taskError, 'Unknown dependency: t0');
  assert.equal(store.state.taskBusy, false);
  assert.equal(store.state.notice, null);
});

test('store: a false host result fails the task action and stays off the global banner', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskUpdate) throw new Error('Task not found: t1');
    if (channel === IPC_CHANNELS.taskRemove) return { removed: false };
    return refreshDefault(channel);
  });

  const update = await store.updateTask('t1', { title: 'x' });
  assert.equal(update.ok, false);
  assert.equal(store.state.taskError, 'Task not found: t1');
  assert.equal(store.state.error, null);

  const remove = await store.removeTask('t1');
  assert.equal(remove.ok, false);
  assert.equal(store.state.taskError, '操作失败，请重试');
  assert.equal(store.state.taskBusy, false);
});

test('store: removing a task drops only that task from cached dispatches', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskRemove) return { removed: true, taskId: 't1' };
    if (channel === IPC_CHANNELS.taskList) return [];
    return refreshDefault(channel);
  });
  store.set({ taskDispatches: { t1: [dispatch as never], t2: [dispatch as never] } });

  const result = await store.removeTask('t1');

  assert.equal(result.ok, true);
  assert.equal('t1' in store.state.taskDispatches, false);
  assert.equal(store.state.taskDispatches.t2?.length, 1);
  assert.ok(store.state.notice);
  assert.equal(store.state.taskBusy, false);
});

test('store: dispatching reloads cached attempts and reports a refusal', async () => {
  let refuse = false;
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskDispatch) {
      if (refuse) throw new Error('Task is blocked');
      return dispatch;
    }
    if (channel === IPC_CHANNELS.taskDispatches) {
      return [{ ...dispatch, attempts: 1 }];
    }
    if (channel === IPC_CHANNELS.taskList) return [task];
    return refreshDefault(channel);
  });
  store.set({ taskDispatches: { t1: [] } });

  const ok = await store.dispatchTask('t1', 'a1');
  assert.equal(ok.ok, true);
  assert.equal(store.state.taskDispatches.t1?.length, 1);
  assert.ok(store.state.notice);
  const payload = calls.find((call) => call.channel === IPC_CHANNELS.taskDispatch)?.payload;
  assert.deepEqual(payload, { taskId: 't1', agentId: 'a1' });

  refuse = true;
  store.set({ notice: null });
  const failed = await store.dispatchTask('t1', 'a1');
  assert.equal(failed.ok, false);
  assert.equal(store.state.taskError, 'Task is blocked');
  assert.equal(store.state.taskBusy, false);
});

test('store: dispatching does not fetch history for a task that was never expanded', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskDispatch) return dispatch;
    if (channel === IPC_CHANNELS.taskList) return [task];
    return refreshDefault(channel);
  });

  await store.dispatchTask('t1', 'a1');

  assert.equal(calls.some((call) => call.channel === IPC_CHANNELS.taskDispatches), false);
  assert.equal('t1' in store.state.taskDispatches, false);
});

test('store: running a task reports completion and surfaces a failed attempt', async () => {
  let outcome: { reason: string; detail?: string } = { reason: 'completed' };
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskRun) return { task, dispatch, ...outcome };
    if (channel === IPC_CHANNELS.taskList) return [task];
    return refreshDefault(channel);
  });

  const completed = await store.runTask('t1');
  assert.equal(completed.ok, true);
  assert.ok(store.state.notice);
  assert.equal(store.state.taskError, null);
  assert.equal(store.state.taskBusy, false);

  outcome = { reason: 'failed', detail: 'provider unreachable' };
  store.set({ notice: null });
  const failed = await store.runTask('t1');
  assert.equal(failed.ok, false);
  assert.match(store.state.taskError ?? '', /provider unreachable/);
  assert.equal(store.state.taskBusy, false);
});

test('store: completing trims the note, omits an empty one, and blocking trims its reason', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskComplete) return { task, dispatch };
    if (channel === IPC_CHANNELS.taskBlock) return task;
    if (channel === IPC_CHANNELS.taskList) return [task];
    return refreshDefault(channel);
  });
  store.set({ taskDispatches: { t1: [] } });

  await store.completeTask('t1', 'd1', '  done  ');
  let payload = calls.find((call) => call.channel === IPC_CHANNELS.taskComplete)?.payload as Record<string, unknown>;
  assert.deepEqual(payload, { taskId: 't1', dispatchId: 'd1', note: 'done' });

  await store.completeTask('t1', 'd1', '   ');
  payload = calls.filter((call) => call.channel === IPC_CHANNELS.taskComplete).at(-1)?.payload as Record<string, unknown>;
  assert.equal('note' in payload, false, 'whitespace note is omitted');

  const blocked = await store.blockTask('t1', '  waiting for access  ');
  assert.equal(blocked.ok, true);
  const blockPayload = calls.find((call) => call.channel === IPC_CHANNELS.taskBlock)?.payload;
  assert.deepEqual(blockPayload, { taskId: 't1', reason: 'waiting for access' });
  assert.ok(store.state.notice);
  assert.equal(store.state.taskBusy, false);
});

test('store: unblocking and loading dispatches report their failures and successes', async () => {
  let failDispatches = true;
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskUnblock) return task;
    if (channel === IPC_CHANNELS.taskDispatches) {
      if (failDispatches) throw new Error('history unavailable');
      return [dispatch];
    }
    if (channel === IPC_CHANNELS.taskList) return [task];
    return refreshDefault(channel);
  });

  const failed = await store.loadTaskDispatches('t1');
  assert.equal(failed.ok, false);
  assert.equal(store.state.taskError, 'history unavailable');

  failDispatches = false;
  const loaded = await store.loadTaskDispatches('t1');
  assert.deepEqual(loaded, { ok: true, detail: '' });
  assert.equal(store.state.taskDispatches.t1?.length, 1);

  const unblocked = await store.unblockTask('t1');
  assert.equal(unblocked.ok, true);
  assert.ok(store.state.notice);
  assert.deepEqual(
    calls.find((call) => call.channel === IPC_CHANNELS.taskUnblock)?.payload,
    { taskId: 't1' },
  );

  await store.refreshTasks();
  assert.equal(store.state.tasks.length, 1);
});

test('store: refreshTasks keeps the previous board when the read fails or is not a list', async () => {
  let mode: 'fail' | 'object' | 'list' = 'fail';
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.taskList) {
      if (mode === 'fail') throw new Error('offline');
      if (mode === 'object') return { entries: [] };
      return [task];
    }
    return refreshDefault(channel);
  });
  store.set({ tasks: [task as never] });

  await store.refreshTasks();
  assert.equal(store.state.tasks.length, 1);

  mode = 'object';
  await store.refreshTasks();
  assert.equal(store.state.tasks.length, 1);
  assert.equal(store.state.taskError, null, 'a failed optional read does not raise the form error');

  mode = 'list';
  await store.refreshTasks();
  assert.equal(store.state.tasks[0]?.id, 't1');
});

// --- memory ---------------------------------------------------------------------

test('store: editing memory sends the patch, refreshes and notices success', async () => {
  const record = {
    id: 'm1', scope: 'long-term', ownerId: null, groupId: null, text: 'edited',
    keywords: ['edited'], importance: 0.7, createdAt: 1, expiresAt: null,
  };
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.memoryList) return [record];
    if (channel === IPC_CHANNELS.memoryEdit) return record;
    return refreshDefault(channel);
  });

  const result = await store.editMemory('m1', { text: 'edited', importance: 0.7, expiresAt: null });

  assert.deepEqual(result, { ok: true, detail: '' });
  assert.equal(store.state.memoryBusy, false);
  assert.equal(store.state.memoryError, null);
  assert.ok(store.state.notice);
  assert.equal(store.state.memories[0]?.text, 'edited');
  const payload = calls.find((call) => call.channel === IPC_CHANNELS.memoryEdit)?.payload;
  assert.deepEqual(payload, { recordId: 'm1', text: 'edited', importance: 0.7, expiresAt: null });
});

test('store: a rejected memory edit and clear keep their errors on the panel', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.memoryEdit) throw new Error('Unknown memory record: m9');
    if (channel === IPC_CHANNELS.memoryClear) throw new Error('clear failed');
    return refreshDefault(channel);
  });
  store.set({ notice: null });

  const edited = await store.editMemory('m9', { importance: 0.1 });
  assert.equal(edited.ok, false);
  assert.equal(edited.detail, 'Unknown memory record: m9');
  assert.equal(store.state.memoryError, 'Unknown memory record: m9');
  assert.equal(store.state.memoryBusy, false);
  assert.equal(store.state.notice, null);

  const cleared = await store.clearMemories({ scope: 'session' });
  assert.equal(cleared.ok, false);
  assert.equal(store.state.memoryError, 'clear failed');
  assert.equal(store.state.memoryBusy, false);
});

test('store: clearing memory forwards the filter and reports how many were removed', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.memoryClear) return { removed: 3 };
    return refreshDefault(channel);
  });

  const result = await store.clearMemories({ scope: 'persona', ownerId: 'a1' });
  assert.deepEqual(result, { ok: true, detail: '' });
  assert.match(store.state.notice ?? '', /3/);
  const payload = calls.find((call) => call.channel === IPC_CHANNELS.memoryClear)?.payload;
  assert.deepEqual(payload, { scope: 'persona', ownerId: 'a1' });
  assert.equal(store.state.memoryBusy, false);
  assert.equal(store.state.memoryError, null);
});

test('store: exporting memory produces a dated JSON document or a visible failure', async () => {
  const exportedAt = Date.UTC(2026, 11, 16, 8, 0, 0);
  const snapshot = {
    kind: 'looma-desk-memory', version: 1, exportedAt,
    records: [{
      id: 'm1', scope: 'long-term', ownerId: null, groupId: null, text: 'fact',
      keywords: ['fact'], importance: 0.5, createdAt: 1, expiresAt: null,
    }],
    injections: [],
  };
  let fail = false;
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.memoryExport) {
      if (fail) throw new Error('disk unavailable');
      return snapshot;
    }
    return refreshDefault(channel);
  });

  const result = await store.exportMemories();
  assert.equal(result.ok, true);
  assert.equal(result.filename, 'looma-memory-2026-12-16.json');
  assert.deepEqual(JSON.parse(result.document ?? ''), snapshot);
  assert.ok(store.state.notice);
  assert.equal(store.state.memoryBusy, false);
  assert.equal(store.state.memoryError, null);

  fail = true;
  store.set({ notice: null });
  const failed = await store.exportMemories();
  assert.equal(failed.ok, false);
  assert.equal(failed.filename, '');
  assert.equal(failed.document, null);
  assert.equal(failed.detail, 'disk unavailable');
  assert.match(store.state.memoryError ?? '', /disk unavailable/);
  assert.equal(store.state.memoryBusy, false);
  assert.equal(store.state.notice, null);
});

test('store: a malformed memory export result is a failure, not an empty download', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.memoryExport) return { kind: 'looma-desk-memory' };
    return refreshDefault(channel);
  });
  store.set({ notice: null });

  const result = await store.exportMemories();

  assert.equal(result.ok, false);
  assert.equal(result.document, null);
  assert.ok(store.state.memoryError);
  assert.equal(store.state.notice, null);
  assert.equal(store.state.memoryBusy, false);
});
