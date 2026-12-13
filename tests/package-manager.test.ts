import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MANAGERS, findManager, fillPackage, planFor, detectManager,
} from '../src/core/agents/package-manager.ts';
import { parseVersion } from '../src/core/agents/catalog.ts';
import { AgentInstaller, ProcessRunner, type CommandRunner } from '../src/core/agents/agent-installer.ts';
import { RuntimeManager } from '../src/core/agents/runtime-manager.ts';
import { platformFor, runtimePaths, type RuntimePaths } from '../src/core/agents/runtime.ts';
import type { AgentPackage } from '../src/core/agents/catalog.ts';

// --- catalog of managers -----------------------------------------------------

test('manager: every manager can install, uninstall and query', () => {
  const ids = new Set<string>();
  for (const spec of MANAGERS) {
    assert.ok(!ids.has(spec.id), `duplicate ${spec.id}`);
    ids.add(spec.id);
    assert.ok(spec.install.some((a) => a.includes('{pkg}')), `${spec.id} install lacks {pkg}`);
    assert.ok(spec.uninstall.some((a) => a.includes('{pkg}')), `${spec.id} uninstall lacks {pkg}`);
    assert.ok(spec.latest.some((a) => a.includes('{pkg}')), `${spec.id} latest lacks {pkg}`);
    assert.ok(spec.homepage.startsWith('https://'), `${spec.id} needs an install link`);
  }
});

test('manager: fillPackage substitutes only the placeholder', () => {
  assert.deepEqual(fillPackage(['install', '--global', '{pkg}'], 'left-pad'), ['install', '--global', 'left-pad']);
  assert.deepEqual(fillPackage(['--version'], 'x'), ['--version']);
});

test('manager: each manager produces the right global command', () => {
  assert.equal(planFor(findManager('npm')!, 'install', 'pkg').display, 'npm install --global pkg');
  assert.equal(planFor(findManager('pnpm')!, 'install', 'pkg').display, 'pnpm add --global pkg');
  assert.equal(planFor(findManager('yarn')!, 'install', 'pkg').display, 'yarn global add pkg');

  assert.equal(planFor(findManager('npm')!, 'uninstall', 'pkg').display, 'npm uninstall --global pkg');
  assert.equal(planFor(findManager('pnpm')!, 'uninstall', 'pkg').display, 'pnpm remove --global pkg');
});

test('manager: an explicit prefix is handed to npm, one argument and only npm', () => {
  const npm = findManager('npm')!;
  const install = planFor(npm, 'install', 'pkg', { prefix: 'C:\\Users\\Me\\App Data\\npm' });
  assert.deepEqual(install.args, ['install', '--global', '--prefix=C:\\Users\\Me\\App Data\\npm', 'pkg']);
  // Displayed as one quoted argument, exactly what the runner will hand cmd.exe.
  assert.equal(install.display, 'npm install --global "--prefix=C:\\Users\\Me\\App Data\\npm" pkg');

  const uninstall = planFor(npm, 'uninstall', 'pkg', { prefix: '/opt/node' });
  assert.deepEqual(uninstall.args, ['uninstall', '--global', '--prefix=/opt/node', 'pkg']);

  // The latest-version query is read-only and takes no prefix.
  assert.deepEqual(planFor(npm, 'latest', 'pkg', { prefix: '/opt/node' }).args, ['view', 'pkg', 'version']);

  // pnpm/yarn have their own global layouts and reject npm-only flags.
  assert.deepEqual(planFor(findManager('pnpm')!, 'install', 'pkg', { prefix: '/opt/node' }).args, ['add', '--global', 'pkg']);
  assert.deepEqual(planFor(findManager('yarn')!, 'install', 'pkg', { prefix: '/opt/node' }).args, ['global', 'add', 'pkg']);
});

// --- detection ---------------------------------------------------------------

type Responder = (command: string, args: string[]) => { code: number; stdout?: string; stderr?: string; notFound?: boolean };

function detect(responder: Responder) {
  return detectManager(
    (command, args) => {
      const r = responder(command, args);
      return Promise.resolve({
        code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', notFound: r.notFound ?? false,
      });
    },
    parseVersion,
  );
}

test('manager: npm wins when several are present', async () => {
  const result = await detect((command) => ({ code: 0, stdout: command === 'npm' ? '10.2.0' : '9.0.0' }));
  assert.equal(result.manager?.id, 'npm');
  assert.equal(result.found[0]?.version, '10.2.0');
});

