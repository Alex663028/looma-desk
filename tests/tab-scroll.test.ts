import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tabBarScrollLeft } from '../src/renderer/view-model/tab-scroll.ts';

// Regression (0.8.2): the active tab's inline ref called scrollIntoView on
// every render, which scrolls every scrollable ancestor — clicking a button
// in Settings jumped the page body to the top. The replacement moves only
// the tab bar, only sideways, and only when the tab is actually cut off.

test('tab bar: a fully visible active tab does not move the bar', () => {
  assert.equal(
    tabBarScrollLeft({ scrollLeft: 40, clientWidth: 300, tabLeft: 100, tabWidth: 80 }),
    40,
  );
});

test('tab bar: a tab cut off on the right scrolls just enough to reveal it', () => {
  assert.equal(
    tabBarScrollLeft({ scrollLeft: 0, clientWidth: 300, tabLeft: 280, tabWidth: 80 }),
    60,
  );
});

test('tab bar: a tab cut off on the left aligns to its left edge', () => {
  assert.equal(
    tabBarScrollLeft({ scrollLeft: 200, clientWidth: 300, tabLeft: 120, tabWidth: 80 }),
    120,
  );
});

test('tab bar: a tab wider than the bar aligns to its left edge', () => {
  assert.equal(
    tabBarScrollLeft({ scrollLeft: 0, clientWidth: 100, tabLeft: 50, tabWidth: 160 }),
    50,
  );
});
