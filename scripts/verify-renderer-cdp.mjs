#!/usr/bin/env node
// Hidden-renderer CDP check.
//
// Launches the real desktop shell with the window kept hidden and the Chromium
// DevTools protocol bound to loopback, then drives the renderer through CDP: the
// app shell must mount, all rail entries must exist, navigation must move the
// active page and the main title, the open health endpoint must answer and an
// authenticated invoke must round-trip. Console errors and uncaught exceptions
// fail the check. This is the unattended counterpart to the manual renderer probe
// and runs on a runner without an interactive desktop.
//
// Usage:
//   node scripts/verify-renderer-cdp.mjs [--exe <packaged exe>] [--port <n>]
//     [--timeout <ms>] [--report <file>] [--keep]
//
// Exit code 0 prints "CDP PASS"; any other outcome prints "CDP FAIL".

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromHere = createRequire(import.meta.url);

// Conversations, Agents, Tasks, Store, Models, Skills, Memory, MCP, Remote, Usage, Settings.
export const EXPECTED_RAIL_COUNT = 11;
export const EXPECTED_TITLE = 'Looma Desk';

const TARGET_PREFIX_RE = /^http:\/\/127\.0\.0\.1(?::\d+)?\//;
const MAX_TAIL = 6000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Picks the local app page from a DevTools `/json/list` response.
 *
 * The UI is served on the host's own random loopback port (`port: 0` in the main
 * process), so the page URL's port is unrelated to the DevTools port. Match any
 * loopback HTTP page and prefer the one carrying the app title.
 */
export function pickPageTarget(targets) {
  if (!Array.isArray(targets)) return null;
  let fallback = null;
  for (const entry of targets) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type !== 'page') continue;
    if (typeof entry.url !== 'string' || typeof entry.webSocketDebuggerUrl !== 'string') continue;
    if (entry.webSocketDebuggerUrl.length === 0) continue;
    if (!TARGET_PREFIX_RE.test(entry.url)) continue;
    if (entry.title === EXPECTED_TITLE) return entry;
    if (!fallback) fallback = entry;
  }
  return fallback;
}

/** Judges a renderer observation; returns every failed expectation. */
export function evaluateObservation(obs) {
  const failures = [];
  if (!obs || typeof obs !== 'object') return { ok: false, failures: ['observation missing'] };
  if (obs.title !== EXPECTED_TITLE) {
    failures.push(`document title is ${JSON.stringify(obs.title)}, expected ${JSON.stringify(EXPECTED_TITLE)}`);
  }
  if (obs.readyState !== 'complete') failures.push(`document readyState is ${JSON.stringify(obs.readyState)}`);
  if (!obs.hasApp) failures.push('app shell (.app) is missing');
  if (!obs.hasMainBody) failures.push('main body is missing');
  if (obs.railCount !== EXPECTED_RAIL_COUNT) {
    failures.push(`navigation has ${JSON.stringify(obs.railCount)} items, expected ${EXPECTED_RAIL_COUNT}`);
  }
  if (obs.loading) failures.push('renderer is still showing the loading hint');
  const initialTitle = typeof obs.initialTitle === 'string' ? obs.initialTitle.trim() : '';
  const clickedTitle = typeof obs.clickedTitle === 'string' ? obs.clickedTitle.trim() : '';
  if (initialTitle.length === 0) failures.push('main title is empty before navigation');
  if (!obs.clicked) {
    failures.push('could not click the last navigation item');
  } else {
    if (!obs.clickedActive) failures.push('clicked navigation item is not marked as the active page');
    if (obs.activeIndex !== EXPECTED_RAIL_COUNT - 1) {
      failures.push(`active navigation index is ${JSON.stringify(obs.activeIndex)}, expected ${EXPECTED_RAIL_COUNT - 1}`);
    }
    if (clickedTitle.length === 0) failures.push('main title is empty after navigation');
    else if (clickedTitle === initialTitle) failures.push(`main title did not change after navigation (${initialTitle})`);
  }
  const health = obs.health && typeof obs.health === 'object' ? obs.health : null;
  if (!health || health.ok !== true) {
    failures.push(`GET /api/health did not return ok${health && health.error ? `: ${health.error}` : ''}`);
  }
  const api = obs.api && typeof obs.api === 'object' ? obs.api : null;
  if (!api || api.ok !== true) {
    const detail = api ? [api.status, api.error].filter((v) => v !== undefined && v !== null).join(' ') : 'no result';
    failures.push(`authenticated /api/invoke failed${detail ? `: ${detail}` : ''}`);
  }
  const errors = Array.isArray(obs.errors) ? obs.errors : [];
  if (errors.length > 0) {
    failures.push(`renderer reported ${errors.length} error(s): ${String(errors[0]).slice(0, 200)}`);
  }
  return { ok: failures.length === 0, failures };
}

