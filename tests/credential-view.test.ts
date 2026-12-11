import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { describeCredentialStorage, describeKeyStorage } from '../src/renderer/view-model/credential-view.ts';
import { t, setLocale } from '../src/renderer/view-model/i18n.ts';

// The bug this file exists for: `credential.status` was declared in the contract and
// answered by the host, but the renderer never asked, so the settings card hardcoded
// "memory only". Once the desktop shell started sealing keys in the OS keystore that
// was a false statement about where a secret lives.

function storeWith(handler: (channel: string, payload: unknown) => unknown): { store: AppStore; calls: string[] } {
  const calls: string[] = [];
  const store = new AppStore((async (channel: string, payload: unknown) => {
    calls.push(channel);
    return handler(channel, payload);
  }) as never);
  return { store, calls };
}

// The empty answer every other channel needs so `refresh()` can complete.
function discovered(): Record<string, unknown> {
  return {
    providers: { providers: [] },
    models: { models: [] },
    presets: { presets: [] },
    bindings: { bindings: {} },
    enabled: false,
    total: { tokensIn: 0, tokensOut: 0, cost: 0 },
    byAgent: {},
    byGroup: {},
    hardStops: [],
  };
}

test('credential status: the store asks the host and keeps the answer', async () => {
  const { store, calls } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.credentialStatus) return { refs: ['default'], persistent: true };
    return [];
  });

  await store.loadCredentials();

  assert.ok(calls.includes(IPC_CHANNELS.credentialStatus), 'the host must actually be asked');
  assert.deepEqual(store.state.credentials, { refs: ['default'], persistent: true });
});

test('credential status: an unreachable host leaves the state unknown, not "session"', async () => {
  // A paired phone cannot reach this channel, and guessing "memory only" there would
  // be the same false claim in a different place.
  const { store } = storeWith(() => { throw new Error('channel not remotely exposed'); });
  await store.loadCredentials();
  assert.equal(store.state.credentials, null);
});

test('credential status: saving a key refreshes the reported storage', async () => {
  let persistent = false;
  const { store } = storeWith((channel) => {
    if (channel === IPC_CHANNELS.credentialStatus) return { refs: persistent ? ['default'] : [], persistent };
    if (channel === IPC_CHANNELS.credentialSet) { persistent = true; return { ok: true, persistent: true }; }
    return discovered()[channel as string] ?? [];
  });

  await store.setKey('default', 'sk-x');

  assert.deepEqual(store.state.credentials, { refs: ['default'], persistent: true }, 'the card follows the save');
  assert.match(store.state.notice ?? '', /重启/);
});

test('credential view: unknown is its own state, never folded into memory-only', () => {
  setLocale('zh');
  const unknown = describeCredentialStorage(null);
  assert.equal(unknown.storage, 'unknown');
  assert.equal(unknown.persistent, false, 'nothing may claim persistence before the host answers');
  assert.notEqual(unknown.badge, t('settings.apiKeysSession'));

  const session = describeCredentialStorage({ persistent: false });
  assert.equal(session.storage, 'session');
  const persisted = describeCredentialStorage({ persistent: true });
  assert.equal(persisted.storage, 'persistent');
  assert.equal(persisted.persistent, true);

  // Every state says something different, so the three are distinguishable on screen.
  assert.equal(new Set([unknown.badge, session.badge, persisted.badge]).size, 3);
  assert.equal(new Set([unknown.detail, session.detail, persisted.detail]).size, 3);
});

test('credential view: the per-key badge matches the reported storage', () => {
  setLocale('zh');
  assert.equal(describeKeyStorage({ persistent: true }), t('models.keyStoragePersistent'));
  assert.equal(describeKeyStorage({ persistent: false }), t('models.keyStorageSession'));
  assert.equal(describeKeyStorage(null), t('models.keyStorageUnknown'));
});

test('credential view: an unasked status still renders in both locales', () => {
  for (const locale of ['zh', 'en'] as const) {
    setLocale(locale);
    const view = describeCredentialStorage(null);
    assert.ok(view.badge.length > 0 && view.detail.length > 0, locale);
    assert.ok(!view.badge.startsWith('settings.'), `${locale} must not show a raw key`);
  }
  setLocale('zh');
});
