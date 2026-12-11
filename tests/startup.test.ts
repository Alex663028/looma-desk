import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isWritable, chooseLogLocation, StartupLog, chooseUserDataDir, describeLog, STARTUP_LOG_NAME,
} from '../src/shell/startup-log.ts';
import {
  prepareStartup, reportFatal, alreadyRunningMessage, logCandidates, type StartupHost,
} from '../src/shell/bootstrap-main.ts';
import { appendSmokeTraceLine } from '../src/shell/smoke-trace.ts';
import { TOKEN_FRAGMENT_KEY } from '../src/contracts/ipc.ts';

function temp(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-startup-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A path that cannot be created: a file used as a directory. */
function blockedPath(): { path: string; cleanup: () => void } {
  const { dir, cleanup } = temp();
  const file = join(dir, 'not-a-dir');
  writeFileSync(file, 'x', 'utf8');
  return { path: join(file, 'nested'), cleanup };
}

function fakeHost(overrides: Partial<StartupHost> = {}): StartupHost & { errors: string[]; userDataSetTo: string | null } {
  const errors: string[] = [];
  const host = {
    userDataPath: overrides.userDataPath ?? join(tmpdir(), `looma-ud-${Date.now()}`),
    exeDir: overrides.exeDir ?? mkdtempSync(join(tmpdir(), 'looma-exe-')),
    tempDir: overrides.tempDir ?? tmpdir(),
    localAppDataDir: overrides.localAppDataDir ?? mkdtempSync(join(tmpdir(), 'looma-lad-')),
    isPackaged: overrides.isPackaged ?? true,
    userDataSetTo: null as string | null,
    errors,
    setUserDataPath(path: string): void { host.userDataSetTo = path; },
    showError(_title: string, message: string): void { errors.push(message); },
  };
  return host;
}

test('startup: writability probe tells the truth', () => {
  const { dir, cleanup } = temp();
  assert.equal(isWritable(dir), true);
  assert.equal(isWritable(join(dir, 'deep', 'nested')), true, 'creates missing directories');
  const bad = blockedPath();
  assert.equal(isWritable(bad.path), false, 'a file cannot be used as a directory');
  bad.cleanup();
  cleanup();
});

test('startup: the log falls back to a writable directory and says why', () => {
  const bad = blockedPath();
  const { dir, cleanup } = temp();
  const location = chooseLogLocation([
    { dir: bad.path, reason: 'app user-data directory' },
    { dir, reason: 'directory containing the executable' },
  ]);
  assert.equal(location.dir, dir);
  assert.equal(location.reason, 'directory containing the executable');
  assert.ok(location.path.endsWith(STARTUP_LOG_NAME));
  bad.cleanup();
  cleanup();
});

test('startup: when nothing is writable the temp directory is used', () => {
  const bad = blockedPath();
  const location = chooseLogLocation([{ dir: bad.path, reason: 'primary' }]);
  assert.match(location.reason, /fallback/);
  assert.ok(existsSync(location.dir), 'fallback directory was created');
  bad.cleanup();
});

test('startup: the log records steps and can be read back', () => {
  const { dir, cleanup } = temp();
  const location = chooseLogLocation([{ dir, reason: 'test' }]);
  const log = new StartupLog(location);
  log.note('step-one');
  log.note('step-two', 'detail');

  const text = readFileSync(location.path, 'utf8');
  assert.match(text, /Looma Desk startup log/);
  assert.match(text, /step-one/);
  assert.match(text, /step-two\s+detail/);
  assert.match(log.tail(1), /step-two/);
  assert.match(describeLog(location), /Startup log:/);
  cleanup();
});

test('startup: every line written to the log is redacted, whatever the call site', () => {
  // The token rides in the URL fragment, and the app logs URLs from several places:
  // `did-finish-load`, `did-fail-load`, and the `loadURL` rejection message, which
  // Electron builds as `... loading 'http://127.0.0.1:PORT/#looma-token=…'`. Redacting
  // per call site left the next one to be added able to leak it, so the strip happens
  // in the one function that touches the file. This test asserts the property, not a
  // particular caller.
  const { dir, cleanup } = temp();
  const location = chooseLogLocation([{ dir, reason: 'test' }]);
  const log = new StartupLog(location);
  const token = 'SECRET-TOKEN-abc123';

  const page = `http://127.0.0.1:4311/#${TOKEN_FRAGMENT_KEY}=${token}`;
  log.note('did-finish-load', page);
  log.note('did-fail-load', `-6 ERR_FILE_NOT_FOUND ${page}`);
  log.note('loadURL failed', `ERR_FAILED (-2) loading '${page}'`);

  const text = readFileSync(location.path, 'utf8');
  assert.equal(text.includes(token), false, 'no log line may carry the token');
  assert.equal(log.tail(3).includes(token), false, 'the in-memory copy is used in dialogs too');
  assert.match(text, /#looma-token=redacted/, 'the line still says which page was involved');
  assert.match(text, /did-fail-load/, 'the failing step survives redaction');
  assert.match(text, /ERR_FAILED/, 'the reason survives redaction');
  cleanup();
});

test('startup: the smoke report strips the token too, so no sink depends on its caller', () => {
  // `startup.log` was made structural first; the smoke report was the second file a URL
  // could reach and still relied on every call site remembering. The current call prints
  // the tokenless URL, with the tokenised one defined on the next line — a one-line edit
  // away from a leak. The sink now defends itself, and this asserts that directly.
  const { dir, cleanup } = temp();
  const path = join(dir, 'smoke-report.txt');
  const token = 'SECRET-TOKEN-abc123';
  const page = `http://127.0.0.1:4311/#${TOKEN_FRAGMENT_KEY}=${token}`;

  appendSmokeTraceLine(path, `startServices: ui at ${page}`);
  appendSmokeTraceLine(path, `loadURL failed ERR_FAILED (-2) loading '${page}'`);
  appendSmokeTraceLine(undefined, 'ignored: no report path');
  appendSmokeTraceLine(join(dir, 'missing-dir', 'nested', 'report.txt'), 'a write failure is swallowed');

  const text = readFileSync(path, 'utf8');
  assert.equal(text.includes(token), false, 'the smoke report must not carry the token');
  assert.match(text, /#looma-token=redacted/);
  assert.match(text, /startServices: ui at/);
  assert.equal(existsSync(join(dir, 'missing-dir')), false, 'a failed trace creates nothing');
  cleanup();
});

test('startup: a writable user-data directory is used unchanged', () => {
  const { dir, cleanup } = temp();
  const decision = chooseUserDataDir(dir, [join(dir, 'alt')]);
  assert.equal(decision.fallbackUsed, false);
  assert.equal(decision.dir, dir);
  cleanup();
});

test('startup: an unwritable user-data directory is replaced and reported', () => {
  const bad = blockedPath();
  const { dir, cleanup } = temp();
  const host = fakeHost({ userDataPath: bad.path, exeDir: dir });

  const result = prepareStartup(host);
  assert.equal(result.userData.fallbackUsed, true);
  assert.ok(host.userDataSetTo, 'the app was pointed at the replacement');
  assert.ok(isWritable(host.userDataSetTo!), 'the replacement is writable');

  // The substitution must be reported to the person, but never through a modal
  // dialog: a blocked startup is indistinguishable from a crash.
  assert.equal(host.errors.length, 0, 'no blocking dialog');
  assert.ok(result.notice, 'a notice is produced');
  assert.match(result.notice!, /was not writable/);
  assert.match(result.notice!, /using/);

  assert.match(readFileSync(result.log.location.path, 'utf8'), /user-data/);

  bad.cleanup();
  cleanup();
});

test('startup: a healthy user-data directory produces no notice', () => {
  const { dir, cleanup } = temp();
  const host = fakeHost({ userDataPath: dir, exeDir: dir });
  const result = prepareStartup(host);
  assert.equal(result.userData.fallbackUsed, false);
  assert.equal(result.notice, null, 'nothing to tell the person');
  assert.equal(host.errors.length, 0);
  cleanup();
});

test('startup: a fatal error is logged and shown with the log location', () => {
  const { dir, cleanup } = temp();
  const host = fakeHost({ userDataPath: dir, exeDir: dir });
  const { log } = prepareStartup(host);
  host.errors.length = 0;

  reportFatal(host, log, new Error('boom happened'));
  assert.equal(host.errors.length, 1);
  assert.match(host.errors[0]!, /boom happened/);
  assert.match(host.errors[0]!, /Startup log:/);
  assert.match(host.errors[0]!, /Last steps:/);
  assert.match(readFileSync(log.location.path, 'utf8'), /FATAL/);
  cleanup();
});

test('startup: reportFatal survives a throwing dialog', () => {
  const { dir, cleanup } = temp();
  const host = fakeHost({ userDataPath: dir, exeDir: dir });
  host.showError = () => { throw new Error('no display'); };
  const { log } = prepareStartup(host);
  assert.doesNotThrow(() => reportFatal(host, log, new Error('original')));
  cleanup();
});

test('startup: the already-running message points somewhere useful', () => {
  const message = alreadyRunningMessage();
  assert.match(message, /already running/i);
  assert.match(message, /tray|Task Manager/i);
});

test('startup: log candidates are ordered and include the executable directory', () => {
  const host = fakeHost();
  const candidates = logCandidates(host);
  assert.equal(candidates[0]?.reason, 'app user-data directory');
  assert.ok(candidates.some((c) => c.reason === 'directory containing the executable'));
});
