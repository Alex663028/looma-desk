import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { CatalogActionOutcome } from '../src/renderer/view-model/catalog-view.ts';
import { failureDetail, performAction } from '../src/renderer/view-model/action-feedback.ts';
import { getLocale, setLocale } from '../src/renderer/view-model/i18n.ts';

const previousLocale = getLocale();
beforeEach(() => setLocale('zh'));
afterEach(() => setLocale(previousLocale));

// The bug this file exists for: clicking install ran the work and then displayed
// nothing at all, so the interface looked dead. Every action must produce a result
// the panel can render, and must clear its busy state even when it throws.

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

const entry = {
  id: 'claude-code', name: 'Claude Code', publisher: 'Anthropic', description: '',
  kind: 'npm', binary: 'claude', license: 'MIT', homepage: null, verified: true,
  state: 'not-installed', installedVersion: null, latestVersion: '1.0.0',
  detail: '', warning: null,
};

test('store: a successful install produces a visible result', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.agentCatalogInstall) {
      return { ok: true, command: 'npm install --global x', detail: '已安装 1.0.0', version: '1.0.0' };
    }
    return { entries: [entry] };
  });

  await store.catalogInstall('claude-code');

  assert.equal(store.state.catalogBusyId, null, 'the spinner must stop');
  assert.equal(store.state.busy, false);
  assert.ok(store.state.catalogResult, 'a result is required or the click looks ignored');
  assert.equal(store.state.catalogResult!.ok, true);
  assert.equal(store.state.catalogResult!.id, 'claude-code');
  assert.match(store.state.catalogResult!.detail, /已安装/);
  assert.equal(store.state.catalogResult!.command, 'npm install --global x');
  assert.match(store.state.notice ?? '', /已安装/);
});

test('store: a failed install produces a visible failure, not silence', async () => {
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.agentCatalogInstall) {
      return { ok: false, command: 'npm install --global x', detail: 'EACCES', version: null };
    }
    return { entries: [] };
  });

  await store.catalogInstall('claude-code');

  assert.equal(store.state.catalogBusyId, null);
  assert.ok(store.state.catalogResult);
  assert.equal(store.state.catalogResult!.ok, false);
  assert.equal(store.state.catalogError, 'EACCES');
});

test('store: a thrown error still clears the spinner and reports', async () => {
  const { store } = storeWith(() => {
    throw new Error('host unreachable');
  });

  await store.catalogInstall('claude-code');

  assert.equal(store.state.catalogBusyId, null, 'a thrown error must not leave a permanent spinner');
  assert.equal(store.state.busy, false);
  assert.equal(store.state.catalogError, 'host unreachable');
  assert.equal(store.state.catalogResult?.ok, false);
});

test('store: the previous result is cleared when a new action starts', async () => {
  let resolveInstall!: (value: unknown) => void;
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.agentCatalogInstall) {
      return new Promise((resolve) => { resolveInstall = resolve; });
    }
    return { entries: [] };
  });

  // Seed a stale result from an earlier action.
  const stale: CatalogActionOutcome = { id: 'old', ok: true, detail: 'old', command: '' };
  store.state = { ...store.state, catalogResult: stale };

  const pending = store.catalogInstall('claude-code');
  // While the install runs the row is marked busy and the old result is gone.
  assert.equal(store.state.catalogBusyId, 'claude-code');
  const cleared = store.state.catalogResult;
  assert.equal(cleared, null, 'a stale message must not be mistaken for this one');

  resolveInstall({ ok: true, command: 'npm i', detail: 'done', version: '1.0.0' });
  await pending;
  assert.equal(store.state.catalogResult?.id, 'claude-code');
});

test('store: the catalog is re-read after a successful action', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.agentCatalogInstall) {
      return { ok: true, command: 'npm i', detail: 'ok', version: '1.0.0' };
    }
    return {
      entries: [{ ...entry, state: 'installed', installedVersion: '1.0.0' }],
    };
  });

  await store.catalogInstall('claude-code');

  assert.ok(calls.some((c) => c.channel === IPC_CHANNELS.agentCatalogList), 'the row must show the new version');
  assert.equal(store.state.catalog[0]?.state, 'installed');
});

test('store: loading the catalog reports its own errors', async () => {
  const { store } = storeWith(() => {
    throw new Error('catalog unavailable');
  });
  await store.loadCatalog();
  assert.equal(store.state.catalogError, 'catalog unavailable');
  assert.equal(store.state.busy, false);
});

