import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_RAIL_COUNT,
  EXPECTED_TITLE,
  evaluateObservation,
  parseArgs,
  pickPageTarget,
  type CdpObservation,
} from '../scripts/verify-renderer-cdp.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts', 'verify-renderer-cdp.mjs');

function goodObservation(): CdpObservation {
  return {
    url: 'http://127.0.0.1:4311/',
    title: EXPECTED_TITLE,
    readyState: 'complete',
    hasApp: true,
    hasMainBody: true,
    railCount: EXPECTED_RAIL_COUNT,
    railLabels: [
      'Conversations', 'Agents', 'Tasks', 'Store', 'Models', 'Skills', 'Memory',
      'MCP tools', 'Remote', 'Usage', 'Settings',
    ],
    loading: false,
    initialTitle: 'Conversations',
    initialActiveIndex: 0,
    clicked: true,
    clickedLabel: 'Settings',
    clickedActive: true,
    clickedTitle: 'Settings',
    activeIndex: EXPECTED_RAIL_COUNT - 1,
    health: { ok: true, status: 200 },
    api: { ok: true, status: 200, hasToken: true, version: '0.5.0', error: null },
    errors: [],
    errorCount: 0,
  };
}

test('renderer cdp: page target selection ignores devtools and foreign pages', () => {
  const targets = [
    { type: 'background_page', url: 'chrome-extension://abc/background.js', webSocketDebuggerUrl: 'ws://127.0.0.1:1/a' },
    { type: 'page', url: 'devtools://devtools/bundled/devtools_app.html', webSocketDebuggerUrl: 'ws://127.0.0.1:1/b' },
    { type: 'page', url: 'https://example.com/', title: 'Looma Desk', webSocketDebuggerUrl: 'ws://127.0.0.1:1/x' },
    { type: 'page', url: 'http://127.0.0.1:5555/', webSocketDebuggerUrl: 'ws://127.0.0.1:1/c' },
    { type: 'page', url: 'http://127.0.0.1:56791/#looma-token=secret', title: 'Looma Desk', webSocketDebuggerUrl: 'ws://127.0.0.1:1/d' },
  ];
  // The page is served on the host's random port, unrelated to the DevTools port.
  const chosen = pickPageTarget(targets);
  assert.equal(chosen?.webSocketDebuggerUrl, 'ws://127.0.0.1:1/d');
  assert.equal(pickPageTarget('not a list'), null);
  assert.equal(pickPageTarget([{ type: 'page', url: 'http://127.0.0.1:4311/', webSocketDebuggerUrl: '' }]), null);
  const untitled = pickPageTarget(targets.filter((entry) => entry.title !== 'Looma Desk' && entry.type === 'page' && entry.url.startsWith('http')));
  assert.equal(untitled?.url, 'http://127.0.0.1:5555/');
});

test('renderer cdp: observation judge accepts a clean renderer', () => {
  const verdict = evaluateObservation(goodObservation());
  assert.equal(verdict.ok, true, verdict.failures.join('; '));
  assert.deepEqual(verdict.failures, []);
});

test('renderer cdp: observation judge reports every broken expectation', () => {
  const broken = { ...goodObservation(), title: 'Other', readyState: 'loading', hasApp: false, hasMainBody: false };
  let verdict = evaluateObservation(broken);
  assert.equal(verdict.ok, false);
  for (const needle of [/title/, /readyState/, /app shell/, /main body/]) {
    assert.ok(verdict.failures.some((line) => needle.test(line)), String(needle));
  }
  verdict = evaluateObservation(null);
  assert.equal(verdict.ok, false);

  verdict = evaluateObservation({ ...goodObservation(), railCount: 3, loading: true });
  assert.ok(verdict.failures.some((line) => /navigation has 3 items/.test(line)));
  assert.ok(verdict.failures.some((line) => /loading hint/.test(line)));

  verdict = evaluateObservation({
    ...goodObservation(),
    clicked: false,
    clickedActive: false,
    clickedTitle: 'Conversations',
    activeIndex: 0,
  });
  assert.ok(verdict.failures.some((line) => /could not click/.test(line)));

  verdict = evaluateObservation({
    ...goodObservation(),
    clickedActive: false,
    clickedTitle: 'Conversations',
    activeIndex: 0,
  });
  assert.ok(verdict.failures.some((line) => /not marked as the active page/.test(line)));
  assert.ok(verdict.failures.some((line) => /did not change/.test(line)));

  verdict = evaluateObservation({
    ...goodObservation(),
    health: { ok: false, status: 403 },
    api: { ok: false, status: 401, error: 'missing or invalid local token' },
    errors: ['console.error: boom'],
    errorCount: 1,
  });
  assert.ok(verdict.failures.some((line) => /\/api\/health/.test(line)));
  assert.ok(verdict.failures.some((line) => /\/api\/invoke/.test(line)));
  assert.ok(verdict.failures.some((line) => /reported 1 error/.test(line)));
});

test('renderer cdp: argument parser validates values', () => {
  const parsed = parseArgs(['--exe', 'C:/Apps/Looma Desk.exe', '--port', '9222', '--timeout', '5000', '--report', 'out.json', '--keep']);
  assert.equal(parsed.exe, 'C:/Apps/Looma Desk.exe');
  assert.equal(parsed.port, 9222);
  assert.equal(parsed.timeoutMs, 5000);
  assert.equal(parsed.report, 'out.json');
  assert.equal(parsed.keep, true);
  assert.equal(parsed.help, false);
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--port', '0']), /--port/);
  assert.throws(() => parseArgs(['--timeout', '10']), /--timeout/);
  assert.throws(() => parseArgs(['--exe']), /--exe/);
  assert.throws(() => parseArgs(['--unknown']), /unknown argument/);
});

test('renderer cdp: CLI fails fast when the packaged executable is missing', () => {
  const missing = join(tmpdir(), `looma-cdp-missing-${process.pid}`, 'Looma Desk.exe');
  const result = spawnSync(process.execPath, [script, '--exe', missing, '--timeout', '5000'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /FAIL\s+packaged executable not found/);
  assert.match(result.stdout, /CDP FAIL/);
  assert.doesNotMatch(result.stdout, /CDP PASS/);
});

test('renderer cdp: main process exposes the hidden CDP switches on loopback only', () => {
  const source = readFileSync(join(root, 'src', 'shell', 'main.ts'), 'utf8');
  assert.match(source, /app\.commandLine\.appendSwitch\('remote-debugging-port', String\(cdpPort\)\)/);
  assert.match(source, /app\.commandLine\.appendSwitch\('remote-debugging-address', '127\.0\.0\.1'\)/);
  assert.match(source, /LOOMA_CDP_PORT/);
  assert.match(source, /LOOMA_HIDDEN_WINDOW/);
  assert.match(source, /!hiddenWindow/);
  assert.match(source, /\(hidden window mode\)/);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['verify:cdp'], 'node scripts/verify-renderer-cdp.mjs');
  // The Orca-style shell replaced .main__title with editor tabs; the probe must
  // read the active tab label or CI fails on an empty main title.
  const probe = readFileSync(script, 'utf8');
  assert.match(probe, /\.tab--on \.tab__label/);
  const workflow = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /Hidden-renderer CDP check[\s\S]*?pnpm run verify:cdp/);
});
