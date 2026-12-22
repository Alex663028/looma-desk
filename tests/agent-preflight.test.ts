import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  splitPath, locateCommand, resolveCommand, npmGlobalCandidates, nodeInstallCandidates,
  joinFor, pathSeparatorFor,
} from '../src/core/agents/binary-locator.ts';
import {
  preflight, canProceed, blockers, summarize, probeFrom, majorOf, isNewer,
} from '../src/core/agents/preflight.ts';
import { PackageLock, LockTimeoutError } from '../src/core/agents/package-lock.ts';
import { AgentInstaller, ProcessRunner, type CommandRunner } from '../src/core/agents/agent-installer.ts';
import type { AgentPackage } from '../src/core/agents/catalog.ts';

// --- platform-aware path handling -------------------------------------------

test('locator: joining follows the target platform, not the host', () => {
  assert.equal(joinFor('win32', 'C:\\a', 'b'), 'C:\\a\\b');
  assert.equal(joinFor('linux', '/a', 'b'), '/a/b');
});

test('locator: the PATH separator follows the target platform', () => {
  assert.equal(pathSeparatorFor('win32'), ';');
  assert.equal(pathSeparatorFor('linux'), ':');
});

test('locator: PATH splitting drops empty entries', () => {
  assert.deepEqual(splitPath('/usr/bin:/bin', ':'), ['/usr/bin', '/bin']);
  assert.deepEqual(splitPath('/usr/bin::/bin:', ':'), ['/usr/bin', '/bin']);
  assert.deepEqual(splitPath('C:\\a;C:\\b', ';'), ['C:\\a', 'C:\\b']);
  assert.deepEqual(splitPath(''), []);
  assert.deepEqual(splitPath('   '), []);
});

test('locator: npm global directories follow the platform layout', () => {
  const win = npmGlobalCandidates('win32', { APPDATA: 'C:\\Users\\x\\AppData\\Roaming' });
  assert.deepEqual(win, ['C:\\Users\\x\\AppData\\Roaming\\npm']);
  assert.deepEqual(npmGlobalCandidates('win32', {}), []);

  const posix = npmGlobalCandidates('linux', { HOME: '/home/x' });
  assert.ok(posix.includes('/home/x/.local/bin'));
  assert.ok(posix.includes('/usr/local/bin'));

  const prefixed = npmGlobalCandidates('linux', { npm_config_prefix: '/opt/node' });
  assert.equal(prefixed[0], '/opt/node/bin');
});

// --- locating ----------------------------------------------------------------

function fakeFs(files: string[]) {
  // A Windows filesystem is case-insensitive, so the fixture must be too; otherwise
  // the test would fail on `.CMD` vs `.cmd` for reasons the real system never has.
  const set = new Set(files.map((f) => f.toLowerCase()));
  return {
    fileExists: (p: string) => set.has(p.toLowerCase()),
    isFile: (p: string) => set.has(p.toLowerCase()),
  };
}

test('locator: a command is found on PATH with the platform extension', () => {
  const fs = fakeFs(['C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd']);
  const found = locateCommand('claude', {
    platform: 'win32',
    extensions: ['.COM', '.EXE', '.BAT', '.CMD'],
    directories: ['C:\\Windows', 'C:\\Users\\x\\AppData\\Roaming\\npm'],
    ...fs,
  });
  assert.equal(found?.toLowerCase(), 'c:\\users\\x\\appdata\\roaming\\npm\\claude.cmd');
});

test('locator: an absolute path is used as given', () => {
  const fs = fakeFs(['C:\\tools\\agent.exe']);
  assert.equal(
    locateCommand('C:\\tools\\agent.exe', { platform: 'win32', extensions: ['.exe'], directories: [], ...fs }),
    'C:\\tools\\agent.exe',
  );
  assert.equal(
    locateCommand('C:\\tools\\missing.exe', { platform: 'win32', extensions: ['.exe'], directories: [], ...fs }),
    null,
  );
});

test('locator: a missing command returns null rather than guessing', () => {
  const fs = fakeFs([]);
  assert.equal(locateCommand('nope', { platform: 'win32', extensions: ['.EXE'], directories: ['C:\\x'], ...fs }), null);
  assert.equal(locateCommand('', { platform: 'win32', extensions: [], directories: ['C:\\x'], ...fs }), null);
});

