// Electron main process. Owns the window, the local UI server and the optional
// TLS remote gateway. All domain logic lives in AppHost; this file is wiring only.
// The main process is compiled to CommonJS (see tsconfig.electron.json), which is
// the loader Electron fully supports for process APIs. Under CommonJS the API comes
// from the plain `electron` specifier; the `electron/main` subpath is ESM-only.
import { app, BrowserWindow, Menu, net, shell, dialog } from 'electron';
import type { Tray } from 'electron';
import { dirname, join } from 'node:path';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { AppHost, type RemoteController } from '../host/app-host.ts';
import { WebServer } from '../host/web-server.ts';
import type { SecureGateway } from '../host/secure-gateway.ts';
import { createRemoteController } from './remote-controller.ts';
import { attachWindowShortcutsTo, createDesktopController } from './window-controller.ts';
import { trayFor, trayIconPath } from './tray.ts';
import { prepareStartup, reportFatal, alreadyRunningMessage } from './bootstrap-main.ts';
import { acquireDesktopDataLock, type InstanceLock } from './instance-guard.ts';
import { appendSmokeTraceLine } from './smoke-trace.ts';
import { generateLocalToken, TOKEN_FRAGMENT_KEY } from '../host/local-auth.ts';
import type { StartupLog } from './startup-log.ts';
import { isAllowedExternalUrl, isLocalAppUrl, safeNavigationDetail } from './navigation.ts';
import { lanAddresses, notifyRound, osKeyCodec } from './main-integrations.ts';
import {
  clearBootMarker, markBooting, readTextIfPresent, recordSandboxUnavailable,
  sandboxMarkerPath, stampSandboxMarker,
} from './main-markers.ts';
import { scheduleUpdateCheck } from './update-prompt.ts';
import { createPreferredUpdateFetch } from './update-fetch.ts';
import {
  decideSandboxRelaunch, mergeStartupNotices, resolveSandboxPolicy,
  resolveStartupSandbox, shouldRetryWithoutSandbox,
  type SandboxPolicy,
} from './sandbox-policy.ts';

interface AppContext {
  host: AppHost;
  server: WebServer;
  gateway: SecureGateway | null;
  window: BrowserWindow | null;
  tray: Tray | null;
  uiUrl: string;
  /** the same URL with the API token in the fragment, used to load the window */
  uiUrlWithToken: string;
  /** the built renderer, also served to a paired phone by the remote gateway */
  staticDir: string;
}

let ctx: AppContext | null = null;
let desktopInstanceLock: InstanceLock | null = null;

function releaseDesktopInstanceLock(): void {
  try {
    desktopInstanceLock?.release();
  } catch {
    // Releasing is best effort; the lock also names a pid that is about to exit.
  }
  desktopInstanceLock = null;
}

// Must run before the app is ready, and before any window exists.
//
// A graphics driver that fails to initialise takes the whole process with it, and a
// packaged Windows app has no console to explain why. Software rendering costs
// nothing noticeable here and removes an entire class of startup failure.
if (process.env['LOOMA_ENABLE_GPU'] !== '1') {
  app.disableHardwareAcceleration();
}

// Hidden-renderer CDP check. When LOOMA_CDP_PORT names a loopback port the
// renderer is exercised through the DevTools protocol while the window stays
// hidden, so CI can verify the real UI without an interactive desktop. The
// debugger is bound to 127.0.0.1 and only exists when a caller asks for it.
const cdpPortRaw = process.env['LOOMA_CDP_PORT'] ?? '';
const cdpPort = /^\d+$/.test(cdpPortRaw) ? Number(cdpPortRaw) : 0;
const hiddenWindow = process.env['LOOMA_HIDDEN_WINDOW'] === '1' || cdpPort > 0;
if (cdpPort > 0) {
  app.commandLine.appendSwitch('remote-debugging-port', String(cdpPort));
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
}

// Chromium switches have to be set before any child process exists. Environment
// overrides are resolved now; a recorded-failure fallback is applied after
// prepareStartup() has selected the final writable user-data directory.
let sandboxPolicy: SandboxPolicy = resolveSandboxPolicy({
  rendererSandbox: process.env['LOOMA_RENDERER_SANDBOX'],
  legacySandbox: process.env['LOOMA_SANDBOX'],
});
applySandboxPolicy(sandboxPolicy);