/** Parses command-line arguments for the check. */
export function parseArgs(argv = []) {
  const options = { exe: undefined, port: undefined, timeoutMs: undefined, report: undefined, keep: false, help: false };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--keep') { options.keep = true; continue; }
    const next = i + 1 < list.length ? String(list[i + 1]) : undefined;
    if (arg === '--exe') { if (next === undefined) throw new Error('--exe needs a path'); options.exe = next; i += 1; continue; }
    if (arg === '--port') {
      const value = Number(next);
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('--port needs an integer between 1 and 65535');
      options.port = value; i += 1; continue;
    }
    if (arg === '--timeout') {
      const value = Number(next);
      if (!Number.isFinite(value) || value < 1000) throw new Error('--timeout needs milliseconds (at least 1000)');
      options.timeoutMs = Math.floor(value); i += 1; continue;
    }
    if (arg === '--report') { if (next === undefined) throw new Error('--report needs a path'); options.report = next; i += 1; continue; }
    throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log([
    'Usage: node scripts/verify-renderer-cdp.mjs [options]',
    '  --exe <path>      packaged executable to launch (default: repository dev build)',
    '  --port <n>        loopback DevTools port (default: an unused port)',
    '  --timeout <ms>    overall timeout (default: 45000 or LOOMA_CDP_TIMEOUT_MS)',
    '  --report <path>   write a JSON report',
    '  --keep            keep the temporary data directory',
    '  --help            show this message',
  ].join('\n'));
}

function resolveLaunch(options, root) {
  if (options.exe) {
    const exe = resolve(options.exe);
    if (!existsSync(exe)) throw new Error(`packaged executable not found: ${exe}`);
    return { exe, args: [], root, packaged: true };
  }
  let electronPath = '';
  try {
    const loaded = requireFromHere('electron');
    electronPath = typeof loaded === 'string' ? loaded : '';
  } catch {
    electronPath = '';
  }
  if (!electronPath) {
    const fallback = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    if (existsSync(fallback)) electronPath = fallback;
  }
  if (!electronPath || !existsSync(electronPath)) throw new Error('electron binary not found; run pnpm install first');
  const mainBundle = join(root, 'dist', 'electron', 'main.cjs');
  const rendererIndex = join(root, 'dist', 'renderer', 'index.html');
  if (!existsSync(mainBundle) || !existsSync(rendererIndex)) {
    throw new Error('desktop build is missing; run pnpm run build:ui && pnpm run build:main first');
  }
  return { exe: electronPath, args: [root], root, packaged: false };
}