test('locator: the report names every directory searched', () => {
  const report = resolveCommand('definitely-not-a-real-command-xyz', '/a:/b', 'linux', {});
  assert.equal(report.path, null);
  assert.ok(report.searched.includes('/a'));
  assert.ok(report.searched.includes('/b'));
  assert.ok(report.searched.includes('/usr/local/bin'), 'npm globals are searched too');
  assert.equal(report.outsidePath, false);
});

test('locator: a binary outside PATH is flagged, which is the whole point', () => {
  // Simulate the real failure: the tool is installed in the npm global directory but
  // the process PATH does not contain it. The filesystem is injected so this test does
  // not depend on what happens to be installed on the machine running it.
  const fs = fakeFs(['C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd']);
  const report = resolveCommand('claude', 'C:\\Windows', 'win32', {
    APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  }, [], fs);
  assert.equal(report.foundIn, 'extra');
  assert.equal(report.outsidePath, true, 'found only outside PATH is the signal that matters');
  assert.equal(report.path?.toLowerCase(), 'c:\\users\\x\\appdata\\roaming\\npm\\claude.cmd');
});

test('locator: a directory the person pointed at is searched first', () => {
  // A portable Node install on a drive root: not on PATH, but node.exe is there.
  const fs = fakeFs(['D:\\node.exe']);
  const report = resolveCommand(
    'node',
    'C:\\Windows',
    'win32',
    { PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    ['D:\\'],
    fs,
  );
  assert.equal(report.path?.toLowerCase(), 'd:\\node.exe');
  assert.equal(report.searched[0], 'D:\\', 'the person\'s directory comes first');
  // Found where the person said it was, so PATH was not needed.
  assert.deepEqual(report.searched, ['D:\\']);
});

test('locator: a directory that is not on PATH is searched before PATH', () => {
  // The filesystem is injected empty on purpose: on a real Linux host /usr/bin/node
  // usually exists, so the locator finds node on PATH and returns before ever
  // reaching the npm-global candidates — which made this test pass on Windows
  // (where /usr/bin does not exist) and fail on Linux.
  const report = resolveCommand(
    'node',
    '/usr/bin',
    'linux',
    {},
    ['/opt/node/bin'],
    fakeFs([]),
  );
  assert.equal(report.searched[0], '/opt/node/bin');
  assert.ok(report.searched.includes('/usr/bin'));
  assert.ok(report.searched.includes('/usr/local/bin'), 'npm globals are still searched');
});

test('locator: empty extra directories are ignored', () => {
  // Injected empty filesystem, as above: the result must not depend on whether
  // this host happens to have a node in /usr/bin or /usr/local/bin.
  const report = resolveCommand('node', '/usr/bin', 'linux', {}, ['', '  '], fakeFs([]));
  assert.equal(report.searched[0], '/usr/bin');
  assert.equal(report.outsidePath, false);
});

test('locator: the foundIn marker separates the person dirs from PATH and npm globals', () => {
  // Injected filesystem: own dir first, then PATH, then the derived candidates. The
  // previous version built a real temporary tree and skipped on Windows, so the one
  // test for this distinction never ran on the platform the app ships to.
  const fs = fakeFs([
    'C:\\own\\node.exe',
    'C:\\path\\claude.cmd',
    'C:\\Users\\x\\AppData\\Roaming\\npm\\onlyglobal.cmd',
  ]);
  const env = {
    APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };

  const own = resolveCommand('node', 'C:\\path', 'win32', env, ['C:\\own'], fs);
  assert.equal(own.foundIn, 'own');
  assert.equal(own.outsidePath, false, 'a directory the person chose is not "outside PATH"');
  assert.equal(own.searched[0], 'C:\\own');

  const onPath = resolveCommand('claude', 'C:\\path', 'win32', env, [], fs);
  assert.equal(onPath.foundIn, 'path');
  assert.equal(onPath.outsidePath, false);

  // PATH misses it, the derived candidate finds it — the "installed but not on PATH" signal.
  const missed = resolveCommand('onlyglobal', 'C:\\path', 'win32', env, [], fs);
  assert.equal(missed.foundIn, 'extra');
  assert.equal(missed.outsidePath, true, 'found only outside PATH is the signal that matters');
});

test('locator: node install candidates are platform-aware', () => {
  // POSIX places are derived from the layout, not the host.
  const posix = nodeInstallCandidates('linux', { HOME: '/home/x' });
  assert.ok(posix.includes('/usr/local/bin'));
  assert.ok(posix.includes('/usr/bin'));
  const win = nodeInstallCandidates('win32', {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
  });
  assert.ok(win.includes('C:\\Program Files\\nodejs'));
  assert.ok(win.includes('C:\\Program Files (x86)\\nodejs'));
  assert.ok(win.includes('C:\\Users\\x\\AppData\\Local\\Programs\\nodejs'));
  // Drive roots are probed for a portable install; none exist on the test machine.
  assert.ok(win.every((dir) => dir.length > 0));
});

// --- preflight ---------------------------------------------------------------

const okProbe = (version: string) => ({ found: true, version, output: version });

test('preflight: a healthy toolchain passes', () => {
  const checks = preflight({ platform: 'linux', node: okProbe('20.11.0'), npm: okProbe('10.2.0') });
  assert.equal(canProceed(checks), true);
  assert.equal(blockers(checks).length, 0);
  assert.match(summarize(checks), /通过/);
});

test('preflight: missing node blocks with an actionable message', () => {
  const checks = preflight({
    platform: 'linux',
    node: { found: false, version: null, output: '' },
    npm: okProbe('10.0.0'),
  });
  assert.equal(canProceed(checks), false);
  const node = blockers(checks)[0];
  assert.match(node!.title, /Node/);
  assert.match(node!.detail, /安装/);
});

test('preflight: an old node blocks and names the requirement', () => {
  const checks = preflight({
    platform: 'linux', node: okProbe('16.20.0'), npm: okProbe('9.0.0'), minimumNodeMajor: 18,
  });
  assert.equal(canProceed(checks), false);
  assert.match(blockers(checks)[0]!.title, /过低/);
});

test('preflight: an exact Node floor blocks across minor versions', () => {
  // 24.14 passes a major-only check but not a package declaring >=24.15.0.
  const checks = preflight({
    platform: 'linux', node: okProbe('24.14.0'), npm: okProbe('11.0.0'), minimumNodeVersion: '24.15.0',
  });
  assert.equal(canProceed(checks), false);
  assert.match(blockers(checks)[0]!.detail, /24\.15\.0/);

  const older = preflight({
    platform: 'linux', node: okProbe('19.9.0'), npm: okProbe('10.0.0'), minimumNodeVersion: '20.6.0',
  });
  assert.equal(canProceed(older), false);
  const newer = preflight({
    platform: 'linux', node: okProbe('20.11.0'), npm: okProbe('10.0.0'), minimumNodeVersion: '20.6.0',
  });
  assert.equal(canProceed(newer), true, '20.11 is newer than 20.6, even though 11 > 6 numerically');
});

test('preflight: a package floor does not lower the generic Node floor', () => {
  // Codex declares Node >=16, but the installers themselves need 18. Passing the
  // package floor must not let a Node 16 machine through the generic check.
  const checks = preflight({
    platform: 'linux', node: okProbe('16.20.0'), npm: okProbe('9.0.0'),
    minimumNodeMajor: 18, minimumNodeVersion: '16.0.0',
  });
  assert.equal(canProceed(checks), false);
  assert.match(blockers(checks)[0]!.detail, /18/);
});

test('preflight: missing npm blocks', () => {
  const checks = preflight({
    platform: 'linux',
    node: okProbe('20.0.0'),
    npm: { found: false, version: null, output: '' },
  });
  assert.equal(canProceed(checks), false);
  assert.ok(blockers(checks).some((c) => /npm/.test(c.title)));
});

test('preflight: unparseable version warns but does not block', () => {
  const checks = preflight({
    platform: 'linux',
    node: { found: true, version: null, output: 'weird output' },
    npm: okProbe('10.0.0'),
  });
  assert.equal(canProceed(checks), true, 'a warning must not block a working setup');
  assert.ok(checks.some((c) => c.id === 'node' && c.outcome === 'warn'));
});

test('preflight: windows adds a note about the global directory', () => {
  const checks = preflight({ platform: 'win32', node: okProbe('20.0.0'), npm: okProbe('10.0.0') });
  assert.ok(checks.some((c) => c.id === 'platform' && c.outcome === 'warn'));
  assert.equal(canProceed(checks), true);
});

test('preflight: probes parse the usual version output', () => {
  assert.equal(probeFrom(0, 'v20.11.0\n', '').version, '20.11.0');
  assert.equal(probeFrom(1, '', 'npm: not found').found, false);
  assert.equal(probeFrom(0, '', '').found, true, 'a zero exit means present even with no output');
});

test('preflight: version helpers tolerate garbage', () => {
  assert.equal(majorOf('20.11.0'), 20);
  assert.equal(majorOf(null), null);
  assert.equal(majorOf('abc'), null);
  assert.equal(isNewer('2.0.0', '1.0.0'), true);
  assert.equal(isNewer('1.0.0', '1.0.0'), false);
  assert.equal(isNewer(null, '1.0.0'), false);
  assert.equal(isNewer('garbage', '1.0.0'), false);
});

// --- package lock ------------------------------------------------------------

test('lock: work inside the lock runs and releases', async () => {
  const lock = new PackageLock();
  const result = await lock.run('a', 'install', () => Promise.resolve(42));
  assert.equal(result, 42);
  assert.equal(lock.isLocked('a'), false);
});

test('lock: a second operation waits instead of running concurrently', async () => {
  const lock = new PackageLock();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  const first = lock.run('a', 'install', async () => {
    order.push('first-start');
    await gate;
    order.push('first-end');
  });
  const second = lock.run('a', 'remove', async () => {
    order.push('second');
  });

  await Promise.resolve();
  assert.deepEqual(order, ['first-start'], 'the second must not have started');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second']);
});

test('lock: different packages do not block each other', async () => {
  const lock = new PackageLock();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  const a = lock.run('a', 'install', async () => { await gate; });
  const b = await lock.run('b', 'install', () => Promise.resolve('b done'));
  assert.equal(b, 'b done', 'a different key runs immediately');
  release();
  await a;
});

test('lock: a failing operation still releases the lock', async () => {
  const lock = new PackageLock();
  await assert.rejects(
    () => lock.run('a', 'install', () => Promise.reject(new Error('boom'))),
    /boom/,
  );
  assert.equal(lock.isLocked('a'), false, 'a leaked lock would make the package uninstallable');
  assert.equal(await lock.run('a', 'install', () => Promise.resolve('ok')), 'ok');
});

test('lock: a queued caller times out with a message that names the package', async () => {
  const lock = new PackageLock({ timeoutMs: 20 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  const held = lock.run('a', 'install', async () => { await gate; });
  await assert.rejects(
    () => lock.run('a', 'remove', () => Promise.resolve()),
    (error: unknown) => error instanceof LockTimeoutError && /正在被另一个操作占用/.test(error.message),
  );
  release();
  await held;
});

test('lock: the holder is reported for diagnostics', async () => {
  const lock = new PackageLock();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = lock.run('a', 'install', async () => { await gate; });
  await Promise.resolve();
  assert.equal(lock.holder('a'), 'install');
  release();
  await held;
  assert.equal(lock.holder('a'), null);
});

test('lock: a waiting caller still times out when nothing else keeps the process alive', () => {
  // Regression: the wait timer used to be unref()'d, so a queued caller had no
  // referenced handle of its own. Node could then drain the event loop and exit
  // before the timer fired, and the caller never saw LockTimeoutError. Run the
  // scenario in a child process because the test runner itself keeps handles open.
  const root = resolve(import.meta.dirname, '..');
  const script = [
    "import { PackageLock } from './src/core/agents/package-lock.ts';",
    "const lock = new PackageLock({ timeoutMs: 50 });",
    "void lock.run('a', 'install', () => new Promise(() => {}));",
    "try {",
    "  await lock.run('a', 'remove', () => Promise.resolve());",
    "  console.log('NO_TIMEOUT');",
    "} catch (error) {",
    "  console.log('TIMEOUT:' + error.name);",
    "}",
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /TIMEOUT:LockTimeoutError/);
});

// --- installer integration ---------------------------------------------------

function pkg(overrides: Partial<AgentPackage> = {}): AgentPackage {
  return {
    id: 'test', name: 'Test', publisher: 'p', description: 'd', kind: 'npm',
    packageName: 'test-cli', binary: 'test-cli', versionArgs: ['--version'],
    license: 'MIT', homepage: null, verified: true, notes: null, ...overrides,
  };
}

function recordingRunner(
  handler: (command: string, args: string[]) => { code: number; stdout?: string; stderr?: string; notFound?: boolean },
): CommandRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      const r = handler(command, args);
      return Promise.resolve({
        code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '',
        notFound: r.notFound ?? false,
      });
    },
  };
}