// Smoke tracing. A packaged Windows app has no attached console, so progress is
// reported through a file. Writing at module load proves the entry point was
// reached at all, which distinguishes an import failure from a later one.
//
// The token is stripped by the sink itself (`appendSmokeTraceLine`), not by callers:
// the smoke report is the second file a URL can reach, and the only reason it has not
// leaked is that today's call prints the tokenless URL while the tokenised one sits on
// the next line. Each sink now defends itself, so that edit cannot leak either.
function trace(line: string): void {
  if (process.env['LOOMA_SMOKE'] !== '1') return;
  appendSmokeTraceLine(process.env['LOOMA_SMOKE_REPORT'], line);
}
trace(`module loaded (electron ${process.versions.electron}, node ${process.versions.node})`);

// Anything thrown before a window exists would otherwise vanish: a packaged
// Windows app has no console, so silence looks like "nothing happened".
let startupLog: StartupLog | null = null;
/** Shown in the UI once the window exists; never blocks startup. */
let startupNotice: string | null = sandboxPolicy.notice;
function note(step: string, detail = ''): void {
  // Not redacted here: both destinations strip the token themselves —
  // `StartupLog.note()` for `startup.log`, `appendSmokeTraceLine()` for the smoke
  // report. A third copy in this file could only drift from them, and would be the one
  // part of the rule no test can reach (this module needs Electron to load).
  trace(`${step}${detail ? ` ${detail}` : ''}`);
  startupLog?.note(step, detail);
}
function installCrashHandlers(): void {
  process.on('uncaughtException', (e) => {
    note('uncaughtException', e.message);
    try {
      if (startupLog) {
        reportFatal(hostAdapter(), startupLog, e);
      } else {
        dialog.showErrorBox('Looma Desk crashed', `${e.message}\n\n${e.stack ?? ''}`);
      }
    } catch { /* a failed dialog must not hide the original error */ }
    app.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    note('unhandledRejection', String(reason));
  });
}
function hostAdapter(): Parameters<typeof reportFatal>[0] {
  return {
    userDataPath: safePath('userData'),
    exeDir: dirname(process.execPath),
    tempDir: safePath('temp'),
    localAppDataDir: process.env['LOCALAPPDATA'] ?? process.env['APPDATA'] ?? '',
    isPackaged: app.isPackaged,
    setUserDataPath: (p: string) => { app.setPath('userData', p); },
    showError: (title: string, message: string) => { dialog.showErrorBox(title, message); },
  };
}
function safePath(name: 'userData' | 'temp'): string {
  try { return app.getPath(name); } catch { return ''; }
}

