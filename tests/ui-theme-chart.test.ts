import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutChart, axisTicks, sparklinePath, formatShare,
} from '../src/renderer/view-model/chart.ts';
import {
  normalizePreference, resolveTheme, nextPreference, preferenceLabel,
  applyTheme, readStoredPreference, storePreference, THEME_STORAGE_KEY,
} from '../src/renderer/view-model/theme.ts';

// --- chart ------------------------------------------------------------------

test('chart: bars scale to the largest value and mark above-average spend', () => {
  const layout = layoutChart([
    { label: 'Cheap', value: 1 },
    { label: 'Pricey', value: 4 },
  ]);
  assert.equal(layout.max, 4);
  assert.equal(layout.total, 5);
  const pricey = layout.bars.find((b) => b.label === 'Pricey')!;
  const cheap = layout.bars.find((b) => b.label === 'Cheap')!;
  assert.equal(pricey.height, 1);
  assert.equal(cheap.height, 0.25);
  assert.equal(pricey.strong, true);
  assert.equal(cheap.strong, false);
});

test('chart: a tiny non-zero value still shows a visible sliver', () => {
  const layout = layoutChart([
    { label: 'Big', value: 1000 },
    { label: 'Tiny', value: 0.001 },
  ]);
  const tiny = layout.bars.find((b) => b.label === 'Tiny')!;
  assert.ok(tiny.height >= 0.04, `height was ${tiny.height}`);
});

test('chart: empty and all-zero inputs are handled without dividing by zero', () => {
  const none = layoutChart([]);
  assert.equal(none.empty, true);
  assert.deepEqual(none.bars, []);

  const zeros = layoutChart([{ label: 'a', value: 0 }, { label: 'b', value: 0 }]);
  assert.equal(zeros.empty, false);
  assert.equal(zeros.max, 0);
  assert.ok(zeros.bars.every((b) => b.height === 0));
});

test('chart: negative and non-finite values are treated as zero', () => {
  const layout = layoutChart([
    { label: 'bad', value: -5 },
    { label: 'nan', value: Number.NaN },
    { label: 'inf', value: Number.POSITIVE_INFINITY },
    { label: 'ok', value: 2 },
  ]);
  assert.equal(layout.total, 2);
  assert.equal(layout.max, 2);
  assert.equal(layout.bars.filter((b) => b.value === 0).length, 3);
});

test('chart: axis ticks span zero to max inclusive', () => {
  assert.deepEqual(axisTicks(9, 3), [0, 3, 6, 9]);
  assert.deepEqual(axisTicks(0), [0]);
  assert.deepEqual(axisTicks(-1), [0]);
});

test('chart: sparkline path handles 0, 1 and many points', () => {
  assert.equal(sparklinePath([], 100, 20), '');
  assert.match(sparklinePath([5], 100, 20), /^M0\.00 /);
  const many = sparklinePath([1, 2, 3], 100, 20);
  assert.match(many, /^M0\.00 /);
  assert.match(many, /L100\.00 /);
  assert.equal((many.match(/L/g) ?? []).length, 2);
  // A flat series must not divide by zero.
  assert.doesNotThrow(() => sparklinePath([2, 2, 2], 100, 20));
});

test('chart: share formatting is readable at both scales', () => {
  assert.equal(formatShare(0, 0), '0%');
  assert.equal(formatShare(1, 4), '25%');
  assert.equal(formatShare(1, 1000), '0.1%');
  assert.equal(formatShare(0, 10), '0%');
});

// --- theme ------------------------------------------------------------------

test('theme: unknown stored values fall back to system', () => {
  assert.equal(normalizePreference('dark'), 'dark');
  assert.equal(normalizePreference('light'), 'light');
  assert.equal(normalizePreference('system'), 'system');
  assert.equal(normalizePreference('purple'), 'system');
  assert.equal(normalizePreference(undefined), 'system');
  assert.equal(normalizePreference(null), 'system');
});

test('theme: resolution defers to the OS only on system', () => {
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('dark', false), 'dark', 'explicit wins over the OS');
  assert.equal(resolveTheme('light', true), 'light');
});

test('theme: the toggle cycles system → dark → light → system', () => {
  assert.equal(nextPreference('system'), 'dark');
  assert.equal(nextPreference('dark'), 'light');
  assert.equal(nextPreference('light'), 'system');
  assert.equal(preferenceLabel('system'), 'Auto');
});

test('theme: applying sets the attribute, and system clears it', () => {
  // A real DOMStringMap stringifies `undefined` into "undefined", which is why
  // the system branch must remove the attribute instead of assigning to it.
  const attrs = new Map<string, string>();
  const doc = {
    documentElement: {
      dataset: new Proxy({} as Record<string, string | undefined>, {
        get: (_target, key: string) => attrs.get(key),
        set: (_target, key: string, value: string | undefined) => { attrs.set(key, String(value)); return true; },
        deleteProperty: (_target, key: string) => { attrs.delete(key); return true; },
      }),
      removeAttribute(name: string) { attrs.delete(name.replace(/^data-/, '')); },
    },
  };
  assert.equal(applyTheme(doc, 'dark', false), 'dark');
  assert.equal(doc.documentElement.dataset['theme'], 'dark');

  assert.equal(applyTheme(doc, 'system', true), 'dark');
  assert.equal(doc.documentElement.dataset['theme'], undefined, 'system removes the attribute');
  assert.equal(attrs.has('theme'), false, 'nothing is left for a real DOM to stringify');

  // A plain object without removeAttribute still clears the key.
  const plain = { documentElement: { dataset: { theme: 'dark' } as Record<string, string | undefined> } };
  assert.equal(applyTheme(plain, 'system', false), 'light');
  assert.equal(plain.documentElement.dataset['theme'], undefined);
});

test('theme: storage failures never break startup', () => {
  const broken = { getItem: () => { throw new Error('blocked'); } };
  assert.equal(readStoredPreference(broken), 'system');

  const throwing = { setItem: () => { throw new Error('blocked'); } };
  assert.doesNotThrow(() => storePreference(throwing, 'dark'));
  assert.doesNotThrow(() => storePreference(null, 'dark'));
  assert.equal(readStoredPreference(null), 'system');
});

test('theme: a stored preference round-trips', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  storePreference(storage, 'dark');
  assert.equal(store.get(THEME_STORAGE_KEY), 'dark');
  assert.equal(readStoredPreference(storage), 'dark');
});
