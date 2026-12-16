import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  t, interpolate, allKeys, missingKeys, normalizeLocale, getLocale, setLocale,
  readStoredLocale, storeLocale, DEFAULT_LOCALE, LOCALE_STORAGE_KEY,
} from '../src/renderer/view-model/i18n.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER = join(HERE, '..', 'src', 'renderer');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.ts') || name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

// --- behaviour ---------------------------------------------------------------

test('i18n: the default locale is Chinese', () => {
  assert.equal(DEFAULT_LOCALE, 'zh');
  setLocale('zh');
  assert.equal(getLocale(), 'zh');
});

test('i18n: interpolation fills placeholders and leaves unknown ones alone', () => {
  assert.equal(interpolate('{a} of {b}', { a: 1, b: 2 }), '1 of 2');
  assert.equal(interpolate('{a} and {b}', { a: 'x' }), 'x and {b}');
  assert.equal(interpolate('no placeholders'), 'no placeholders');
  assert.equal(interpolate('{n}', { n: 0 }), '0', 'zero is rendered, not dropped');
});

test('i18n: a missing key falls back to the key itself, never to empty', () => {
  setLocale('zh');
  const value = t('this.key.does.not.exist');
  assert.equal(value, 'this.key.does.not.exist');
  assert.notEqual(value, '');
});

test('i18n: both locales define the same keys', () => {
  assert.deepEqual(missingKeys('zh'), []);
  assert.deepEqual(missingKeys('en'), [], 'English must not lag behind');
});

test('i18n: switching locale changes the rendered text', () => {
  setLocale('zh');
  const zh = t('app.pane.settings');
  setLocale('en');
  const en = t('app.pane.settings');
  assert.notEqual(zh, en);
  assert.equal(zh, '设置');
  assert.equal(en, 'Settings');
  setLocale('zh');
});

test('i18n: Chinese is actually Chinese, not a copy of English', () => {
  setLocale('zh');
  const sample = ['app.pane.agents', 'groups.title', 'memory.title', 'remote.title', 'usage.title'];
  for (const key of sample) {
    const value = t(key);
    assert.match(value, /[\u4e00-\u9fff]/, `${key} should contain Chinese characters, got ${value}`);
  }
});

test('i18n: locale normalisation rejects unknown values', () => {
  assert.equal(normalizeLocale('zh'), 'zh');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('fr'), 'zh');
  assert.equal(normalizeLocale(undefined), 'zh');
  assert.equal(normalizeLocale(null), 'zh');
});

test('i18n: storage failures never break startup', () => {
  const broken = { getItem: () => { throw new Error('blocked'); } };
  assert.equal(readStoredLocale(broken), 'zh');
  assert.doesNotThrow(() => storeLocale({ setItem: () => { throw new Error('blocked'); } }, 'en'));
  assert.doesNotThrow(() => storeLocale(null, 'en'));
  assert.equal(readStoredLocale(null), 'zh');
});

test('i18n: a stored locale round-trips', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  storeLocale(storage, 'en');
  assert.equal(store.get(LOCALE_STORAGE_KEY), 'en');
  assert.equal(readStoredLocale(storage), 'en');
});

// --- coverage ----------------------------------------------------------------

test('i18n: every key used in the interface exists in both dictionaries', () => {
  const known = new Set(allKeys());
  const missing: string[] = [];

  for (const file of walk(RENDERER)) {
    if (file.endsWith('i18n.ts')) continue;
    const source = readFileSync(file, 'utf8');
    // Static calls: t('some.key')
    for (const match of source.matchAll(/\bt\(\s*'([\w.]+)'/g)) {
      if (!known.has(match[1]!)) missing.push(`${file}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, [], `keys referenced but not defined:\n${missing.join('\n')}`);
});

test('i18n: dynamic key families are complete', () => {
  const known = new Set(allKeys());
  // These are built with a template literal, so a plain scan cannot see them.
  for (const pane of ['conversations', 'agents', 'tasks', 'store', 'models', 'skills', 'memory', 'mcp', 'remote', 'usage', 'settings']) {
    assert.ok(known.has(`app.pane.${pane}`), `app.pane.${pane}`);
  }
  for (const group of ['go', 'conversation', 'agent', 'model', 'remote', 'app']) {
    assert.ok(known.has(`palette.group.${group}`), `palette.group.${group}`);
  }
  for (const scope of ['session', 'long-term', 'persona', 'shared']) {
    assert.ok(known.has(`memory.scope.${scope}`), `memory.scope.${scope}`);
  }
  for (const state of ['idle', 'running', 'awaiting-input', 'blocked', 'paused', 'archived', 'unknown']) {
    assert.ok(known.has(`state.${state}`), `state.${state}`);
  }
  for (const state of ['idle', 'running', 'awaiting-input', 'blocked', 'paused', 'archived']) {
    assert.ok(known.has(`format.agentState.${state}`), `format.agentState.${state}`);
  }
  for (const reason of ['no-speaker', 'turn-limit', 'budget', 'timeout', 'cancelled', 'completed', 'adapter-blocked']) {
    assert.ok(known.has(`format.stop.${reason}`), `format.stop.${reason}`);
  }
  for (const action of ['installed', 'updated', 'removed']) {
    assert.ok(known.has(`store.notice.${action}`), `store.notice.${action}`);
  }
  for (const phase of ['pairing', 'handshake']) {
    assert.ok(known.has(`mobile.phase.${phase}`), `mobile.phase.${phase}`);
  }
  for (const code of [
    'identityRead', 'identityKey', 'identityMissing', 'identityFingerprint', 'identityChanged',
    'pairingRefused', 'handshakeRefused', 'identityChangedMid', 'identityProof', 'phoneRejected',
    'deviceMismatch', 'sessionLifetime',
  ]) {
    assert.ok(known.has(`mobile.error.${code}`), `mobile.error.${code}`);
  }
  for (const capability of [
    'roster.read', 'group.read', 'group.send', 'approval.resolve', 'artifact.read',
    'screen.view', 'input.control', 'device.pair', 'device.revoke', 'session.handshake',
  ]) {
    assert.ok(known.has(`remote.capability.${capability}`), `remote.capability.${capability}`);
  }
  for (const outcome of ['allowed', 'denied']) {
    assert.ok(known.has(`remote.outcome.${outcome}`), `remote.outcome.${outcome}`);
  }
  for (const status of ['pending', 'ready', 'dispatched', 'completed', 'failed', 'blocked']) {
    assert.ok(known.has(`tasks.status.${status}`), `tasks.status.${status}`);
  }
  for (const status of ['running', 'completed', 'failed', 'abandoned']) {
    assert.ok(known.has(`tasks.dispatchStatus.${status}`), `tasks.dispatchStatus.${status}`);
  }
  for (const state of ['active', 'expired']) {
    assert.ok(known.has(`memory.state.${state}`), `memory.state.${state}`);
  }
  for (const target of ['chat', 'group']) {
    assert.ok(known.has(`memory.injectionTarget.${target}`), `memory.injectionTarget.${target}`);
  }
});

test('i18n: no interface string is left in English on the Chinese path', () => {
  // A cheap guard against a forgotten literal: the panels should not contain bare
  // English sentences in JSX text nodes.
  const suspicious = /(?:title|hint|placeholder|label)="([A-Z][a-z]+ [a-z]+[^"]*)"/g;
  const found: string[] = [];
  for (const file of walk(RENDERER)) {
    if (file.endsWith('i18n.ts')) continue;
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(suspicious)) {
      found.push(`${file}: ${match[1]}`);
    }
  }
  assert.deepEqual(found, [], `untranslated literals:\n${found.join('\n')}`);
});