async function findFreePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.unref();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function connectCdp(wsUrl, timeoutMs) {
  return new Promise((resolveConn, rejectConn) => {
    if (typeof WebSocket !== 'function') {
      rejectConn(new Error('this Node version has no built-in WebSocket; use Node 24 or newer'));
      return;
    }
    const ws = new WebSocket(wsUrl);
    let opened = false;
    let nextId = 1;
    const pending = new Map();
    const listeners = new Set();
    const failPending = (err) => {
      for (const slot of pending.values()) slot.reject(err);
      pending.clear();
    };
    const timer = setTimeout(() => {
      if (opened) return;
      try { ws.close(); } catch { /* already closed */ }
      rejectConn(new Error('timed out opening the DevTools websocket'));
    }, timeoutMs);
    timer.unref?.();
    ws.addEventListener('open', () => {
      opened = true;
      clearTimeout(timer);
      resolveConn({
        send(method, params) {
          return new Promise((res, rej) => {
            const id = nextId;
            nextId += 1;
            pending.set(id, { resolve: res, reject: rej });
            try {
              ws.send(JSON.stringify({ id, method, params: params ?? {} }));
            } catch (e) {
              pending.delete(id);
              rej(e instanceof Error ? e : new Error(String(e)));
            }
          });
        },
        onEvent(fn) { listeners.add(fn); },
        close() {
          try { ws.close(); } catch { /* already closed */ }
          failPending(new Error('DevTools connection closed'));
        },
      });
    }, { once: true });
    ws.addEventListener('message', (event) => {
      let message;
      try {
        const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        message = JSON.parse(raw);
      } catch {
        return;
      }
      if (message && typeof message.id === 'number') {
        const slot = pending.get(message.id);
        if (!slot) return;
        pending.delete(message.id);
        if (message.error) slot.reject(new Error(String(message.error.message ?? 'DevTools call failed')));
        else slot.resolve(message.result);
        return;
      }
      if (message && typeof message.method === 'string') {
        for (const fn of listeners) {
          try { fn(message.method, message.params ?? {}); } catch { /* listener errors stay local */ }
        }
      }
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      if (!opened) rejectConn(new Error('failed to open the DevTools websocket'));
      else failPending(new Error('DevTools websocket error'));
    });
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      if (!opened) rejectConn(new Error('DevTools websocket closed before opening'));
      else failPending(new Error('DevTools websocket closed'));
    });
  });
}

async function evaluate(conn, expression, timeoutMs = 12000) {
  const result = await withTimeout(
    conn.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
    timeoutMs,
    'renderer evaluate timed out',
  );
  const details = result && result.exceptionDetails;
  if (details) {
    const text = details.exception?.description ?? details.text ?? 'unknown evaluation failure';
    throw new Error(`renderer evaluate threw: ${text}`);
  }
  return result ? result.result?.value : undefined;
}

/** Retries an evaluation once: a loaded CI runner can stall a fetch-backed probe. */
async function evaluateWithRetry(conn, expression, attempts = 2) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await evaluate(conn, expression);
    } catch (e) {
      lastError = e;
      if (attempt < attempts) await sleep(300);
    }
  }
  throw lastError;
}

const SNAPSHOT_EXPR = `(() => {
  const nav = document.querySelector('nav.rail__nav');
  const items = nav ? Array.from(nav.querySelectorAll('.rail__item')) : [];
  const titleEl = document.querySelector('.tab--on .tab__label') || document.querySelector('.sidebar__title') || document.querySelector('.main__title');
  const hint = document.querySelector('.main__body > .hint');
  const hintText = hint ? (hint.textContent || '') : '';
  const idle = !hint || !/(Loading|\\u52a0\\u8f7d\\u4e2d)/.test(hintText);
  return {
    href: location.href,
    title: document.title,
    readyState: document.readyState,
    hasApp: Boolean(document.querySelector('.app')),
    hasMainBody: Boolean(document.querySelector('main.main__body')),
    railCount: items.length,
    railLabels: items.map((el) => {
      const label = el.querySelector('.rail__label');
      return (label ? label.textContent : el.textContent || '').trim();
    }),
    initialTitle: (titleEl ? titleEl.textContent : '').trim(),
    initialActiveIndex: items.findIndex((el) => el.getAttribute('aria-current') === 'page'),
    loading: !idle,
  };
})()`;

const CLICK_LAST_EXPR = `(() => {
  const items = Array.from(document.querySelectorAll('nav.rail__nav .rail__item'));
  const target = items[items.length - 1];
  if (!target) return { clicked: false, label: '' };
  const label = target.querySelector('.rail__label');
  target.click();
  return { clicked: true, label: (label ? label.textContent : target.textContent || '').trim() };
})()`;

const AFTER_CLICK_EXPR = `(() => {
  const items = Array.from(document.querySelectorAll('nav.rail__nav .rail__item'));
  const title = document.querySelector('.tab--on .tab__label') || document.querySelector('.sidebar__title') || document.querySelector('.main__title');
  const last = items[items.length - 1];
  const activeIndex = items.findIndex((el) => el.getAttribute('aria-current') === 'page');
  const isLast = Boolean(last && last.getAttribute('aria-current') === 'page' && last.classList.contains('rail__item--on'));
  return {
    clickedTitle: (title ? title.textContent : '').trim(),
    clickedActive: isLast,
    activeIndex,
  };
})()`;

