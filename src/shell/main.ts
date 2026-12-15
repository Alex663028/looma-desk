// Electron main process. Owns the window, the local UI server and the optional
// TLS remote gateway. All domain logic lives in AppHost; this file is wiring only.
// The main process is compiled to CommonJS (see tsconfig.electron.json), which is
// the loader Electron fully supports for process APIs. Under CommonJS the API comes
// from the plain `electron` specifier; the `electron/main` subpath is ESM-only.
import { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog, safeStorage, Notification } from 'electron';
import { dirname, join } from 'node:path';
import { mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { AppHost, type RemoteController } from '../host/app-host.ts';
import type { RoundEndedSummary } from '../core/conversation/group-engine.ts';
import { shouldNotify, formatRoundNotice } from '../core/notifications/policy.ts';
import { WebServer } from '../host/web-server.ts';
import { SecureGateway, buildPairingOffer } from '../host/secure-gateway.ts';
import { loadOrCreateTls } from '../host/tls-context.ts';
import { pairingQrSvg } from '../host/qr.ts';
import { generateIdentity, serializeIdentity, deserializeIdentity } from '../core/remote/device-identity.ts';
import { networkInterfaces } from 'node:os';
import { prepareStartup, reportFatal, alreadyRunningMessage } from './bootstrap-main.ts';
import { appendSmokeTraceLine } from './smoke-trace.ts';
import { generateLocalToken, TOKEN_FRAGMENT_KEY } from '../host/local-auth.ts';
import type { SecretsCodec } from '../core/models/credentials.ts';
import type { StartupLog } from './startup-log.ts';
import { isAllowedExternalUrl, isLocalAppUrl, safeNavigationDetail } from './navigation.ts';
import {
  decideSandboxRelaunch, mergeStartupNotices, resolveSandboxPolicy,
  resolveStartupSandbox, shouldRetryWithoutSandbox, writeSandboxMarkerFile,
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

/**
 * The live TLS gateway, owned by this module.
 *
 * It used to be created inside an `ipcMain` handler. The renderer has no preload
 * bridge and reaches the host over loopback HTTP, so those handlers could never run:
 * pressing "Enable remote access" in the packaged app answered "run with --remote"
 * and the phone companion was unavailable in the shipped application. The host's
 * `RemoteController` is the same interface the headless server implements.
 */
let gateway: SecureGateway | null = null;

/**
 * Dedicated evidence left only after a sandbox-specific startup failure. Unlike
 * the boot marker, this changes security policy: later launches stay unsandboxed
 * until it is removed or LOOMA_RENDERER_SANDBOX=1 explicitly overrides it.
 */
const SANDBOX_MARKER = 'renderer-sandbox-unavailable';

/** Diagnostic only: its presence never changes the sandbox policy. */
const BOOT_MARKER = 'startup-in-progress';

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

/**
 * Seals credentials with the OS keystore (DPAPI on Windows, Keychain on macOS).
 *
 * This is the one backend that is actually stronger than a key file, because the
 * key is held by the platform for this user and this app rather than sitting next
 * to the ciphertext. It is offered through the same `SecretsCodec` shape the
 * headless run uses, so the store does not know which is in play.
 *
 * `isEncryptionAvailable()` is checked per call, not once: a Linux session without a
 * keyring reports false after the app is ready, and sealing there would throw. When
 * it is false the codec reports that it cannot seal, and the store keeps the key in
 * memory for the session instead of writing a blob nothing can open — the credential
 * card then says "this session only", which is true.
 */
function osKeyCodec(): SecretsCodec {
  return {
    available: () => safeStorage.isEncryptionAvailable(),
    seal(plain: string): string | null {
      // Null, never an empty string: an empty sealed value reads back as "no
      // credential" on the next launch and would silently drop the key.
      if (!safeStorage.isEncryptionAvailable()) return null;
      return `os.${safeStorage.encryptString(plain).toString('base64url')}`;
    },
    open(sealed: string): string | null {
      if (!sealed.startsWith('os.')) return null;
      if (!safeStorage.isEncryptionAvailable()) return null;
      try {
        return safeStorage.decryptString(Buffer.from(sealed.slice(3), 'base64url'));
      } catch {
        // A profile moved to another machine cannot decrypt: re-entry, not a crash.
        return null;
      }
    },
  };
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

/**
 * Announces a finished round when the window cannot already show it.
 *
 * The policy is pure and tested; this function only supplies the live facts the
 * policy can't know (OS support, focus, visibility) and the click behaviour.
 */
function notifyRound(summary: RoundEndedSummary): void {
  const win = ctx?.window ?? null;
  const payload = {
    groupTitle: summary.groupTitle,
    reason: summary.reason,
    detail: summary.detail,
    lastReply: summary.lastReply,
  };
  const state = {
    // Smoke runs are unattended evidence collection, not a person waiting.
    enabled: process.env['LOOMA_NOTIFY'] !== '0' && process.env['LOOMA_SMOKE'] !== '1' && !hiddenWindow,
    supported: Notification.isSupported(),
    windowVisible: win !== null && win.isVisible() && !win.isMinimized(),
    windowFocused: win !== null && win.isFocused(),
  };
  if (!shouldNotify(state, payload)) return;

  const notice = formatRoundNotice(payload);
  const notification = new Notification({ title: notice.title, body: notice.body });
  notification.on('click', () => {
    const current = ctx?.window;
    if (!current || current.isDestroyed()) {
      if (ctx) ctx.window = createWindow(ctx);
      return;
    }
    if (current.isMinimized()) current.restore();
    current.show();
    current.focus();
  });
  notification.show();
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
    notify: (summary) => notifyRound(summary),
  });
  host.restore();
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
      const decision = decideSandboxRelaunch({ eligible, recorded: recordSandboxUnavailable(reason) });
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

/** Directory that survives a crash: the data folder, or beside the executable. */
function durableDir(): string {
  try {
    const dir = app.getPath('userData');
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return dirname(process.execPath);
  }
}

function bootMarkerPath(): string {
  return join(durableDir(), BOOT_MARKER);
}

function readTextIfPresent(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

function clearBootMarker(): void {
  try {
    if (existsSync(bootMarkerPath())) unlinkSync(bootMarkerPath());
  } catch { /* a read-only folder only disables diagnostics, not startup */ }
}

function markBooting(): void {
  try {
    writeFileSync(bootMarkerPath(), new Date().toISOString(), 'utf8');
  } catch { /* a read-only folder only disables the diagnostic marker */ }
}

/** Where the marker lives: beside the executable, or in the data folder. */
function sandboxMarkerPath(): string {
  try {
    return join(app.getPath('userData'), SANDBOX_MARKER);
  } catch {
    return join(dirname(process.execPath), SANDBOX_MARKER);
  }
}

/** Writes the marker atomically; the policy module owns the file format. */
function writeSandboxMarker(reason: string): void {
  writeSandboxMarkerFile(sandboxMarkerPath(), reason, new Date().toISOString());
}

/**
 * Records a proven sandbox startup failure, and reports whether the evidence is on disk.
 *
 * The return value is the point. A caller that relaunches regardless of it produces a
 * machine that restarts forever without ever learning anything: no marker, so the next
 * launch enables the sandbox, hits the same crash, and relaunches again. Swallowing the
 * failure here would hide that loop; refusing to relaunch turns it into one visible error.
 */
function recordSandboxUnavailable(reason: string): boolean {
  try {
    writeSandboxMarker(reason);
    note('renderer sandbox', `recorded as unavailable: ${reason}`);
    return true;
  } catch (e) {
    note('renderer sandbox', `could not record: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * Dates a marker left by an older build. Returns whether the date is now on disk.
 *
 * The policy honours an undated marker once so an upgrade does not re-break a working
 * machine, but honouring it *without* dating it would be permanent: the relaunch path
 * that writes markers cannot run while the sandbox is already off, so nothing would
 * ever add the `Recorded:` line the TTL reads. Dating it now starts the clock.
 *
 * The return value matters: if the write fails (the data folder became read-only), the
 * marker would stay undated and be trusted again on every launch — the same unbounded
 * downgrade, just reached through a different door. The caller retries the sandbox
 * instead, which is a few seconds of risk against an indefinite one.
 */
function stampSandboxMarker(reason: string): boolean {
  try {
    writeSandboxMarker(reason);
    note('renderer sandbox', 'undated marker dated; the retry window now applies');
    return true;
  } catch (e) {
    note('renderer sandbox', `could not date the marker: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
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

function trayIconPath(): string | null {
  // The packaged app carries the icon beside its resources; in development it comes
  // from build/.
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'icon.png')]
    : [join(app.getAppPath(), 'build', 'icon.png')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function trayFor(context: AppContext): Tray {
  // An invisible tray is worse than no tray: it hides the app with no way back. Use
  // the real icon, and if it is missing let the caller skip the tray entirely.
  const iconPath = trayIconPath();
  if (!iconPath) throw new Error('no tray icon available');
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) throw new Error(`tray icon could not be read: ${iconPath}`);
  // 16px renders crisply in the Windows notification area.
  const tray = new Tray(image.resize({ width: 16, height: 16 }));
  tray.setToolTip('Looma Desk');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Looma Desk', click: () => { context.window?.show(); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { app.quit(); } },
  ]));
  tray.on('click', () => { context.window?.show(); });
  return tray;
}

/**
 * The remote gateway as a host-level controller.
 *
 * Mirrors `serve.ts`: generate or reuse an Ed25519 identity, mint a self-signed TLS
 * context, then start the gateway on first use. Port 4311 is the documented one; if
 * something else owns it the gateway falls back to an ephemeral port and reports the
 * URL it actually bound, rather than failing with no way forward.
 */
function remoteControllerFor(context: AppContext): RemoteController {
  const dataDir = userData();
  const tlsDir = join(dataDir, 'tls');
  const identityPath = join(tlsDir, 'device-identity.json');

  async function ensureGateway(): Promise<SecureGateway> {
    if (gateway) return gateway;
    mkdirSync(tlsDir, { recursive: true });
    const identity = existsSync(identityPath)
      ? deserializeIdentity(readFileSync(identityPath, 'utf8'))
      : generateIdentity();
    if (!existsSync(identityPath)) {
      // The private key is what a paired phone pins. Keep it out of other users'
      // reach on POSIX; on Windows the profile ACL is the boundary.
      writeFileSync(identityPath, serializeIdentity(identity), { encoding: 'utf8', mode: 0o600 });
    }
    const tls = await loadOrCreateTls({ dir: tlsDir, extraNames: lanAddresses() });
    const startOn = async (port: number): Promise<SecureGateway> => {
      const g = new SecureGateway(context.host, context.host.remote, identity, {
        host: '0.0.0.0',
        port,
        tls: { cert: tls.cert, key: tls.key },
        staticDir: context.staticDir,
      });
      context.host.beginPairing();
      await g.start();
      return g;
    };
    let started: SecureGateway;
    try {
      started = await startOn(4311);
    } catch (e) {
      note('remote gateway 4311 unavailable', e instanceof Error ? e.message : String(e));
      started = await startOn(0);
    }
    gateway = started;
    context.gateway = started;
    trace(`remote gateway listening on ${started.status().port}`);
    return started;
  }

  const lanUrl = (g: SecureGateway): string => {
    const lan = lanAddresses()[0] ?? '127.0.0.1';
    return `https://${lan}:${g.status().port}`;
  };

  return {
    async start() {
      const g = await ensureGateway();
      const fingerprint = existsSync(join(tlsDir, 'gateway.json'))
        ? (JSON.parse(readFileSync(join(tlsDir, 'gateway.json'), 'utf8')) as { fingerprint: string }).fingerprint
        : '';
      return {
        url: lanUrl(g),
        fingerprint: g.publicIdentity().fingerprint,
        certFingerprint: fingerprint,
      };
    },
    async pairingQr() {
      // Asking for a code is itself a request to be reachable: start on demand so
      // the command palette and the pane behave the same way.
      const g = await ensureGateway();
      const challenge = context.host.beginPairing();
      if (!challenge) return { svg: null, code: null };
      const offer = buildPairingOffer({
        url: lanUrl(g),
        fingerprint: g.publicIdentity().fingerprint,
        serverKey: g.publicIdentity().publicKey,
        code: challenge.code,
        expiresAt: challenge.expiresAt,
      });
      return {
        svg: pairingQrSvg(offer, { moduleSize: 6 }),
        code: challenge.code,
        url: lanUrl(g),
        fingerprint: g.publicIdentity().fingerprint,
      };
    },
    async stop() {
      if (gateway) {
        await gateway.disable();
        gateway = null;
        context.gateway = null;
      }
    },
  };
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
      stamp: stampSandboxMarker,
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

  // One instance only: two processes writing the same SQLite file is a data hazard.
  // A lock failure must never be fatal: refusing to start is worse than a second
  // window, and on some machines the lock cannot be created at all.
  note('requesting instance lock');
  let haveLock = true;
  try {
    haveLock = app.requestSingleInstanceLock();
  } catch (e) {
    note('instance-lock threw', e instanceof Error ? e.message : String(e));
    haveLock = true;
  }
  if (!smoke && !hiddenWindow && !haveLock) {
    // Another copy owns the app. Previously this quit silently, which reads as
    // "the shortcut does nothing".
    note('single-instance lock refused');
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
    app.exit(0);
    return;
  }

  // The renderer talks to the host over loopback HTTP; there is no preload bridge,
  // so registering the same channels on `ipcMain` only produced handlers that could
  // never run. The remote gateway is a host-level controller instead.
  note('creating window', `rendererSandbox=${sandboxPolicy.enabled}`);
  ctx.window = createWindow(ctx);
  note('window created');
  // The tray is opt-in.
  //
  // Creating it is a native call, so a failure inside it cannot be caught by the
  // try/catch below — the process dies with no log line, which is exactly the
  // symptom we were chasing. It is also a convenience the window does not need, so
  // it stays off unless asked for with LOOMA_TRAY=1.
  if (process.env['LOOMA_TRAY'] === '1') {
    try {
      ctx.tray = trayFor(ctx);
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
  });
}

void bootstrap();
