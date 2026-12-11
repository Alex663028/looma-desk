import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { CatalogActionOutcome } from '../src/renderer/view-model/catalog-view.ts';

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

  assert.ok(calls.some((c) => c.channel === IPC_CHANNELS.toolchainSetDirs && (c.payload as { dirs: string[] }).dirs.length === 0), 'an empty list is sent, not skipped');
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