test('manager: pnpm is used when npm is missing', async () => {
  // This is the machine this was written on: pnpm present, npm absent.
  const result = await detect((command) => (
    command === 'pnpm' ? { code: 0, stdout: '9.1.0' } : { code: 1, notFound: true }
  ));
  assert.equal(result.manager?.id, 'pnpm');
  assert.equal(result.found.length, 1);
  assert.equal(result.found[0]?.version, '9.1.0');
});

test('manager: yarn is used when it is the only one', async () => {
  const result = await detect((command) => (
    command === 'yarn' ? { code: 0, stdout: '4.0.0' } : { code: 1, notFound: true }
  ));
  assert.equal(result.manager?.id, 'yarn');
});

test('manager: nothing present yields a suggestion naming what to install', async () => {
  const result = await detect(() => ({ code: 1, notFound: true }));
  assert.equal(result.manager, null);
  assert.deepEqual(result.found, []);
  assert.match(result.suggestion, /Node\.js/);
  assert.match(result.suggestion, /nodejs\.org/);
});

test('manager: no suggestion is offered when a manager was actually found', async () => {
  // The suggestion used to be set unconditionally, so a consumer that rendered it
  // without checking `manager` told the person "npm was not found" on a machine
  // where npm had just answered its probe.
  for (const present of ['npm', 'pnpm', 'yarn'] as const) {
    const result = await detect((command) => (
      command === present ? { code: 0, stdout: '10.0.0' } : { code: 1, notFound: true }
    ));
    assert.equal(result.manager?.id, present);
    assert.equal(result.suggestion, '', `${present}: a found manager must not carry a "nothing found" hint`);
  }
});

test('manager: a manager that exists but fails its probe is treated as absent', async () => {
  // A broken install must not be preferred over a working one.
  const result = await detect((command) => (
    command === 'npm' ? { code: 127, stderr: 'segfault' }
      : command === 'pnpm' ? { code: 0, stdout: '9.0.0' }
        : { code: 1, notFound: true }
  ));
  assert.equal(result.manager?.id, 'pnpm', 'a broken npm must not win');
});

// --- installer integration ---------------------------------------------------

function pkg(overrides: Partial<AgentPackage> = {}): AgentPackage {
  return {
    id: 'test', name: 'Test', publisher: 'p', description: 'd', kind: 'npm',
    packageName: 'test-cli', binary: 'test-cli', versionArgs: ['--version'],
    license: 'MIT', homepage: null, verified: true, notes: null, ...overrides,
  };
}

function runnerFor(responder: Responder): CommandRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      const r = responder(command, args);
      return Promise.resolve({
        code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', notFound: r.notFound ?? false,
      });
    },
  };
}