test('store: saving toolchain dirs reports the host answer, including clearing', async () => {
  // The card must show what the host answered right away, and an empty input must
  // be able to clear the saved list instead of merely re-reading the old state.
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.toolchainSetDirs) {
      return {
        ok: true, dirs: [], managerId: null, managerLabel: null,
        node: null, nodeVersion: null, npm: null, npmVersion: null,
      };
    }
    if (channel === IPC_CHANNELS.toolchainStatus) {
      return {
        dirs: [], managerId: null, managerLabel: null,
        node: null, nodeVersion: null, npm: null, npmVersion: null, reason: null,
      };
    }
    return { entries: [] };
  });

  await store.setToolchainDirs([]);

  const sentEmpty = calls.some((c) => c.channel === IPC_CHANNELS.toolchainSetDirs
    && (c.payload as { dirs: string[] }).dirs.length === 0);
  assert.ok(sentEmpty, 'an empty list is sent, not skipped');
  assert.equal(store.state.toolchainBusy, false, 'the busy flag must clear');
  assert.deepEqual(store.state.toolchain?.dirs, [], 'the saved list is cleared');
  assert.equal(store.state.catalogResult?.id, 'toolchain', 'the outcome is shown');
});

test('store: the manager path survives both toolchain reads', async () => {
  // The card shows the manager location from `toolchain.npm`. A loadToolchain()
  // after a save used to overwrite the hand-mapped object with the host answer,
  // which has a different field list, so a value present in one read vanished in
  // the next and the row fell back to "not found".
  const answer = {
    dirs: ['D:\\'], managerId: 'npm', managerLabel: 'npm',
    node: 'D:\\node.exe', nodeVersion: 'v20.11.0',
    npm: 'D:\\npm.CMD', npmVersion: '10.0.0', reason: null,
  };
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.toolchainSetDirs) return { ok: true, ...answer };
    if (channel === IPC_CHANNELS.toolchainStatus) return answer;
    return { entries: [] };
  });

  await store.setToolchainDirs(['D:\\']);
  assert.equal(store.state.toolchain?.npm, 'D:\\npm.CMD', 'the path is kept after the follow-up read');
  assert.equal(store.state.toolchain?.npmVersion, '10.0.0');
  assert.equal(store.state.toolchain?.managerLabel, 'npm');

  await store.loadToolchain();
  assert.equal(store.state.toolchain?.npm, 'D:\\npm.CMD', 'a plain read carries the same field');
  assert.equal(store.state.dirsInput, 'D:\\', 'the input mirrors what is saved');
});

test('store: rejected writes resolve with a visible failure instead of an unhandled rejection', async () => {
  const cases = [
    { method: 'removeProvider' as const, channel: IPC_CHANNELS.providerRemove },
    { method: 'addModel' as const, channel: IPC_CHANNELS.modelAdd },
    { method: 'removeModel' as const, channel: IPC_CHANNELS.modelRemove },
    { method: 'setKey' as const, channel: IPC_CHANNELS.credentialSet },
    { method: 'writeMemory' as const, channel: IPC_CHANNELS.memoryWrite },
    { method: 'forgetMemory' as const, channel: IPC_CHANNELS.memoryForget },
    { method: 'installSkill' as const, channel: IPC_CHANNELS.skillInstall },
    { method: 'revokeDevice' as const, channel: IPC_CHANNELS.remoteRevoke },
  ];
  for (const { method, channel: failedChannel } of cases) {
    const { store } = storeWith((channel) => {
      if (channel === failedChannel) throw new Error(`${method} rejected`);
      throw new Error('refresh unavailable');
    });

    let result;
    if (method === 'addModel' || method === 'removeModel') {
      result = await store[method]('p1', 'model-a');
    } else if (method === 'setKey') {
      result = await store[method]('default', 'secret');
    } else if (method === 'writeMemory') {
      result = await store[method]('a fact', 'long-term');
    } else if (method === 'installSkill') {
      result = await store[method]('---\nname: test\n---', 'local://paste');
    } else {
      result = await store[method]('id-1');
    }

    assert.deepEqual(result, { ok: false, detail: `${method} rejected` }, method);
    assert.equal(
      method === 'revokeDevice' ? store.state.remoteError : store.state.error,
      `${method} rejected`,
      `${method} must record the failure where its panel can show it`,
    );
    assert.equal(store.state.busy, false, `${method} must not leave a spinner`);
  }
});