function userData(): string {
  // Electron gives each app a per-user directory; keep all state inside it.
  const dir = join(app.getPath('userData'), 'data');
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function startServices(): Promise<AppContext> {
  trace('startServices: resolving data dir');
  // In smoke mode the userData API may need an initialised GUI session, so an
  // explicit directory is used instead.
  const dataDir = process.env['LOOMA_DATA_DIR'] ?? userData();
  trace(`startServices: data dir ${dataDir}`);
  mkdirSync(dataDir, { recursive: true });

  const host = new AppHost({
    dbPath: join(dataDir, 'state.sqlite'),
    appVersion: app.getVersion(),
    // Updates go through Chromium's network stack so the system proxy and
    // OS certificates apply (Node fetch ignores both, which breaks update
    // checks wherever GitHub needs a proxy); Node fetch stays as fallback.
    updateFetchImpl: createPreferredUpdateFetch(net),
    // The startup log is the only trail a packaged app leaves; catalog actions go in it.
    log: (step: string, detail?: string) => note(step, detail ?? ''),
    // A catalog the person maintains themselves, so third-party agents can be added
    // without shipping a hardcoded recipe.
    catalogPath: join(dataDir, 'agent-catalog.json'),
    // A private Node.js runtime, so agent installation does not depend on a
    // system install the application cannot see or control.
    runtimeDir: join(dataDir, 'runtime'),
    // Keys survive a restart, sealed by the OS keystore. If the platform has no
    // keystore the sealed value is empty and the store reports no credential, so
    // the person is told to re-enter rather than left with a plaintext key on disk.
    credentialsPath: join(dataDir, 'credentials.json'),
    secretsCodec: osKeyCodec(),
    notify: (summary) => notifyRound(summary, {
      hiddenWindow,
      getWindow: () => ctx?.window ?? null,
      ensureWindow: () => {
        if (!ctx) return null;
        ctx.window = createWindow(ctx);
        return ctx.window;
      },
    }),
  });
  host.restore();
  // Agents installed from the store in an older version get their roster
  // entry now, so the agents page is right without opening the store first.
  void host.syncInstalledCatalogAgents().catch((e: unknown) => {
    note('catalog agent sync', e instanceof Error ? e.message : String(e));
  });
  // The schedule runs whether or not a window is open: a trigger is about the
  // conversation, not about the interface being visible.
  host.startTriggers();
  trace('startServices: host restored');

  // The renderer bundle ships inside the app; in development it is the built dist.
  const staticDir = app.isPackaged
    ? join(process.resourcesPath, 'renderer')
    : join(app.getAppPath(), 'dist', 'renderer');
  if (!existsSync(staticDir)) throw new Error(`Renderer bundle missing at ${staticDir}`);
  trace(`startServices: renderer at ${staticDir}`);

  const localToken = generateLocalToken();
  const server = new WebServer(host, { staticDir, port: 0, localToken, startupNotice });
  const addr = await server.start();
  // The API token is appended as a URL fragment. A fragment is never sent to the
  // server, so the document itself carries no credential and an unauthenticated
  // GET cannot recover one — which is exactly what went wrong when the token was
  // inlined into the HTML by the server.
  const uiUrl = `http://127.0.0.1:${addr.port}`;
  const uiUrlWithToken = `${uiUrl}/#${TOKEN_FRAGMENT_KEY}=${encodeURIComponent(localToken)}`;
  trace(`startServices: ui at ${uiUrl}`);

  const context: AppContext = {
    host, server, gateway: null, window: null, tray: null,
    uiUrl, uiUrlWithToken, staticDir,
  };
  // The desktop path and the headless path now share one interface. Without this
  // assignment the renderer's remote.start reached a host with no controller and
  // remote access could not be turned on in the packaged application at all.
  host.remoteController = remoteControllerFor(context);
  // The app menu's reload/zoom/full-screen/quit take the same path, answered by the
  // window this process owns. Read on each use: the window is created after this.
  host.desktopController = createDesktopController({
    getWindow: () => ctx?.window ?? null,
    quit: () => { app.quit(); },
  });
  return context;
}

function createWindow(context: AppContext): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#0f1115',
    title: 'Looma Desk',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Keep the per-window preference and the process-wide switches in sync.
      sandbox: sandboxPolicy.enabled,
      // The renderer talks to the host over loopback HTTP; no bridge is required.
      additionalArguments: [`--looma-ui=${context.uiUrl}`],
    },
  });

  const openedAt = Date.now();
  let rendered = false;
  let sandboxRetried = false;

  // A renderer that dies at startup used to close the window and take the app with
  // it, leaving nothing to diagnose. Only the observed pre-paint STATUS_BREAKPOINT
  // signature retries without the sandbox, and only once. Ordinary crashes keep the
  // sandbox and take the diagnostic path below.
  win.webContents.on('render-process-gone', (_event, details) => {
    const elapsed = Date.now() - openedAt;
    note('renderer gone', `reason=${details.reason} exitCode=${details.exitCode} after ${elapsed}ms`);
    const eligible = shouldRetryWithoutSandbox({
      policy: sandboxPolicy,
      reason: details.reason,
      exitCode: details.exitCode,
      elapsedMs: elapsed,
      rendered,
      attempted: sandboxRetried,
      platform: process.platform,
    });
    if (eligible) {
      const reason = `${details.reason} (exit ${details.exitCode}) at startup`;
      // Recording is a precondition, not a side effect: without the marker the next
      // launch re-enables the sandbox and crashes the same way, so relaunching would be
      // a loop with no end and no message.
      const decision = decideSandboxRelaunch({ eligible, recorded: recordSandboxUnavailable(reason, note) });
      if (decision.relaunch) {
        sandboxRetried = true;
        note('renderer sandbox', 'restarting without the renderer sandbox');
        app.relaunch();
        app.exit(0);
        return;
      }
      note('renderer sandbox', `not relaunching: ${decision.refusedBecause ?? 'unknown reason'}`);
    }
    try {
      dialog.showErrorBox(
        'Looma Desk: the window stopped',
        `The page process exited (${details.reason}, code ${details.exitCode}).\n\n`
        + `Restart the application. If this repeats, run scripts\\diagnose-launch.ps1\n`
        + `and share the report.\n\n${describeLogLocation()}`,
      );
    } catch { /* no display */ }
    app.exit(1);
  });

  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    note('did-fail-load', `${code} ${desc} ${url}`);
  });
  win.webContents.on('unresponsive', () => note('renderer unresponsive'));

  // The native menu bar is gone (see bootstrap), and with it the accelerators it
  // registered. These listeners give zoom, F11, F12, force-reload, minimize and
  // close their keys back; see window-actions.ts for what was measured.
  attachWindowShortcutsTo(
    win,
    (action) => {
      try {
        context.host.desktopController?.perform(action);
      } catch (e) {
        // A throw inside a key listener would reach the process-level handler, which
        // treats every uncaught exception as fatal. A failed shortcut is not.
        note('window shortcut failed', `${action}: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    process.platform,
  );
  win.on('closed', () => note('window closed'));

  // Show on a timer as well as on ready-to-show.
  //
  // `ready-to-show` only fires after the page has painted. If loading stalls — a
  // blocked loopback port, a renderer that cannot start — the window stays hidden
  // forever and the app looks dead even though it is running. A timer turns that
  // silence into a visible window showing whatever went wrong.
  let shown = false;
  const showOnce = (why: string): void => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    rendered = true;
    clearBootMarker();
    if (hiddenWindow) {
      note('window shown', `${why} (hidden window mode)`);
      return;
    }
    note('window shown', why);
    win.show();
    win.focus();
  };
  setTimeout(() => showOnce('timer'), 5000);

  win.once('ready-to-show', () => showOnce('ready-to-show'));
  win.webContents.once('dom-ready', () => {
    // The document has loaded successfully. If the page later crashes, that is an
    // application failure, not evidence that Chromium's sandbox cannot initialise.
    rendered = true;
    note('dom ready');
  });
  // Not redacted at this call site on purpose. Since the token moved into the URL
  // fragment, every URL here carries the credential, and `startup.log` is a file on
  // disk; redacting one call site only moved the problem to the next one added (the
  // failure paths below are exactly where someone would add one next). `note()` and
  // `StartupLog.note()` strip the token centrally instead.
  win.webContents.on('did-finish-load', () => note('did-finish-load', win.webContents.getURL()));

  // `e.message` embeds the failing URL — "loading 'http://127.0.0.1:PORT/#looma-token=…'"
  // — so this is the path most likely to have leaked, and precisely the one someone
  // reads the log to find.
  void win.loadURL(context.uiUrlWithToken).catch((e: unknown) => {
    note('loadURL failed', e instanceof Error ? e.message : String(e));
  });

  // External links open in the user's browser, never inside the app window.
  // A URL string prefix is not an origin check (`http://127.0.0.1:4311@evil/`
  // passes it), so both navigation and popups use the shared URL policy.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url).catch((e: unknown) => {
        note('external link failed', `${safeNavigationDetail(url)}: ${e instanceof Error ? e.message : String(e)}`);
      });
    } else {
      note('external link blocked', safeNavigationDetail(url));
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!isLocalAppUrl(url, context.uiUrl)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url).catch((e: unknown) => {
          note('external link failed', `${safeNavigationDetail(url)}: ${e instanceof Error ? e.message : String(e)}`);
        });
      } else {
        note('navigation blocked', safeNavigationDetail(url));
      }
    }
  });

  return win;
}