test('installer: installs with pnpm when npm is absent', async () => {
  const runner = runnerFor((command) => {
    if (command === 'node') return { code: 0, stdout: '20.11.0' };
    if (command === 'pnpm') return { code: 0, stdout: '9.1.0' };
    if (command === 'npm' || command === 'yarn') return { code: 1, notFound: true };
    return { code: 0, stdout: '1.0.0' };
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.command, 'pnpm add --global test-cli');
  assert.ok(runner.calls.includes('pnpm add --global test-cli'));
});

test('installer: the system npm prefix is asked, not inferred, and is cached', async () => {
  const runner = runnerFor((command, args) => {
    if (command === 'node') return { code: 0, stdout: '20.11.0' };
    if (command === 'npm' && args[0] === '--version') return { code: 0, stdout: '10.2.0' };
    if (command === 'npm' && args[0] === 'prefix') return { code: 0, stdout: 'D:\\npm\\global\n' };
    if (command === 'npm') return { code: 0, stdout: '' };
    return { code: 1, notFound: true };
  });
  // An empty env keeps the host's own npm_config_prefix from leaking into the test.
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux', env: {} });
  const preview = await installer.previewCommand(pkg(), 'install');
  assert.equal(preview, 'npm install --global --prefix=D:\\npm\\global test-cli');

  const outcome = await installer.install('test');
  assert.equal(outcome.command, preview, 'the executed line is the confirmed line');
  assert.ok(runner.calls.includes('npm install --global --prefix=D:\\npm\\global test-cli'));
  const prefixProbes = runner.calls.filter((c) => c === 'npm prefix --global').length;
  assert.equal(prefixProbes, 1, 'the prefix probe runs once, not once per row');
});

test('installer: npm_config_prefix is honoured without asking npm again', async () => {
  const runner = runnerFor((command, args) => {
    if (command === 'node') return { code: 0, stdout: '20.11.0' };
    if (command === 'npm' && args[0] === '--version') return { code: 0, stdout: '10.2.0' };
    if (command === 'npm' && args[0] === 'prefix') return { code: 0, stdout: '/wrong/answer' };
    return { code: 0, stdout: '' };
  });
  const installer = new AgentInstaller({
    runner, catalog: [pkg()], platform: 'linux', env: { npm_config_prefix: '/opt/node' },
  });
  const outcome = await installer.install('test');
  assert.equal(outcome.command, 'npm install --global --prefix=/opt/node test-cli');
  assert.ok(!runner.calls.includes('npm prefix --global'), 'the inherited prefix is authoritative');
});

test('installer: an unreadable prefix answer falls back to npm default rather than a bogus flag', async () => {
  const runner = runnerFor((command, args) => {
    if (command === 'node') return { code: 0, stdout: '20.11.0' };
    if (command === 'npm' && args[0] === '--version') return { code: 0, stdout: '10.2.0' };
    if (command === 'npm' && args[0] === 'prefix') return { code: 0, stdout: 'not a path\n' };
    return { code: 0, stdout: '' };
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const outcome = await installer.install('test');
  assert.equal(outcome.command, 'npm install --global test-cli');
});

test('installer: pnpm/yarn installs never receive an npm-only prefix flag', async () => {
  const runner = runnerFor((command) => {
    if (command === 'node') return { code: 0, stdout: '20.11.0' };
    if (command === 'pnpm') return { code: 0, stdout: '9.1.0' };
    return { code: 1, notFound: true };
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const outcome = await installer.install('test');
  assert.equal(outcome.command, 'pnpm add --global test-cli');
  assert.ok(!runner.calls.some((c) => c.includes('--prefix')), 'pnpm never sees the npm flag');
});

test('installer: with no manager at all, nothing is executed and the message is actionable', async () => {
  const runner = runnerFor((command) => (
    command === 'node' ? { code: 0, stdout: '20.11.0' } : { code: 1, notFound: true }
  ));
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /nodejs\.org/);
  assert.ok(!runner.calls.some((c) => /install|add/.test(c)), 'no installer may run');
});

test('installer: detection is cached, so a list of ten rows probes once', async () => {
  const runner = runnerFor((command) => (
    command === 'node' ? { code: 0, stdout: '20.0.0' } : { code: 0, stdout: '10.0.0' }
  ));
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  await installer.manager();
  const afterFirst = runner.calls.length;
  await installer.manager();
  assert.equal(runner.calls.length, afterFirst, 'the second call must not probe again');
});

test('installer: concurrent manager calls share one probe run', async () => {
  // Reading the catalog asks every npm row for its latest version at once; without
  // coalescing, each row would launch its own npm/pnpm/yarn probes.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let npmProbes = 0;
  const runner: CommandRunner = {
    run: async (command) => {
      if (command === 'node') return { code: 0, notFound: false, stdout: '20.11.0', stderr: '' };
      if (command === 'npm') npmProbes += 1;
      await held;
      return { code: command === 'npm' ? 0 : 1, notFound: false, stdout: command === 'npm' ? '10.0.0' : '', stderr: '' };
    },
  };
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const first = installer.manager();
  const second = installer.manager();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(npmProbes, 1, 'both callers must share the same probe');
  assert.equal(a.manager?.id, 'npm');
  assert.equal(b.manager?.id, 'npm');
});

test('installer: a reset during an in-flight probe prevents that probe from being cached', async () => {
  // resetManagerCache marks the machine as changed. A probe started before the reset
  // resolves afterwards; caching it would serve a manager found under the old paths.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let probes = 0;
  const runner: CommandRunner = {
    run: async (command) => {
      if (command === 'node') return { code: 0, notFound: false, stdout: '20.11.0', stderr: '' };
      probes += 1;
      if (probes === 1) await held;
      return { code: command === 'npm' ? 0 : 1, notFound: false, stdout: command === 'npm' ? '10.0.0' : '', stderr: '' };
    },
  };
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const inFlight = installer.manager();
  installer.resetManagerCache();
  release();
  await inFlight;

  const before = probes;
  await installer.manager();
  assert.ok(probes > before, 'the stale probe must not be cached');
});

test('installer: the detected manager is reported in the environment checks', async () => {
  const runner = runnerFor((command) => {
    if (command === 'node') return { code: 0, stdout: '20.11.0' };
    if (command === 'pnpm') return { code: 0, stdout: '9.1.0' };
    return { code: 1, notFound: true };
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], platform: 'linux' });
  const checks = await installer.checkEnvironment();
  const managerCheck = checks.find((c) => c.id === 'npm');
  assert.match(managerCheck?.title ?? '', /pnpm/, 'the message must name the manager actually found');
});

// --- private runtime search path ---------------------------------------------

/** A RuntimeManager stand-in that always reports one installed runtime. */
function fakeRuntime(paths: RuntimePaths): RuntimeManager {
  return { installed: () => ({ version: 'v22.14.0', paths }) } as unknown as RuntimeManager;
}

function posixRuntimePaths(): RuntimePaths {
  return runtimePaths('/rt', 'v22.14.0', platformFor('linux', 'x64')!, (...parts) => parts.join('/'));
}

test('installer: the private runtime bin directory leads the search path', () => {
  const paths = posixRuntimePaths();
  const installer = new AgentInstaller({
    catalog: [pkg()],
    platform: 'linux',
    extraDirs: [paths.binDir, '/own'],
    runtime: fakeRuntime(paths),
  });
  // The runtime's directory is first and not duplicated even when it was also
  // listed as a toolchain directory.
  assert.deepEqual(installer.searchDirs(), [paths.binDir, '/own']);
  assert.deepEqual(
    (installer.runner as ProcessRunner).extraDirs,
    [paths.binDir, '/own'],
    'the auto-built runner searches exactly what searchDirs reports',
  );
  installer.setExtraDirs(['/new']);
  assert.deepEqual(installer.searchDirs(), [paths.binDir, '/new'], 're-pointing keeps the runtime first');
  installer.setRuntime(null);
  assert.deepEqual(installer.searchDirs(), ['/new'], 'removing the runtime drops its directory');
});

test('installer: a runtime that appears after startup is searchable without a rebuild', () => {
  // The host constructs the installer before the runtime may exist. The runner's
  // directories are a snapshot, so only setRuntime()/refreshRuntime() can make a
  // later download reach the commands that actually install anything.
  const paths = posixRuntimePaths();
  const installer = new AgentInstaller({ catalog: [pkg()], platform: 'linux', extraDirs: ['/own'] });
  const before = installer.runner;
  assert.deepEqual((before as ProcessRunner).extraDirs, ['/own']);
  installer.setRuntime(fakeRuntime(paths));
  assert.notEqual(installer.runner, before, 'the runner is rebuilt');
  assert.deepEqual((installer.runner as ProcessRunner).extraDirs, [paths.binDir, '/own']);
});

test('installer: a bare node/npm runs from the private runtime when PATH has neither', {
  skip: process.platform !== 'win32',
}, async () => {
  // End to end through a real ProcessRunner: PATH points nowhere, and the only
  // node/npm on the machine are the shims inside the runtime layout. Before the
  // bin directory was searched, detection could see the runtime's npm by absolute
  // path while `node --version` and `npm install` spawned bare names that resolved
  // to nothing — so even a downloaded runtime could not install anything.
  const root = mkdtempSync(join(tmpdir(), 'looma-rt-'));
  const paths = runtimePaths(root, 'v22.14.0', platformFor('win32', 'x64')!, join);
  const bin = join(root, 'node-v22.14.0-win-x64');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'node.cmd'), '@echo off\r\necho v22.14.0\r\n', 'utf8');
  writeFileSync(join(bin, 'npm.cmd'), '@echo off\r\necho 10.9.0\r\n', 'utf8');

  const env = {
    ComSpec: process.env['ComSpec'],
    SystemRoot: process.env['SystemRoot'],
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: 'C:\\looma-no-node-here',
    TEMP: process.env['TEMP'],
    TMP: process.env['TMP'],
  };
  const installer = new AgentInstaller({ catalog: [pkg()], platform: 'win32', env, runtime: fakeRuntime(paths) });
  const outcome = await installer.install('test');
  rmSync(root, { recursive: true, force: true });
  assert.equal(outcome.ok, true, outcome.detail);
  // The install is pinned to the runtime's own prefix, so the binary lands where
  // locate() searches instead of wherever npm's implicit prefix happens to be.
  assert.equal(outcome.command, `npm install --global --prefix=${paths.prefix} test-cli`);
});

test('installer: without the runtime the same machine has no usable toolchain', {
  skip: process.platform !== 'win32',
}, async () => {
  // The control for the test above: these bare names resolve through PATH only,
  // which holds no node or npm. This proves the successful install came from the
  // runtime's bin directory, not from the host machine's own toolchain.
  const env = {
    ComSpec: process.env['ComSpec'],
    SystemRoot: process.env['SystemRoot'],
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: 'C:\\looma-no-node-here',
    TEMP: process.env['TEMP'],
    TMP: process.env['TMP'],
  };
  const installer = new AgentInstaller({ catalog: [pkg()], platform: 'win32', env });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /nodejs\.org/, 'the person is told where to get Node.js');
});
