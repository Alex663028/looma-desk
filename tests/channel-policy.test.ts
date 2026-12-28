// Channel policy invariants.
//
// Every contract channel must be classified for persistence and payload shape. The
// compiler already refuses a table that misses a channel; these tests defend the
// same property at runtime and prove dispatch() rejects malformed envelopes before
// a handler can cast them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import {
  CHANNEL_PAYLOAD_KIND,
  CHANNEL_PERSISTENCE,
  CHANNELS_REQUIRING_SAVE,
  ChannelPayloadError,
  READ_ONLY_CHANNELS,
  validateChannelPayload,
} from '../src/host/channel-policy.ts';
import { AppHost } from '../src/host/app-host.ts';
import { CHANNEL_CAPABILITY } from '../src/host/secure-gateway.ts';

const allChannels = Object.values(IPC_CHANNELS);

test('channels: persistence table covers every contract channel exactly once', () => {
  const classified = Object.keys(CHANNEL_PERSISTENCE).sort();
  assert.deepEqual(classified, [...allChannels].sort());
  for (const channel of allChannels) {
    const value = CHANNEL_PERSISTENCE[channel];
    assert.ok(value === 'save' || value === 'none', `${channel} has a valid persistence value`);
    assert.equal(CHANNELS_REQUIRING_SAVE.has(channel), value === 'save', `${channel} save set matches the table`);
    assert.equal(READ_ONLY_CHANNELS.has(channel), value === 'none', `${channel} read-only set matches the table`);
  }
  assert.equal(CHANNELS_REQUIRING_SAVE.size + READ_ONLY_CHANNELS.size, allChannels.length);
  assert.equal([...CHANNELS_REQUIRING_SAVE].filter((c) => READ_ONLY_CHANNELS.has(c)).length, 0);
});

test('channels: payload table covers every contract channel and is internally consistent', () => {
  assert.deepEqual(Object.keys(CHANNEL_PAYLOAD_KIND).sort(), [...allChannels].sort());
  for (const channel of allChannels) {
    const kind = CHANNEL_PAYLOAD_KIND[channel];
    assert.ok(kind === 'none' || kind === 'optional' || kind === 'required', `${channel} has a valid kind`);
  }
  // Spot-check the three categories against the contract's request map.
  assert.equal(CHANNEL_PAYLOAD_KIND[IPC_CHANNELS.appInfo], 'none');
  assert.equal(CHANNEL_PAYLOAD_KIND[IPC_CHANNELS.memoryClear], 'optional');
  assert.equal(CHANNEL_PAYLOAD_KIND[IPC_CHANNELS.agentCreate], 'required');
});

test('channels: validateChannelPayload accepts each kind only with its expected envelope', () => {
  assert.doesNotThrow(() => validateChannelPayload(IPC_CHANNELS.appInfo, undefined));
  assert.doesNotThrow(() => validateChannelPayload(IPC_CHANNELS.appInfo, null));
  assert.throws(() => validateChannelPayload(IPC_CHANNELS.appInfo, {}), ChannelPayloadError);
  assert.doesNotThrow(() => validateChannelPayload(IPC_CHANNELS.taskList, undefined));
  assert.doesNotThrow(() => validateChannelPayload(IPC_CHANNELS.taskList, { groupId: 'g' }));
  assert.throws(() => validateChannelPayload(IPC_CHANNELS.taskList, 'g'), ChannelPayloadError);
  assert.throws(() => validateChannelPayload(IPC_CHANNELS.agentCreate, undefined), ChannelPayloadError);
  assert.throws(() => validateChannelPayload(IPC_CHANNELS.agentCreate, null), ChannelPayloadError);
  assert.throws(() => validateChannelPayload(IPC_CHANNELS.agentCreate, 'x'), ChannelPayloadError);
  assert.throws(() => validateChannelPayload(IPC_CHANNELS.agentCreate, []), ChannelPayloadError);
  assert.doesNotThrow(() => validateChannelPayload(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'p' }));
});

test('dispatch: a malformed payload envelope is refused before a handler can throw a TypeError', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    for (const payload of [null, undefined, 'text', 42, []]) {
      await assert.rejects(
        () => host.dispatch(IPC_CHANNELS.agentCreate, payload as never),
        (error: unknown) => error instanceof ChannelPayloadError
          && (error as { safeToDisplay?: boolean }).safeToDisplay === true,
      );
    }
    // A no-payload channel rejects an unexpected body, and still works without one.
    await assert.rejects(() => host.dispatch(IPC_CHANNELS.agentList, {} as never), ChannelPayloadError);
    assert.deepEqual(await host.dispatch(IPC_CHANNELS.agentList, undefined), []);
    // An optional-payload channel accepts no payload at all.
    assert.ok(Array.isArray(await host.dispatch(IPC_CHANNELS.taskList, undefined)));
    // An unknown channel still fails as unknown rather than as a payload error.
    await assert.rejects(
      () => host.dispatch('looma:not.a.channel' as never, null as never),
      /Unhandled channel/,
    );
  } finally {
    host.close();
  }
});

test('channels: the remote surface maps known channels only and keeps memory mutation local', () => {
  const known = new Set<string>(allChannels);
  for (const channel of Object.keys(CHANNEL_CAPABILITY)) {
    assert.ok(known.has(channel), `${channel} is a contract channel`);
  }
  // Persistent memory is local-only by design; a send grant must never rewrite it.
  for (const channel of [
    IPC_CHANNELS.memoryWrite,
    IPC_CHANNELS.memoryEdit,
    IPC_CHANNELS.memoryForget,
    IPC_CHANNELS.memoryClear,
    IPC_CHANNELS.memoryExport,
  ]) {
    assert.equal(CHANNEL_CAPABILITY[channel], undefined, `${channel} stays off the remote surface`);
  }
  // Changing a spending cap needs its own authority, not merely permission to talk.
  assert.equal(CHANNEL_CAPABILITY[IPC_CHANNELS.groupUpdateBudget], 'approval.resolve');
});

test('dispatch: payload validation runs on every surface because it lives in AppHost.handle', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    // handle() is the single choke point shared by local HTTP, remote gateway and
    // direct callers; validating in dispatch() alone would miss the other two.
    await assert.rejects(
      () => host.handle(IPC_CHANNELS.memoryWrite, 'not-an-object' as never),
      ChannelPayloadError,
    );
  } finally {
    host.close();
  }
});
