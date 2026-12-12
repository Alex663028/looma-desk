import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MANAGERS, findManager, fillPackage, planFor, detectManager,
} from '../src/core/agents/package-manager.ts';
import { parseVersion } from '../src/core/agents/catalog.ts';
import { AgentInstaller, type CommandRunner } from '../src/core/agents/agent-installer.ts';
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
