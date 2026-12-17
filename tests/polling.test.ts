import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVITY_POLL_MS, STREAM_POLL_MS, Poller, ActivityPoller, StreamPoller,
  type PollScheduler,
} from '../src/renderer/state/polling.ts';

class FakeScheduler implements PollScheduler {
  callbacks = new Map<number, () => void>();
  intervals: number[] = [];
  cleared: number[] = [];
  private nextId = 1;

  setInterval(callback: () => void, ms: number): number {
    const id = this.nextId++;
    this.callbacks.set(id, callback);
    this.intervals.push(ms);
    return id;
  }

  clearInterval(handle: unknown): void {
    this.cleared.push(handle as number);
    this.callbacks.delete(handle as number);
  }

  tick(): void {
    for (const callback of [...this.callbacks.values()]) callback();
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

test('polling: activity polls immediately at 750 ms; stream waits for its first tick at 250 ms', async () => {
  const scheduler = new FakeScheduler();
  let activityCalls = 0;
  let streamCalls = 0;

  const activity = new ActivityPoller(() => { activityCalls += 1; }, { scheduler });
  const stream = new StreamPoller(() => { streamCalls += 1; }, { scheduler });
  activity.start();
  stream.start();

  assert.deepEqual(scheduler.intervals, [ACTIVITY_POLL_MS, STREAM_POLL_MS]);
  assert.equal(ACTIVITY_POLL_MS, 750);
  assert.equal(STREAM_POLL_MS, 250);
  assert.equal(activityCalls, 1, 'activity badge is read at round start');
  assert.equal(streamCalls, 0, 'stream text is read on the next interval');

  scheduler.tick();
  await flush();
  assert.equal(activityCalls, 2);
  assert.equal(streamCalls, 1);

  activity.stop();
  stream.stop();
  assert.equal(scheduler.callbacks.size, 0);
  assert.equal(scheduler.cleared.length, 2);
});

test('polling: a slow poll coalesces missed ticks into one trailing rerun', async () => {
  const scheduler = new FakeScheduler();
  const resolvers: (() => void)[] = [];
  let calls = 0;
  const poller = new Poller(() => {
    calls += 1;
    return new Promise<void>((resolve) => { resolvers.push(resolve); });
  }, { intervalMs: 100, scheduler });

  poller.start();
  scheduler.tick(); // starts the first in-flight poll
  scheduler.tick(); // queued
  scheduler.tick(); // still only one queued rerun
  await flush();
  assert.equal(calls, 1, 'ticks during an in-flight read do not start parallel polls');

  resolvers[0]?.();
  await flush();
  assert.equal(calls, 2, 'one trailing poll runs after the slow read settles');
  poller.stop();
});

test('polling: stop invalidates results and prevents queued or future ticks', async () => {
  const scheduler = new FakeScheduler();
  let resolve: (() => void) | null = null;
  let currentSeen = true;
  let calls = 0;
  const poller = new Poller(async (isCurrent) => {
    calls += 1;
    await new Promise<void>((r) => { resolve = r; });
    currentSeen = isCurrent();
  }, { intervalMs: 100, scheduler });

  poller.start();
  scheduler.tick();
  await flush();
  poller.stop();
  scheduler.tick();
  resolve!();
  await flush();

  assert.equal(calls, 1);
  assert.equal(currentSeen, false, 'an in-flight result is stale after stop');
  assert.equal(poller.active, false);
});

test('polling: errors are reported without stopping the loop; invalid intervals are refused', async () => {
  const scheduler = new FakeScheduler();
  assert.throws(() => new Poller(() => {}, { intervalMs: 0 }), RangeError);
  assert.throws(() => new Poller(() => {}, { intervalMs: Number.NaN }), RangeError);

  const errors: unknown[] = [];
  let calls = 0;
  const poller = new Poller(() => {
    calls += 1;
    throw new Error('loopback read failed');
  }, { intervalMs: 100, scheduler, onError: (error) => { errors.push(error); } });

  poller.start();
  scheduler.tick();
  await flush();
  scheduler.tick();
  await flush();

  assert.equal(calls, 2);
  assert.equal(errors.length, 2);
  assert.match(String(errors[0]), /loopback read failed/);
  poller.stop();
});

test('polling: a second start does not register a duplicate interval', () => {
  const scheduler = new FakeScheduler();
  const poller = new Poller(() => {}, { intervalMs: 50, scheduler });
  poller.start();
  poller.start();
  assert.equal(scheduler.intervals.length, 1);
  poller.stop();
  poller.stop();
  assert.equal(scheduler.cleared.length, 1);
});