test('store: false host results are failures, not silent successes', async () => {
  const cases = [
    { method: 'removeProvider' as const, channel: IPC_CHANNELS.providerRemove },
    { method: 'removeModel' as const, channel: IPC_CHANNELS.modelRemove },
    { method: 'forgetMemory' as const, channel: IPC_CHANNELS.memoryForget },
    { method: 'revokeDevice' as const, channel: IPC_CHANNELS.remoteRevoke },
  ];
  for (const { method, channel } of cases) {
    const { store } = storeWith((requested) => requested === channel ? { removed: false, revoked: false } : []);
    const result = method === 'removeModel'
      ? await store[method]('p1', 'model-a')
      : await store[method]('id-1');
    assert.equal(result.ok, false, method);
    assert.equal(result.detail.length > 0, true, `${method} needs an explanation`);
  }
});

test('store: remote reads report failures and a successful read clears them', async () => {
  let unavailable = true;
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.remoteAudit) {
      if (unavailable) throw new Error('audit unavailable');
      return [];
    }
    throw new Error('unexpected channel');
  });

  const failed = await store.loadAudit();
  assert.equal(failed.ok, false);
  assert.equal(store.state.remoteError, 'audit unavailable');

  unavailable = false;
  const succeeded = await store.loadAudit();
  assert.equal(succeeded.ok, true);
  assert.equal(store.state.remoteError, null);
});

test('store: successful memory and key writes resolve successfully', async () => {
  const empty = {
    providers: [], models: [], presets: [], bindings: {}, enabled: false,
    total: { tokensIn: 0, tokensOut: 0, cost: 0 }, byAgent: {}, byGroup: {}, hardStops: [],
  };
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.memoryWrite) return { id: 'm1' };
    if (channel === IPC_CHANNELS.credentialSet) return { ok: true, persistent: false };
    if (channel === IPC_CHANNELS.credentialStatus) return { refs: ['default'], persistent: false };
    return empty[channel as keyof typeof empty] ?? [];
  });

  assert.deepEqual(await store.writeMemory('a fact', 'long-term'), { ok: true, detail: '' });
  assert.deepEqual(await store.setKey('default', 'secret'), { ok: true, detail: '' });
});

test('action feedback: asynchronous success and failure control draft clearing', async () => {
  let cleared = 0;
  let failure: string | null = null;
  const ok = await performAction(async () => ({ ok: true }), () => { cleared += 1; }, (message) => { failure = message; });
  assert.equal(ok, true);
  assert.equal(cleared, 1);

  const rejected = await performAction(async () => { throw new Error('write failed'); }, () => { cleared += 1; }, (message) => { failure = message; });
  assert.equal(rejected, false);
  assert.equal(cleared, 1, 'a failed write must not clear the draft');
  assert.equal(failure, 'write failed');

  const falseResult = await performAction(async () => ({ ok: false, detail: 'host refused' }), () => { cleared += 1; }, (message) => { failure = message; });
  assert.equal(falseResult, false);
  assert.equal(cleared, 1, 'a host refusal must not clear the draft either');
  assert.equal(failure, 'host refused');
});

test('action feedback: false flags and reasons are surfaced', () => {
  setLocale('zh');
  assert.equal(failureDetail({ removed: false }), '操作失败，请重试');
  assert.equal(failureDetail({ revoked: false, reason: 'device not found' }), 'device not found');
  assert.equal(failureDetail({ ok: false }), '操作失败，请重试');
  assert.equal(failureDetail({ ok: true }), null);
  assert.equal(failureDetail(undefined), null);

  setLocale('en');
  assert.equal(failureDetail({ removed: false }), 'The action failed. Please try again.');
});

test('store: update and remove both produce results', async () => {
  const cases = [
    { method: 'catalogUpdate' as const, channel: IPC_CHANNELS.agentCatalogUpdate },
    { method: 'catalogRemove' as const, channel: IPC_CHANNELS.agentCatalogRemove },
  ];
  for (const { method, channel: expected } of cases) {
    const { store } = storeWith((channel) => {
      if (channel === expected) {
        return { ok: true, command: 'npm x', detail: 'ok', version: null };
      }
      return { entries: [] };
    });
    await store[method]('claude-code');
    assert.ok(store.state.catalogResult, `${method} must report`);
    assert.equal(store.state.catalogResult!.ok, true, method);
    assert.equal(store.state.catalogBusyId, null, method);
  }
});

