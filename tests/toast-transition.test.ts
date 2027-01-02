// toastTransition: notify once per occurrence, re-notify when a cleared error recurs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toastTransition } from '../src/renderer/view-model/toast-transition.ts';

test('toast transition: a new message notifies once', () => {
  const first = toastTransition(null, 'boom');
  assert.deepEqual(first, { previous: 'boom', notify: true });
  const again = toastTransition(first.previous, 'boom');
  assert.deepEqual(again, { previous: 'boom', notify: false }, 'same message across renders does not repeat');
});

test('toast transition: clearing to null resets so the same error notifies again', () => {
  const raised = toastTransition(null, 'disk full');
  assert.equal(raised.notify, true);
  const cleared = toastTransition(raised.previous, null);
  assert.deepEqual(cleared, { previous: null, notify: false });
  const recurred = toastTransition(cleared.previous, 'disk full');
  assert.equal(recurred.notify, true, 'the same error after a successful refresh is shown again');
});

test('toast transition: a different message replaces the marker and notifies', () => {
  const next = toastTransition('A failed', 'B failed');
  assert.deepEqual(next, { previous: 'B failed', notify: true });
});

test('toast transition: empty string is treated as cleared', () => {
  const cleared = toastTransition('A failed', '');
  assert.deepEqual(cleared, { previous: null, notify: false });
  assert.equal(toastTransition('', 'A failed').notify, true);
});