const HEALTH_EXPR = `(async () => {
  try {
    const res = await fetch('/api/health');
    const body = await res.json().catch(() => null);
    return { ok: res.ok === true && Boolean(body && body.ok === true), status: res.status };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
})()`;

const AUTH_INVOKE_EXPR = `(async () => {
  try {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''));
    const token = params.get('looma-token') ?? '';
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-looma-local-token'] = token;
    const res = await fetch('/api/invoke', {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: 'looma:app.info', payload: undefined }),
    });
    const body = await res.json().catch(() => null);
    const result = body && typeof body === 'object' ? body.result : null;
    return {
      ok: res.ok === true && Boolean(result) && typeof result === 'object',
      status: res.status,
      hasToken: token.length > 0,
      version: result && typeof result.version === 'string' ? result.version : null,
      error: res.ok ? null : (body && typeof body.error === 'string' ? body.error : null),
    };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
})()`;

function tail(text, limit = MAX_TAIL) {
  if (!text) return '';
  return text.length > limit ? text.slice(text.length - limit) : text;
}

function sanitizeUrl(url) {
  if (typeof url !== 'string') return '';
  return url.replace(/#.*$/, '');
}

function stopChild(child, graceMs = 1500) {
  return new Promise((done) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) { done(); return; }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(finish, graceMs + 500);
    timer.unref?.();
    child.once('exit', finish);
    if (process.platform === 'win32' && child.pid) {
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* already gone */ }
    } else {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* already gone */ } }, graceMs).unref?.();
    }
  });
}