test('store: false catalog results never emit a success notice in either locale', async () => {
  const cases = [
    { method: 'catalogInstall' as const, channel: IPC_CHANNELS.agentCatalogInstall },
    { method: 'catalogUpdate' as const, channel: IPC_CHANNELS.agentCatalogUpdate },
    { method: 'catalogRemove' as const, channel: IPC_CHANNELS.agentCatalogRemove },
  ];
  for (const locale of ['zh', 'en'] as const) {
    setLocale(locale);
    for (const { method, channel: failedChannel } of cases) {
      const { store } = storeWith((channel) => {
        if (channel === failedChannel) {
          return { ok: false, command: 'npm x', detail: 'host refused', version: null };
        }
        // The follow-up read succeeds; it must not erase the action failure.
        return { entries: [entry] };
      });
      store.set({ notice: 'stale success' });

      await store[method]('claude-code');

      assert.equal(store.state.notice, null, `${locale}/${method}`);
      assert.equal(store.state.catalogError, 'host refused', `${locale}/${method}`);
      assert.equal(store.state.catalogResult?.ok, false, `${locale}/${method}`);
      assert.equal(store.state.catalogBusyId, null, `${locale}/${method}`);
      assert.equal(store.state.busy, false, `${locale}/${method}`);
    }
  }
});

test('store: successful catalog notices use the active locale', async () => {
  const cases = [
    { method: 'catalogInstall' as const, channel: IPC_CHANNELS.agentCatalogInstall, zh: '已安装', en: 'Installed' },
    { method: 'catalogUpdate' as const, channel: IPC_CHANNELS.agentCatalogUpdate, zh: '已更新', en: 'Updated' },
    { method: 'catalogRemove' as const, channel: IPC_CHANNELS.agentCatalogRemove, zh: '已卸载', en: 'Removed' },
  ];
  for (const locale of ['zh', 'en'] as const) {
    setLocale(locale);
    for (const { method, channel, zh, en } of cases) {
      const { store } = storeWith((requested) => requested === channel
        ? { ok: true, command: 'npm x', detail: 'done', version: null }
        : { entries: [] });
      await store[method]('claude-code');
      assert.equal(store.state.notice, `${locale === 'zh' ? zh : en}：done`, `${locale}/${method}`);
    }
  }
});

test('store: a failed runtime install survives successful follow-up reads', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.runtimeInstall) {
      return { ok: false, detail: 'checksum mismatch', version: null, path: null };
    }
    if (channel === IPC_CHANNELS.runtimeStatus) {
      return { kind: 'system', version: 'v24.0.0', path: 'C:\\node.exe', detail: 'ready', latestLts: null };
    }
    if (channel === IPC_CHANNELS.agentCatalogList) return { entries: [entry] };
    throw new Error(`unexpected channel: ${channel}`);
  });

  await store.installRuntime();

  assert.equal(store.state.runtimeBusy, false);
  assert.equal(store.state.runtimeError, 'checksum mismatch');
  assert.equal(store.state.catalogResult?.id, 'runtime');
  assert.equal(store.state.catalogResult?.ok, false);
  assert.equal(store.state.catalogResult?.detail, 'checksum mismatch');
  assert.equal(store.state.catalogError, null, 'the catalog read itself succeeded');
  assert.deepEqual(calls.map((call) => call.channel), [
    IPC_CHANNELS.runtimeInstall,
    IPC_CHANNELS.runtimeStatus,
    IPC_CHANNELS.agentCatalogList,
    // Listing the catalog backfills roster agents, so the roster is re-read.
    IPC_CHANNELS.agentList,
    IPC_CHANNELS.agentBindings,
  ]);
});

