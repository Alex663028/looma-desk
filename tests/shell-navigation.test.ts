import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedExternalUrl, isLocalAppUrl, safeNavigationDetail,
} from '../src/shell/navigation.ts';

test('navigation: only the exact local origin and its child paths are internal', () => {
  const app = 'http://127.0.0.1:4311';
  assert.equal(isLocalAppUrl(app, app), true);
  assert.equal(isLocalAppUrl(`${app}/#looma-token=secret`, app), true);
  assert.equal(isLocalAppUrl(`${app}/assets/app.js`, app), true);
  assert.equal(isLocalAppUrl('http://127.0.0.1:4311@evil.example/', app), false);
  assert.equal(isLocalAppUrl('http://127.0.0.1:43110/', app), false);
  assert.equal(isLocalAppUrl('https://127.0.0.1:4311/', app), false);
  assert.equal(isLocalAppUrl('file:///C:/Windows/system32/calc.exe', app), false);
  assert.equal(isLocalAppUrl('not a URL', app), false);
});

test('navigation: a mounted UI path has a segment boundary, not a string prefix', () => {
  const app = 'http://127.0.0.1:4311/ui';
  assert.equal(isLocalAppUrl(`${app}/groups`, app), true);
  assert.equal(isLocalAppUrl(`${app}/`, app), true);
  assert.equal(isLocalAppUrl('http://127.0.0.1:4311/ui-evil', app), false);
  assert.equal(isLocalAppUrl('http://127.0.0.1:4311/other', app), false);
});

test('navigation: external schemes are limited to web and mail links', () => {
  for (const url of ['https://example.test/a', 'http://example.test/a', 'mailto:help@example.test']) {
    assert.equal(isAllowedExternalUrl(url), true, url);
  }
  for (const url of [
    'file:///C:/Windows/system32/calc.exe',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ms-msdt:id',
    'not a URL',
  ]) {
    assert.equal(isAllowedExternalUrl(url), false, url);
  }
});

test('navigation: diagnostics retain the destination without credentials or query values', () => {
  const detail = safeNavigationDetail('https://user:pass@example.test/path?secret=value#looma-token=local-secret');
  assert.doesNotMatch(detail, /user|pass|secret|value|local-secret/i);
  assert.match(detail, /example\.test\/path/);
  assert.match(safeNavigationDetail('not a URL'), /invalid URL/);
});
