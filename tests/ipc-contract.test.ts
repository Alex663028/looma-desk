import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANNEL_DEPRECATIONS,
  CHANNEL_REGISTRY,
  IPC_CHANNELS,
  IPC_CONTRACT_VERSION,
  channelDescriptor,
  createChannelRegistry,
  type ChannelDeprecation,
  type IpcChannel,
} from '../src/contracts/ipc.ts';
import { AppHost } from '../src/host/app-host.ts';

test('contract version is a positive integer', () => {
  assert.ok(Number.isInteger(IPC_CONTRACT_VERSION));
  assert.ok(IPC_CONTRACT_VERSION >= 1);
});

test('channel registry covers every channel exactly once', () => {
  const channels = Object.values(IPC_CHANNELS);
  assert.equal(new Set(channels).size, channels.length, 'duplicate channel strings');
  const registry = CHANNEL_REGISTRY as Record<string, unknown>;
  assert.deepEqual(Object.keys(registry).sort(), [...channels].sort());
  for (const channel of channels) {
    const descriptor = CHANNEL_REGISTRY[channel];
    assert.equal(descriptor.channel, channel);
    assert.ok(Number.isInteger(descriptor.introducedIn));
    assert.ok(descriptor.introducedIn >= 1);
    assert.ok(descriptor.introducedIn <= IPC_CONTRACT_VERSION);
    assert.equal(descriptor.deprecatedSince, null);
    assert.equal(descriptor.replacedBy, null);
    assert.equal(descriptor.removedIn, null);
    assert.equal(descriptor.note, null);
  }
});

test('registry and descriptors are frozen', () => {
  assert.ok(Object.isFrozen(CHANNEL_REGISTRY));
  assert.ok(Object.isFrozen(CHANNEL_DEPRECATIONS));
  for (const descriptor of Object.values(CHANNEL_REGISTRY)) {
    assert.ok(Object.isFrozen(descriptor));
  }
});

test('channelDescriptor resolves known channels and rejects unknown or prototype keys', () => {
  assert.equal(channelDescriptor(IPC_CHANNELS.appInfo), CHANNEL_REGISTRY[IPC_CHANNELS.appInfo]);
  assert.equal(channelDescriptor('looma:missing'), null);
  assert.equal(channelDescriptor('toString'), null);
  assert.equal(channelDescriptor('__proto__'), null);
  assert.equal(channelDescriptor(''), null);
});

test('deprecation overrides are validated before they can enter the registry', () => {
  const active = IPC_CHANNELS.agentActivity;
  const next = IPC_CHANNELS.agentList;
  assert.throws(
    () => createChannelRegistry(
      { 'looma:nope': { deprecatedSince: 1 } } as unknown as Partial<Record<IpcChannel, ChannelDeprecation>>,
    ),
    /unknown channel/,
  );
  assert.throws(
    () => createChannelRegistry({ [active]: { deprecatedSince: 0 } }),
    /invalid deprecatedSince/,
  );
  assert.throws(
    () => createChannelRegistry({ [active]: { deprecatedSince: IPC_CONTRACT_VERSION + 1 } }),
    /in the future/,
  );
  assert.throws(
    () => createChannelRegistry({ [active]: { deprecatedSince: 1, removedIn: 1 } }),
    /later than deprecatedSince/,
  );
  assert.throws(
    () => createChannelRegistry({ [active]: { deprecatedSince: 1, replacedBy: 'looma:nope' as IpcChannel } }),
    /not a registered channel/,
  );
});

test('a valid deprecation window is described without mutating the live registry', () => {
  const deprecated = IPC_CHANNELS.agentActivity;
  const replacement = IPC_CHANNELS.agentList;
  const upcoming = createChannelRegistry({
    [deprecated]: {
      deprecatedSince: IPC_CONTRACT_VERSION,
      replacedBy: replacement,
      note: 'use agentList',
    },
  });
  assert.equal(upcoming[deprecated].deprecatedSince, IPC_CONTRACT_VERSION);
  assert.equal(upcoming[deprecated].replacedBy, replacement);
  assert.equal(upcoming[deprecated].note, 'use agentList');
  assert.equal(upcoming[deprecated].removedIn, null);
  assert.equal(CHANNEL_REGISTRY[deprecated].deprecatedSince, null, 'live registry must stay unchanged');
});

test('appInfo reports the contract version the host speaks', async () => {
  const host = new AppHost();
  try {
    const info = await host.dispatch(IPC_CHANNELS.appInfo, undefined) as { contractVersion: number; localOnly: boolean };
    assert.equal(info.contractVersion, IPC_CONTRACT_VERSION);
    assert.equal(info.localOnly, true);
  } finally {
    host.close();
  }
});