/** Runs the hidden-renderer check and returns a structured result. */
export async function runCdpCheck(options = {}) {
  const root = options.root ? resolve(options.root) : ROOT;
  const log = typeof options.log === 'function' ? options.log : (line) => console.log(line);
  const timeoutMs = options.timeoutMs ?? 45000;
  const startedAt = Date.now();
  const result = { ok: false, durationMs: 0, failures: [], observation: null, target: null, stdoutTail: '', stderrTail: '' };
  let child = null;
  let conn = null;
  let dataDir = '';
  let stdout = '';
  let stderr = '';
  let exited = false;
  let exitInfo = '';

  const fail = (message) => { result.failures.push(String(message)); };

  try {
    if (typeof fetch !== 'function' || typeof WebSocket !== 'function') {
      throw new Error('this Node version lacks fetch/WebSocket; use Node 24 or newer');
    }
    const launch = resolveLaunch({ exe: options.exe }, root);
    const port = typeof options.port === 'number' && options.port > 0 ? options.port : await findFreePort();
    if (!Number.isInteger(port) || port <= 0) throw new Error('could not allocate a loopback DevTools port');
    dataDir = mkdtempSync(join(tmpdir(), 'looma-cdp-'));
    const deadline = startedAt + timeoutMs;
    log(`[cdp] launch ${launch.packaged ? 'packaged' : 'dev'} ${launch.exe} (hidden window, port ${port})`);

    const env = { ...process.env };
    delete env['LOOMA_SMOKE'];
    delete env['LOOMA_SMOKE_REPORT'];
    delete env['ELECTRON_RUN_AS_NODE'];
    env['LOOMA_CDP_PORT'] = String(port);
    env['LOOMA_HIDDEN_WINDOW'] = '1';
    env['LOOMA_DATA_DIR'] = dataDir;
    env['LOOMA_NOTIFY'] = '0';
    env['LOOMA_TRAY'] = '0';

    const command = [launch.exe, ...launch.args];
    result.command = command.join(' ');
    child = spawn(launch.exe, launch.args, {
      cwd: launch.root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout?.on('data', (chunk) => { stdout = tail(stdout + chunk.toString('utf8'), 16000); });
    child.stderr?.on('data', (chunk) => { stderr = tail(stderr + chunk.toString('utf8'), 16000); });
    child.once('error', (err) => {
      exited = true;
      exitInfo = `spawn failed: ${err instanceof Error ? err.message : String(err)}`;
    });
    child.once('exit', (code, signal) => {
      exited = true;
      exitInfo = `process exited (code=${code}${signal ? `, signal=${signal}` : ''})`;
    });

    const base = `http://127.0.0.1:${port}`;
    let target = null;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`renderer process ended before DevTools was reachable: ${exitInfo}`);
      try {
        const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(1200) });
        if (res.ok) {
          const list = await res.json();
          const picked = pickPageTarget(list);
          if (picked) { target = picked; break; }
        }
      } catch {
        // The debugger endpoint is not up yet; keep polling until the deadline.
      }
      await sleep(150);
    }
    if (!target) {
      throw new Error(`no local page target appeared on ${base} within ${timeoutMs}ms${exited ? ` (${exitInfo})` : ''}`);
    }
    result.target = { id: target.id ?? null, title: target.title ?? '', url: sanitizeUrl(target.url) };
    log(`[cdp] target ${sanitizeUrl(target.url)}`);

    conn = await connectCdp(target.webSocketDebuggerUrl, Math.max(1000, Math.min(8000, deadline - Date.now())));
    const errors = [];
    let loadResolve = null;
    let loadedOnce = new Promise((done) => { loadResolve = done; });
    conn.onEvent((method, params) => {
      if (method === 'Page.loadEventFired' && loadResolve) {
        const done = loadResolve;
        loadResolve = null;
        done();
      } else if (method === 'Runtime.exceptionThrown') {
        const details = params.exceptionDetails && typeof params.exceptionDetails === 'object' ? params.exceptionDetails : {};
        const text = details.exception?.description ?? details.text ?? 'unknown exception';
        errors.push(`exception: ${String(text).split('\n')[0]}`);
      } else if (method === 'Runtime.consoleAPICalled' && (params.type === 'error' || params.type === 'assert')) {
        const args = Array.isArray(params.args) ? params.args : [];
        const text = args.map((a) => (a && typeof a === 'object' ? (a.value ?? a.description ?? a.type ?? '') : String(a))).join(' ');
        errors.push(`console.${params.type}: ${text}`);
      } else if (method === 'Log.entryAdded') {
        const entry = params.entry && typeof params.entry === 'object' ? params.entry : {};
        if (entry.level === 'error') errors.push(`log.${entry.source ?? 'other'}: ${entry.text ?? ''}`);
      }
    });
    await withTimeout(conn.send('Runtime.enable'), 4000, 'Runtime.enable timed out');
    await withTimeout(conn.send('Log.enable'), 4000, 'Log.enable timed out');
    await withTimeout(conn.send('Page.enable'), 4000, 'Page.enable timed out');
    // Reload so startup console output and exceptions are observed from the first byte.
    await withTimeout(conn.send('Page.reload', { ignoreCache: true }), 4000, 'Page.reload timed out');
    await withTimeout(loadedOnce, Math.max(2000, Math.min(10000, deadline - Date.now())), 'page reload did not finish');

    let snapshot = null;
    let lastEvalError = '';
    while (Date.now() < deadline) {
      try {
        const current = await evaluate(conn, SNAPSHOT_EXPR);
        if (current && typeof current === 'object') {
          snapshot = current;
          if (current.readyState === 'complete' && current.hasApp && current.hasMainBody
            && current.railCount === EXPECTED_RAIL_COUNT && !current.loading && current.initialTitle) {
            break;
          }
        }
      } catch (e) {
        lastEvalError = e instanceof Error ? e.message : String(e);
      }
      await sleep(150);
    }
    if (!snapshot) throw new Error(`renderer never produced a snapshot${lastEvalError ? `: ${lastEvalError}` : ''}`);
    log(`[cdp] renderer "${snapshot.title}" with ${snapshot.railCount} rail items, title "${snapshot.initialTitle}"`);

    const click = await evaluate(conn, CLICK_LAST_EXPR);
    const clicked = Boolean(click && click.clicked);
    let after = { clickedTitle: '', clickedActive: false, activeIndex: -1 };
    if (clicked) {
      const clickDeadline = Math.min(deadline, Date.now() + 4000);
      while (Date.now() < clickDeadline) {
        try {
          const current = await evaluate(conn, AFTER_CLICK_EXPR);
          if (current && typeof current === 'object') {
            after = current;
            if (current.clickedActive && current.clickedTitle && current.clickedTitle !== snapshot.initialTitle) break;
          }
        } catch {
          // The panel re-rendered; try again on the next tick.
        }
        await sleep(100);
      }
      log(`[cdp] navigation "${snapshot.initialTitle}" -> "${after.clickedTitle}" (active=${after.activeIndex})`);
    }

    const health = await evaluateWithRetry(conn, HEALTH_EXPR);
    const api = await evaluateWithRetry(conn, AUTH_INVOKE_EXPR);
    log(`[cdp] health=${health && health.ok ? 'ok' : 'FAIL'} authenticated-invoke=${api && api.ok ? 'ok' : 'FAIL'}`);

    // Let late console errors settle before judging them.
    await sleep(250);

    const observation = {
      url: sanitizeUrl(target.url),
      title: snapshot.title,
      readyState: snapshot.readyState,
      hasApp: snapshot.hasApp === true,
      hasMainBody: snapshot.hasMainBody === true,
      railCount: snapshot.railCount,
      railLabels: Array.isArray(snapshot.railLabels) ? snapshot.railLabels : [],
      loading: snapshot.loading === true,
      initialTitle: snapshot.initialTitle ?? '',
      initialActiveIndex: snapshot.initialActiveIndex,
      clicked,
      clickedLabel: click && typeof click.label === 'string' ? click.label : '',
      clickedActive: after.clickedActive === true,
      clickedTitle: after.clickedTitle ?? '',
      activeIndex: typeof after.activeIndex === 'number' ? after.activeIndex : -1,
      health: health && typeof health === 'object' ? health : { ok: false, error: 'no health result' },
      api: api && typeof api === 'object' ? api : { ok: false, error: 'no invoke result' },
      errors: errors.slice(0, 25),
      errorCount: errors.length,
    };
    result.observation = observation;
    const verdict = evaluateObservation(observation);
    for (const item of verdict.failures) fail(item);
    if (errors.length === 0) log('[cdp] renderer console clean');
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  } finally {
    if (conn) conn.close();
    if (child) await stopChild(child);
    if (options.keep && dataDir) log(`[cdp] kept data directory ${dataDir}`);
    else if (dataDir) {
      try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch { /* temp cleanup is best effort */ }
    }
    result.stdoutTail = tail(stdout);
    result.stderrTail = tail(stderr);
  }

  result.durationMs = Date.now() - startedAt;
  result.ok = result.failures.length === 0;
  return result;
}