/** Where the startup log lives, for an error dialog that has to name it. */
function describeLogLocation(): string {
  return startupLog ? `Startup log: ${startupLog.location.path}` : 'No startup log was written.';
}

/**
 * Whether `--no-sandbox` has been appended. Appending is one-way in practice: Electron
 * does expose `commandLine.removeSwitch()`, and both calls here happen before `ready`,
 * so removal would work — but a policy that appends, removes and appends again is one
 * ordering mistake away from reporting a sandbox that the command line disagrees with.
 * Appending at most once, after the final decision, removes the question entirely.
 */
let sandboxSwitchesApplied = false;

/** Keep Chromium's process-wide switches aligned with the resolved policy. */
function applySandboxPolicy(policy: SandboxPolicy): void {
  if (policy.enabled || sandboxSwitchesApplied) return;
  sandboxSwitchesApplied = true;
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}

/**
 * Wires the host's remote controller to the desktop gateway implementation.
 *
 * The renderer has no preload bridge and reaches the host over loopback HTTP, so
 * `ipcMain` handlers could never run; the host's `RemoteController` is the same
 * interface the headless server implements.
 */
function remoteControllerFor(context: AppContext): RemoteController {
  return createRemoteController({
    dataDir: userData(),
    host: context.host,
    staticDir: context.staticDir,
    lanAddresses,
    note,
    trace,
    onGatewayChange: (next) => { context.gateway = next; },
  });
}

