// Built-in agent tools: on by default so a bound agent can search, fetch, and
// work files without MCP setup; mutating tools wait for approval; paths and
// URLs are confined (workspace escape, symlink escape, SSRF to private hosts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  builtinToolsForAgent, callBuiltinTool, isPrivateHost, parseBaiduResults,
  parseBingResults, parseDdgLiteResults, parseSearchResults,
  type BuiltinToolContext,
} from '../src/host/builtin-tools.ts';

async function ctx(overrides: Partial<BuiltinToolContext> = {}): Promise<BuiltinToolContext & { root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'looma-builtin-'));
  return {
    root,
    fetchImpl: (async () => new Response('<html><body>hello</body></html>', {
      headers: { 'content-type': 'text/html' },
    })) as typeof fetch,
    workspaceFor: () => root,
    denied: [],
    approveToolCall: async () => true,
    ...overrides,
  };
}

const call = (name: string, args: Record<string, unknown>) => ({ id: 't1', name, arguments: JSON.stringify(args) });

test('builtin: all six tools advertised by default, denied selectors remove them', () => {
  assert.deepEqual(
    builtinToolsForAgent([]).map((t) => t.name),
    ['web_search', 'web_fetch', 'file_list', 'file_read', 'file_write', 'shell_exec'],
  );
  assert.equal(builtinToolsForAgent(['builtin/*']).length, 0);
  assert.equal(builtinToolsForAgent(['shell_exec']).some((t) => t.name === 'shell_exec'), false);
});

test('builtin: file write/read/list round-trip inside workspace', async () => {
  const c = await ctx();
  const w = await callBuiltinTool(c, 'a1', call('file_write', { path: 'notes/a.txt', content: 'hi' }));
  assert.match(w.text, /Wrote 2 bytes/);
  assert.equal((await callBuiltinTool(c, 'a1', call('file_read', { path: 'notes/a.txt' }))).text, 'hi');
  assert.match((await callBuiltinTool(c, 'a1', call('file_list', { path: 'notes' }))).text, /a\.txt/);
});

test('builtin: mutating tools refuse without approval', async () => {
  const c = await ctx({ approveToolCall: async () => false });
  await assert.rejects(callBuiltinTool(c, 'a1', call('file_write', { path: 'x', content: 'y' })), /did not approve/);
  await assert.rejects(callBuiltinTool(c, 'a1', call('shell_exec', { command: 'echo hi' })), /did not approve/);
  const noChannel = await ctx({ approveToolCall: undefined });
  await assert.rejects(callBuiltinTool(noChannel, 'a1', call('shell_exec', { command: 'echo hi' })), /did not approve/);
});

test('builtin: shell runs in workspace after approval', async () => {
  const c = await ctx();
  const r = await callBuiltinTool(c, 'a1', call('shell_exec', { command: 'echo looma-ok' }));
  assert.match(r.text, /exit 0/);
  assert.match(r.text, /looma-ok/);
});

test('builtin: path escape and symlink escape refused', async () => {
  const c = await ctx();
  await assert.rejects(callBuiltinTool(c, 'a1', call('file_read', { path: '../secret' })), /escapes/);
  await assert.rejects(callBuiltinTool(c, 'a1', call('file_read', { path: '/etc/passwd' })), /relative/);
  const outside = await mkdtemp(join(tmpdir(), 'looma-outside-'));
  await writeFile(join(outside, 's.txt'), 'secret');
  await symlink(outside, join(c.root, 'link'));
  await assert.rejects(callBuiltinTool(c, 'a1', call('file_read', { path: 'link/s.txt' })), /symlink|escapes/);
});

test('builtin: web_fetch strips html and refuses private hosts', async () => {
  const c = await ctx();
  const r = await callBuiltinTool(c, 'a1', call('web_fetch', { url: 'https://example.com/' }));
  assert.match(r.text, /hello/);
  for (const url of ['http://127.0.0.1:8765/', 'http://192.168.1.1/', 'http://localhost/', 'file:///etc/passwd']) {
    await assert.rejects(callBuiltinTool(c, 'a1', call('web_fetch', { url })), /refused|Only http/);
  }
  assert.equal(isPrivateHost('10.0.0.5'), true);
  assert.equal(isPrivateHost('example.com'), false);
});