/** CLI entry point; returns the process exit code. */
export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    console.error(`[cdp] ${e instanceof Error ? e.message : String(e)}`);
    console.log('CDP FAIL');
    return 2;
  }
  if (options.help) { printHelp(); return 0; }
  const timeoutMs = options.timeoutMs
    ?? (Number(process.env['LOOMA_CDP_TIMEOUT_MS']) > 0 ? Number(process.env['LOOMA_CDP_TIMEOUT_MS']) : 45000);
  const result = await runCdpCheck({ exe: options.exe, port: options.port, timeoutMs, keep: options.keep });
  for (const failure of result.failures) console.log(`FAIL  ${failure}`);
  if (result.observation) {
    const obs = result.observation;
    console.log(`[cdp] ${obs.railCount} rail items, title "${obs.initialTitle}" -> "${obs.clickedTitle}", `
      + `${obs.errorCount} console error(s), ${result.durationMs}ms`);
  }
  if (!result.ok) {
    if (result.stderrTail) console.log(`[cdp] stderr tail:\n${result.stderrTail}`);
    if (result.stdoutTail) console.log(`[cdp] stdout tail:\n${result.stdoutTail}`);
  }
  if (options.report) {
    try {
      writeFileSync(resolve(options.report), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      console.log(`[cdp] report written to ${resolve(options.report)}`);
    } catch (e) {
      console.log(`[cdp] could not write report: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(result.ok ? 'CDP PASS' : 'CDP FAIL');
  return result.ok ? 0 : 1;
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then((code) => { process.exit(code); }).catch((e) => {
    console.error(`[cdp] ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    console.log('CDP FAIL');
    process.exit(1);
  });
}