test('installer: a missing toolchain blocks before any install command runs', async () => {
  const runner = recordingRunner((command) => {
    if (command === 'node' || command === 'npm') return { code: 1, stderr: 'not found', notFound: true };
    return { code: 0 };
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /Node/);
  assert.ok(!runner.calls.some((c) => c.startsWith('npm install')), 'the install must not have run');
});

test('installer: checkEnvironment reports each tool', async () => {
  const runner = recordingRunner((command) => ({
    code: 0, stdout: command === 'node' ? '20.0.0' : '10.0.0',
  }));
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const checks = await installer.checkEnvironment();
  assert.ok(checks.some((c) => c.id === 'node' && c.outcome === 'ok'));
  assert.ok(checks.some((c) => c.id === 'npm' && c.outcome === 'ok'));
});

test('installer: a successful install reports the version it found', async () => {
  const runner = recordingRunner((command) => {
    if (command === 'node') return { code: 0, stdout: '20.0.0' };
    if (command === 'npm' && command === 'npm') return { code: 0, stdout: '10.0.0' };
    return { code: 0, stdout: '1.2.3' };
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux', env: {} });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.version, '1.2.3');
  assert.equal(outcome.command, 'npm install --global test-cli');
});

test('runner: a .cmd shim runs through cmd.exe, spaces included', { skip: process.platform !== 'win32' }, async () => {
  // execFile cannot spawn a .cmd directly (EINVAL), so the runner routes it
  // through cmd.exe. A path with spaces must survive that hop: cmd /s /c
  // strips one quote layer, so a single pair would split the path again.
  const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'looma-cmd-'));
  const spaced = join(dir, 'with space');
  mkdirSync(spaced, { recursive: true });
  const shim = join(spaced, 'echo.cmd');
  writeFileSync(shim, '@echo off\necho SHIM-OK\n', 'utf8');

  const runner = new ProcessRunner({ platform: 'win32', env: { ...process.env } });
  const result = await runner.run(shim, []);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.code, 0, `expected the shim to run, got: ${result.stderr}`);
  assert.match(result.stdout, /SHIM-OK/);
});

