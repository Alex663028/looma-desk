// Core/host message localization.
//
// Chinese is the default; the renderer's language travels as Accept-Language and
// selects English messages on the next request. The zh output must stay identical
// to the original hard-coded text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCoreLocale, parseCoreLocale, setCoreLocale, t } from '../src/core/i18n.ts';
import { CATALOG, packageWarning, validateEntry } from '../src/core/agents/catalog.ts';
import { describeRuntime } from '../src/core/agents/runtime.ts';
import { preflight, summarize } from '../src/core/agents/preflight.ts';
import { WebServer } from '../src/host/web-server.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { TOKEN_HEADER } from '../src/host/local-auth.ts';

test('core i18n: defaults to Chinese and switches on recognized locale tags', () => {
  setCoreLocale('zh');
  assert.equal(getCoreLocale(), 'zh');
  assert.equal(parseCoreLocale('en-US,en;q=0.9'), 'en');
  assert.equal(parseCoreLocale('zh-CN'), 'zh');
  assert.equal(parseCoreLocale('fr-FR'), null);
  setCoreLocale('en');
  assert.equal(getCoreLocale(), 'en');
  // Unknown values keep the current locale instead of resetting it.
  setCoreLocale('fr');
  assert.equal(getCoreLocale(), 'en');
  setCoreLocale('zh');
});

test('core i18n: Chinese output is byte-identical to the original messages', () => {
  setCoreLocale('zh');
  assert.equal(t('catalog.err.missingId'), '缺少 id');
  assert.equal(t('catalog.err.badId', { id: 'X' }), 'id「X」只能用小写字母、数字和连字符');
  assert.equal(describeRuntime({ kind: 'system', version: '24.1.0', path: null, detail: '' }), '使用系统 Node.js 24.1.0');
  assert.equal(describeRuntime({ kind: 'downloaded', version: null, path: null, detail: '' }), '已下载运行时');
  assert.equal(packageWarning(CATALOG[0]!), null);
  assert.match(packageWarning({ ...CATALOG[0]!, verified: false, notes: null }) ?? '', /未经验证/);
});

test('core i18n: English covers catalog, runtime and preflight messages', () => {
  setCoreLocale('en');
  try {
    assert.equal(describeRuntime({ kind: 'system', version: '24.1.0', path: null, detail: '' }), 'Using system Node.js 24.1.0');
    assert.equal(packageWarning({ ...CATALOG[0]!, verified: false, notes: null }), t('catalog.warn.unverified'));
    assert.match(t('catalog.warn.unverified'), /unverified/i);
    const invalid = validateEntry({ id: 'Bad Id' });
    assert.equal(invalid.entry, null);
    assert.match(invalid.error ?? '', /lowercase letters/);
    const checks = preflight({
      node: { found: false, version: null, output: '' },
      npm: { found: false, version: null, output: '' },
      platform: 'linux',
    });
    assert.equal(checks[0]!.title, 'Node.js not found');
    assert.equal(summarize(checks), 'Node.js not found; npm not found');
    // Built-in catalog getters resolve in the active locale on every read.
    assert.equal(CATALOG[0]!.description, "Anthropic's terminal coding agent.");
    setCoreLocale('zh');
    assert.equal(CATALOG[0]!.description, 'Anthropic 的终端编码智能体。');
  } finally {
    setCoreLocale('zh');
  }
});

test('core i18n: HTTP requests select the host locale through Accept-Language', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-i18n-'));
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>shell</body></html>');
  const host = new AppHost({ dbPath: ':memory:' });
  const token = 'I18N-TEST-TOKEN';
  const server = new WebServer(host, { staticDir, port: 0, localToken: token });
  const addr = await server.start();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (locale: string): Promise<string> => {
    const res = await fetch(`${base}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token, 'accept-language': locale },
      body: JSON.stringify({
        channel: IPC_CHANNELS.agentCatalogInstall,
        payload: { id: 'grok', confirm: true },
      }),
    });
    const body = await res.json() as { result: { detail: string } };
    return body.result.detail;
  };
  try {
    // `grok` is a manual entry, so install refuses immediately with a localized
    // message and no toolchain probe or network call.
    assert.equal(
      await call('en-US,en;q=0.9'),
      '"Grok CLI" has no automatic installation method; install it manually following the official documentation.',
    );
    assert.equal(
      await call('zh-CN'),
      '「Grok CLI」没有自动安装方式，请按官方文档手动安装。',
    );
  } finally {
    setCoreLocale('zh');
    await server.stop();
    host.close();
  }
});