test('store: a refused toolchain write remains a failure after successful reads', async () => {
  setLocale('zh');
  const status = {
    dirs: ['C:\\node'], managerId: 'npm', managerLabel: 'npm',
    node: 'C:\\node\\node.exe', nodeVersion: 'v24.0.0',
    npm: 'C:\\node\\npm.cmd', npmVersion: '11.0.0', reason: null,
  };
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.toolchainSetDirs) return { ok: false, ...status };
    if (channel === IPC_CHANNELS.toolchainStatus) return status;
    if (channel === IPC_CHANNELS.agentCatalogList) return { entries: [entry] };
    throw new Error(`unexpected channel: ${channel}`);
  });

  await store.setToolchainDirs(['C:\\node']);

  assert.equal(store.state.toolchainBusy, false);
  assert.equal(store.state.toolchainError, '无法保存工具链目录');
  assert.equal(store.state.catalogResult?.id, 'toolchain');
  assert.equal(store.state.catalogResult?.ok, false);
  assert.equal(store.state.catalogResult?.detail, '无法保存工具链目录');
  assert.deepEqual(store.state.toolchain?.dirs, ['C:\\node']);
});

test('store: a thrown toolchain write clears busy state and keeps the previous card', async () => {
  const status = {
    dirs: ['D:\\node'], managerId: 'npm', managerLabel: 'npm',
    node: 'D:\\node\\node.exe', nodeVersion: 'v24.0.0',
    npm: 'D:\\node\\npm.cmd', npmVersion: '11.0.0', reason: null,
  };
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.toolchainSetDirs) throw new Error('disk full');
    throw new Error(`unexpected channel: ${channel}`);
  });
  store.set({ toolchain: status, dirsInput: 'D:\\node' });

  await store.setToolchainDirs(['D:\\node']);

  assert.equal(store.state.toolchainBusy, false);
  assert.equal(store.state.toolchainError, 'disk full');
  assert.equal(store.state.catalogResult?.ok, false);
  assert.deepEqual(store.state.toolchain, status);
  assert.equal(store.state.dirsInput, 'D:\\node');
});

test('store: post-grant read failures stay visible and never claim success', async () => {
  for (const failedChannel of [IPC_CHANNELS.remoteDevices, IPC_CHANNELS.remoteAudit]) {
    const { store, calls } = storeWith((channel) => {
      if (channel === IPC_CHANNELS.remoteGrant) return { granted: true, reason: '' };
      if (channel === failedChannel) throw new Error(`${failedChannel} unavailable`);
      if (channel === IPC_CHANNELS.remoteDevices) return { devices: [{ id: 'd1' }] };
      if (channel === IPC_CHANNELS.remoteAudit) return [];
      throw new Error(`unexpected channel: ${channel}`);
    });
    store.set({ notice: 'stale success' });

    await store.grantSend('d1');

    assert.equal(store.state.notice, null, failedChannel);
    assert.equal(store.state.remoteError, `${failedChannel} unavailable`, failedChannel);
    assert.deepEqual(calls.map((call) => call.channel), failedChannel === IPC_CHANNELS.remoteDevices
      ? [IPC_CHANNELS.remoteGrant, IPC_CHANNELS.remoteDevices]
      : [IPC_CHANNELS.remoteGrant, IPC_CHANNELS.remoteDevices, IPC_CHANNELS.remoteAudit]);
  }
});

test('store: a grant refusal reports its reason without success follow-ups', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.remoteGrant) return { granted: false, reason: 'device revoked' };
    throw new Error(`unexpected channel: ${channel}`);
  });

  await store.grantSend('d1');

  assert.equal(store.state.remoteError, 'device revoked');
  assert.equal(store.state.notice, null);
  assert.deepEqual(calls.map((call) => call.channel), [IPC_CHANNELS.remoteGrant]);
});

test('store: polling unchanged live stream text does not notify subscribers again', async () => {
  let live: { agentId: string; text: string } | null = null;
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.groupStream) return live;
    throw new Error(`unexpected channel: ${channel}`);
  });
  let notifications = 0;
  store.subscribe(() => { notifications += 1; });

  await store.refreshStream('g1');
  assert.equal(notifications, 0, 'no live text yet: nothing changed');

  live = { agentId: 'a1', text: 'Hel' };
  await store.refreshStream('g1');
  assert.equal(notifications, 1);
  assert.deepEqual(store.state.liveByGroup.g1, { agentId: 'a1', text: 'Hel' });

  // The 250 ms poll returns the same text while the provider is quiet.
  await store.refreshStream('g1');
  assert.equal(notifications, 1, 'unchanged text must not re-render the app');

  live = { agentId: 'a1', text: 'Hello' };
  await store.refreshStream('g1');
  assert.equal(notifications, 2);

  live = null;
  await store.refreshStream('g1');
  assert.equal(notifications, 3);
  assert.equal(store.state.liveByGroup.g1, undefined);
});