test('runner: an argument containing spaces is not split by cmd.exe', { skip: process.platform !== 'win32' }, async () => {
  // The quoting is ours, so every argument is individually quoted. Without it a
  // real npm flag like --prefix=C:\Users\Me\AppData\Roaming\npm would be split at
  // the space, and npm would install somewhere else or fail outright. %~1 echoes
  // the argument exactly as cmd received it, which is the assertion that matters.
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'looma-cmd-'));
  const shim = join(dir, 'echo.cmd');
  writeFileSync(shim, '@echo off\necho [%~1]\necho [%~2]\n', 'utf8');

  const runner = new ProcessRunner({ platform: 'win32', env: { ...process.env } });
  const result = await runner.run(shim, ['--prefix=C:\\Users\\Me\\AppData\\Roaming\\npm', '--cache=D:\\npm cache']);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.code, 0, `expected the shim to run, got: ${result.stderr}`);
  assert.match(result.stdout, /\[--prefix=C:\\Users\\Me\\AppData\\Roaming\\npm\]/, 'the spaced prefix arrives as one argument');
  assert.match(result.stdout, /\[--cache=D:\\npm cache\]/, 'a spaced cache directory is not split');
});

test('runner: an argument containing a double quote is refused, not run', { skip: process.platform !== 'win32' }, async () => {
  // cmd.exe re-parses the finished line inside our quotes, so a `"` can open a
  // second command (verified: it writes files and runs echo). No escaping scheme
  // holds for both %* shims and %~1 shims, so the runner refuses the argument and
  // never creates a process.
  const { mkdtempSync, writeFileSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'looma-cmd-'));
  const shim = join(dir, 'echo.cmd');
  writeFileSync(shim, '@echo off\necho [%~1]\n', 'utf8');
  const marker = join(dir, 'OWNED.txt');

  const runner = new ProcessRunner({ platform: 'win32', env: { ...process.env } });
  const result = await runner.run(shim, [`a" > "${marker}"`]);
  const ran = await runner.run(shim, ['say "hello"']);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(result.code, 1, 'a refused argument reports failure');
  assert.match(result.stderr, /拒绝执行/);
  assert.match(ran.stderr, /拒绝执行/);
  assert.equal(existsSync(marker), false, 'the redirect must not have run');
});