test('builtin: web_search parses results', async () => {
  const html = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F">Example</a>'
    + '<a class="result__snippet">A snippet</a>';
  const c = await ctx({
    fetchImpl: (async () => new Response(html, { headers: { 'content-type': 'text/html' } })) as typeof fetch,
  });
  const r = await callBuiltinTool(c, 'a1', call('web_search', { query: 'example' }));
  assert.match(r.text, /Example/);
  assert.match(r.text, /https:\/\/example\.com\//);
  assert.equal(parseSearchResults(html)[0].snippet, 'A snippet');
});

test('builtin: web_search falls back across engines, Bing first', async () => {
  const target = Buffer.from('https://muse.ai/').toString('base64url');
  const bing = `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;u=a1${target}&amp;ntb=1">Meta <strong>Muse</strong></a></h2>`
    + '<div class="b_caption"><p class="b_lineclamp2">Personal AI agent</p></div></li>';
  assert.deepEqual(parseBingResults(bing), [
    { title: 'Meta Muse', url: 'https://muse.ai/', snippet: 'Personal AI agent' },
  ]);
  const seen: string[] = [];
  const c = await ctx({
    fetchImpl: (async (url: URL) => {
      seen.push(url.hostname);
      return new Response(bing, { headers: { 'content-type': 'text/html' } });
    }) as typeof fetch,
  });
  const r = await callBuiltinTool(c, 'a1', call('web_search', { query: 'Meta Muse' }));
  assert.deepEqual(seen, ['www.bing.com']);
  assert.match(r.text, /Results via Bing/);
  assert.match(r.text, /https:\/\/muse\.ai\//);
});

test('builtin: web_search uses Baidu when Bing is blocked, DDG lite parses too', async () => {
  const baidu = '<h3 class="c-title t"><a href="http://www.baidu.com/link?url=abc" target="_blank"><em>Muse</em> - 百度百科</a></h3>';
  assert.equal(parseBaiduResults(baidu)[0].title, 'Muse - 百度百科');
  const lite = '<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmuse.ai%2F" class="result-link">Muse</a>'
    + '<td class="result-snippet">Agent</td>';
  assert.deepEqual(parseDdgLiteResults(lite), [{ title: 'Muse', url: 'https://muse.ai/', snippet: 'Agent' }]);
  const c = await ctx({
    fetchImpl: (async (url: URL) => new Response(
      url.hostname.includes('baidu') ? baidu : '<html>challenge</html>',
      { status: url.hostname.includes('duckduckgo') ? 202 : 200, headers: { 'content-type': 'text/html' } },
    )) as typeof fetch,
  });
  const r = await callBuiltinTool(c, 'a1', call('web_search', { query: 'Meta Muse' }));
  assert.match(r.text, /Results via Baidu/);
  assert.match(r.text, /百度百科/);
});

test('builtin: web_search all engines failing is an explicit error, never empty', async () => {
  const c = await ctx({
    fetchImpl: (async () => new Response('<html>bot check</html>', {
      status: 202, headers: { 'content-type': 'text/html' },
    })) as typeof fetch,
  });
  await assert.rejects(
    callBuiltinTool(c, 'a1', call('web_search', { query: 'Meta Muse' })),
    /Web search failed.*Bing:.*Baidu:.*DuckDuckGo/s,
  );
  const offline = await ctx({
    fetchImpl: (async () => { throw new Error('fetch failed'); }) as typeof fetch,
  });
  await assert.rejects(
    callBuiltinTool(offline, 'a1', call('web_search', { query: 'x' })),
    /every engine failed.*fetch failed/s,
  );
});

test('builtin: denied tool cannot be called even when named directly', async () => {
  const c = await ctx({ denied: ['builtin/web_fetch'] });
  await assert.rejects(
    callBuiltinTool(c, 'a1', call('web_fetch', { url: 'https://example.com/' })),
    /not allowed/,
  );
});
