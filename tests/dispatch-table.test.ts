// Tests for the channel dispatch table.
//
// `AppHost.handle()` used to be one switch with 47 arms spread over ~370 lines. The
// arms now live in `src/host/handlers/`, grouped by domain. These tests defend the
// property the split could break: every channel in the contract still has exactly one
// handler, and an unknown channel still fails loudly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppHost } from '../src/host/app-host.ts';
import { channelHandlers } from '../src/host/handlers/index.ts';
import { mergeHandlers } from '../src/host/handlers/registry.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

test('dispatch: every channel in the contract has a handler', () => {
  const handlers = channelHandlers();
  const all = Object.values(IPC_CHANNELS);
  // A channel with no arm is a runtime "Unhandled channel"; this catches it at test
  // time instead, which matters because the split moved 47 arms across six files.
  const missing = all.filter((channel) => !handlers.has(channel));
  assert.deepEqual(missing, [], `channels with no handler: ${missing.join(', ')}`);
  assert.equal(handlers.size, all.length, 'no handler is registered for a channel outside the contract');
});

test('dispatch: merging refuses a duplicate so a copy-paste cannot shadow an arm', () => {
  const one = { 'looma:app.info': () => 1 };
  const two = { 'looma:app.info': () => 2 };
  assert.throws(() => mergeHandlers(one as never, two as never), /duplicate handler/);
});

test('dispatch: an unknown channel fails loudly rather than returning undefined', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    await assert.rejects(
      () => host.dispatch('looma:not.a.channel' as never, null as never),
      /Unhandled channel/,
    );
  } finally { host.close(); }
});

test('dispatch: a read-only channel does not trigger a save, a mutating one does', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    await host.dispatch(IPC_CHANNELS.agentList, null as never);
    assert.equal(host.saveStats().written, 0, 'a read must not write');

    await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'p' });
    assert.ok(host.saveStats().written > 0, 'a mutation must persist immediately');
  } finally { host.close(); }
});