test('runner: an argument containing cmd metacharacters is refused', { skip: process.platform !== 'win32' }, async () => {
  // & | < > ^ % are the characters cmd acts on after quoting. A caret is included
  // because it escapes the next character once cmd reparses inside our quotes.
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'looma-cmd-'));
  const shim = join(dir, 'echo.cmd');
  writeFileSync(shim, '@echo off\necho [%~1]\n', 'utf8');

  const runner = new ProcessRunner({ platform: 'win32', env: { ...process.env } });
  for (const arg of ['a&b', 'a|b', 'a>b', 'a<b', 'a^b', 'a%PATH%']) {
    const result = await runner.run(shim, [arg]);
    assert.equal(result.code, 1, `${arg} refused`);
    assert.match(result.stderr, /拒绝执行/, `${arg} refused`);
  }
  // A legitimate path with a space and backslashes still runs: only quoting that
  // cmd would act on is rejected.
  const ok = await runner.run(shim, ['--prefix=C:\\Users\\Me\\App Data\\npm']);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /\[--prefix=C:\\Users\\Me\\App Data\\npm\]/);
});

test('installer: setExtraDirs re-points the auto-built runner without losing state', () => {
  const injectedEnv = { PATH: 'C:\\only\\this' };
  const installer = new AgentInstaller({ catalog: [pkg()], env: injectedEnv, platform: 'linux' });
  const catalogBefore = installer.catalog;
  const runnerBefore = installer.runner;
  installer.setExtraDirs(['D:\\']);
  assert.deepEqual(installer.extraDirs, ['D:\\'], 'the directories are recorded');
  assert.notEqual(installer.runner, runnerBefore, 'the auto-built runner is rebuilt');
  assert.ok(installer.runner instanceof ProcessRunner, 'from the new directories');
  assert.equal(installer.catalog, catalogBefore, 'the catalog survives');
  assert.equal(installer.platform, 'linux', 'the platform survives');
  assert.equal(installer.env, injectedEnv, 'the env survives');
  // The rebuilt runner must resolve through the installer's own env, or the new
  // directories would be searched with a fresh process.env and diverge from it.
  assert.equal((installer.runner as ProcessRunner).env, injectedEnv, 'the runner inherits the env');
  assert.equal((installer.runner as ProcessRunner).platform, 'linux', 'the runner inherits the platform');
});