export async function bootstrap(): Promise<void> {
  // Self-check mode: boot every service, prove the UI answers, then exit. Used by
  // `pnpm run smoke:desktop` so the packaged app can be verified on a machine with
  // no interactive display. An environment variable is used instead of a CLI flag
  // because Chromium rejects unknown `--switches` before the app sees them.
  const smoke = process.env['LOOMA_SMOKE'] === '1';
  installCrashHandlers();

  // Prepare logging and make sure the state directory is writable before
  // Chromium touches its singleton lock; that lock failing is a silent exit.
  const startup = prepareStartup(hostAdapter());
  startupLog = startup.log;
  // Written before any service starts, in the final user-data directory. It is
  // diagnostic only: a stale marker must never trigger an unsandboxed relaunch.
  if (!smoke && !hiddenWindow) markBooting();
  // prepareStartup() may substitute an unwritable user-data directory. Only now is
  // it safe to look for the dedicated marker in the directory later launches use.
  //
  // Resolve, date, fall back and *then* append the switch — in that order, as one
  // decision. The order is the whole fix: a switch appended while the policy still said
  // "off" survives a later turn-on, so the window would report a sandbox the command
  // line contradicts. `resolveStartupSandbox()` owns the order so a test can assert it.
  if (sandboxPolicy.source === 'default') {
    const decision = resolveStartupSandbox({
      envPolicy: sandboxPolicy,
      markerText: readTextIfPresent(sandboxMarkerPath()),
      stamp: (reason) => stampSandboxMarker(reason, note),
      clock: Date.now,
    });
    sandboxPolicy = decision.policy;
    if (decision.stampFailed) {
      note('renderer sandbox', 'undated marker could not be dated; retrying the sandbox');
    }
    applySandboxPolicy(sandboxPolicy);
  }
  startupNotice = mergeStartupNotices(startup.notice, sandboxPolicy.notice);
  note('bootstrap entered', smoke ? '(smoke)' : '');
  note('renderer sandbox', `enabled=${sandboxPolicy.enabled} source=${sandboxPolicy.source}`
    + (sandboxPolicy.reason ? ` reason=${sandboxPolicy.reason}` : ''));

  // Two processes writing the same SQLite file is a data hazard, and Electron's
  // single-instance lock only covers Electron instances sharing `userData`. The
  // file lock in the resolved data directory is shared with `serve.ts` and holds
  // even when Electron's own lock call throws.
  note('requesting data directory lock');
  try {
    desktopInstanceLock = acquireDesktopDataLock(process.env['LOOMA_DATA_DIR'], userData);
    process.on('exit', releaseDesktopInstanceLock);
  } catch (e) {
    note('data lock refused', e instanceof Error ? e.message : String(e));
    if (!smoke) {
      try { dialog.showErrorBox('Looma Desk', alreadyRunningMessage()); } catch { /* no display */ }
    } else {
      console.error('SMOKE FAIL: data directory is locked by another instance');
      app.exit(1);
    }
    return;
  }

  // Electron's own lock still provides `second-instance` window focusing. A throw
  // here is logged, not treated as a reason to skip locking: the data directory
  // file lock above is already held and remains the authoritative guard on writes.
  note('requesting instance lock');
  let haveLock = true;
  try {
    haveLock = app.requestSingleInstanceLock();
  } catch (e) {
    note('electron instance-lock threw', e instanceof Error ? e.message : String(e));
    haveLock = true;
  }
  if (!smoke && !hiddenWindow && !haveLock) {
    // Another copy owns the app. Previously this quit silently, which reads as
    // "the shortcut does nothing".
    note('single-instance lock refused');
    releaseDesktopInstanceLock();
    try { dialog.showErrorBox('Looma Desk', alreadyRunningMessage()); } catch { /* no display */ }
    app.quit();
    return;
  }

  // `app.whenReady()` needs a working GUI subsystem, which a non-interactive session
  // does not provide. The smoke path deliberately exercises only the host, the HTTP
  // surface and the bundle, none of which require the window system.
  if (!smoke) {
    note('waiting for app ready');
    await app.whenReady();
    note('app is ready');
  } else {
    note('smoke mode: skipping app.ready');
  }

  try {
    note('starting services');
    ctx = await startServices();
    note('services started');
  } catch (e) {
    note('startServices FAILED', e instanceof Error ? e.message : String(e));
    if (smoke) {
      console.error('SMOKE FAIL:', e instanceof Error ? e.message : String(e));
      app.exit(1);
      return;
    }
    releaseDesktopInstanceLock();
    reportFatal(hostAdapter(), startup.log, e);
    app.quit();
    return;
  }

  if (smoke) {
    // Scope of this check: prove the packaged Electron runtime loads our CommonJS
    // main process and brings up the database, host and HTTP server. It deliberately
    // stops there. The optional agent runtime is not shipped yet, so this report must
    // not claim that an agent process was started or probed.
    //
    // What it cannot cover here: creating a BrowserWindow needs an interactive
    // desktop, and outbound HTTP from the main process terminates the process in a
    // non-interactive session. Those are verified instead by the automated behaviour
    // tests, the browser-mode end-to-end runs, and scripts/verify-desktop-bundle.mjs.
    const lines: string[] = [
      `electron        ${process.versions.electron}`,
      `node            ${process.versions.node}`,
      `app path        ${app.getAppPath()}`,
      `packaged        ${app.isPackaged}`,
      `ui url          ${ctx.uiUrl}`,
      `backend         host + web server started`,
      `renderer        served from ${app.isPackaged ? join(process.resourcesPath, 'renderer') : join(app.getAppPath(), 'dist', 'renderer')}`,
      `remote gateway  ${ctx.gateway ? 'running' : 'off (correct: requires an explicit action)'}`,
      'SMOKE PASS',
    ];
    for (const line of lines) console.log(line);
    trace('smoke: report written');
    try {
      const reportPath = process.env['LOOMA_SMOKE_REPORT']
        ?? join(app.getPath('userData'), 'smoke-report.txt');
      writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8');
    } catch {
      // If the report cannot be written the console output still stands.
    }
    try { ctx.host.save(); } catch { /* durability is per-mutation anyway */ }
    await ctx.server.stop();
    ctx.host.close();
    releaseDesktopInstanceLock();
    app.exit(0);
    return;
  }

  // No native menu bar. Electron installs a default File/Edit/View/Window bar on
  // Windows and Linux; it is removed here, before any window is created, and its
  // actions live behind the rail's menu button instead. macOS keeps the system menu
  // bar: there Cmd+C/V have no other route, and it is not inside the window.
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    note('menu bar', 'native menu bar removed; actions are in the rail menu');
  }

  // The renderer talks to the host over loopback HTTP; there is no preload bridge,
  // so registering the same channels on `ipcMain` only produced handlers that could
  // never run. The remote gateway is a host-level controller instead.
  note('creating window', `rendererSandbox=${sandboxPolicy.enabled}`);
  ctx.window = createWindow(ctx);
  note('window created');
  scheduleUpdateCheck(ctx.window, { hiddenWindow, note });
  // The tray is opt-in.
  //
  // Creating it is a native call, so a failure inside it cannot be caught by the
  // try/catch below — the process dies with no log line, which is exactly the
  // symptom we were chasing. It is also a convenience the window does not need, so
  // it stays off unless asked for with LOOMA_TRAY=1.
  if (process.env['LOOMA_TRAY'] === '1') {
    try {
      ctx.tray = trayFor({
        iconPath: trayIconPath({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appPath: app.getAppPath(),
        }),
        onOpen: () => { ctx?.window?.show(); },
        onQuit: () => { app.quit(); },
      });
      note('tray created');
    } catch (e) {
      note('tray failed', e instanceof Error ? e.message : String(e));
      ctx.tray = null;
    }
  } else {
    note('tray skipped', 'set LOOMA_TRAY=1 to enable');
    ctx.tray = null;
  }

  app.on('second-instance', () => {
    ctx?.window?.show();
    ctx?.window?.focus();
  });

  app.on('activate', () => {
    if (ctx && BrowserWindow.getAllWindows().length === 0) ctx.window = createWindow(ctx);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    try {
      ctx?.host.save();
    } catch {
      // A failed save must not block shutdown; the app already persists per mutation.
    }
  });

  app.on('will-quit', () => {
    void ctx?.gateway?.stop();
    void ctx?.server.stop();
    ctx?.host.close();
    releaseDesktopInstanceLock();
  });
}

void bootstrap();