test('installer: setExtraDirs never swaps away an injected runner', () => {
  const runner = recordingRunner(() => ({ code: 0, stdout: '1.2.3' }));
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const runnerBefore = installer.runner;
  installer.setExtraDirs(['D:\\']);
  assert.equal(installer.runner, runnerBefore, 'the caller keeps its own runner');
  assert.deepEqual(installer.extraDirs, ['D:\\'], 'but the directories are recorded');
});

test('installer: setExtraDirs forgets the detected manager', async () => {
  // The manager was detected against the old directories. Keeping the cache would
  // report a stale version and could run installs with a manager that no longer
  // resolves after the person re-pointed the search.
  const calls: string[] = [];
  const runner: CommandRunner = {
    run: (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      return Promise.resolve({
        code: 0, notFound: false,
        stdout: command === 'node' || command === 'npm' ? '10.0.0' : '1.2.3', stderr: '',
      });
    },
  };
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  await installer.manager();
  assert.ok(calls.some((c) => c === 'npm --version'), 'the manager is probed');
  installer.setExtraDirs(['D:\\']);
  const again = await installer.manager();
  assert.ok(calls.filter((c) => c === 'npm --version').length >= 2, 'the cache was dropped, so it is probed again');
  assert.equal(again.manager?.id, 'npm', 'and answers from the new directories');
});
