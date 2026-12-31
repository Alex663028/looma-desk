import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CATALOG, findPackage, parseVersion, compareVersions, deriveState,
  planInstall, planUninstall, planVersionCheck, planLatestVersion,
  formatCommand, requiresConfirmation, packageWarning, type AgentPackage,
} from '../src/core/agents/catalog.ts';
import {
  AgentInstaller, type CommandRunner, type CommandResult,
} from '../src/core/agents/agent-installer.ts';

// --- a runner that records instead of executing -------------------------------

interface Call {
  command: string;
  args: string[];
}

function scriptedRunner(responses: Record<string, Partial<CommandResult>>): CommandRunner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run(command, args) {
      calls.push({ command, args });
      // Installing probes the toolchain first; answer it with a healthy environment
      // so the install path is what the test exercises.
      if ((command === 'node' || command === 'npm') && args[0] === '--version') {
        return Promise.resolve({
          code: 0,
          stdout: command === 'node' ? '20.11.0' : '10.2.0',
          stderr: '',
          notFound: false,
        });
      }
      const key = `${command} ${args.join(' ')}`;
      const match = Object.entries(responses).find(([pattern]) => key.includes(pattern));
      return Promise.resolve({
        code: 0,
        stdout: '',
        stderr: '',
        notFound: false,
        ...(match?.[1] ?? {}),
      });
    },
  };
}

function pkg(overrides: Partial<AgentPackage> = {}): AgentPackage {
  return {
    id: 'test',
    name: 'Test',
    publisher: 'T',
    description: 'd',
    kind: 'npm',
    packageName: 'test-cli',
    binary: 'test-cli',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: null,
    verified: true,
    notes: null,
    ...overrides,
  };
}

// --- versions ----------------------------------------------------------------

test('catalog: version parsing tolerates the shapes real CLIs print', () => {
  assert.equal(parseVersion('1.2.3'), '1.2.3');
  assert.equal(parseVersion('claude 1.2.3'), '1.2.3');
  assert.equal(parseVersion('v2.0.0 (build 99)'), '2.0.0');
  assert.equal(parseVersion('opencode version 0.5.1-beta.2'), '0.5.1-beta.2');
  assert.equal(parseVersion('no version here'), null);
  assert.equal(parseVersion(''), null);
  // A leading digit that is part of a longer number must not be mistaken for a version.
  assert.equal(parseVersion('build 12345'), null);
});

test('catalog: semver comparison orders correctly', () => {
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1, 'numeric, not lexical');
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1, 'a release beats its pre-release');
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
});

// --- state -------------------------------------------------------------------

test('catalog: state reflects installation and update availability', () => {
  const p = pkg();
  assert.equal(deriveState(p, null, '1.0.0'), 'not-installed');
  assert.equal(deriveState(p, '1.0.0', '1.0.0'), 'installed');
  assert.equal(deriveState(p, '1.0.0', '1.1.0'), 'outdated');
});

test('catalog: a present binary with no readable version is installed, not absent', () => {
  const p = pkg();
  // '' means the binary answered but printed no version: it exists.
  assert.equal(deriveState(p, '', '1.0.0'), 'unreadable');
  // Without a registry answer, the installed version is still proof of installation.
  assert.equal(deriveState(p, '1.0.0', null), 'installed');
});

test('catalog: a manual package reports manual when absent, installed when present', () => {
  const p = pkg({ kind: 'manual', packageName: null });
  assert.equal(deriveState(p, null, null), 'manual');
  assert.equal(deriveState(p, '1.0.0', null), 'installed');
  assert.equal(deriveState(p, '', null), 'installed', 'a present manual binary is installed');
});

// --- plans -------------------------------------------------------------------

test('catalog: install and uninstall use global npm so the binary lands on PATH', () => {
  const plan = planInstall(pkg())!;
  assert.equal(plan.command, 'npm');
  assert.deepEqual(plan.args, ['install', '--global', 'test-cli']);
  assert.equal(plan.mutating, true);
  assert.equal(plan.display, 'npm install --global test-cli');

  const removal = planUninstall(pkg())!;
  assert.deepEqual(removal.args, ['uninstall', '--global', 'test-cli']);
});

test('catalog: a manual package has no install plan', () => {
  const p = pkg({ kind: 'manual', packageName: null });
  assert.equal(planInstall(p), null);
  assert.equal(planUninstall(p), null);
  assert.equal(planLatestVersion(p), null);
  // But it can still be version-checked.
  assert.equal(planVersionCheck(p).display, 'test-cli --version');
});

test('catalog: a version check is not a mutating command', () => {
  assert.equal(planVersionCheck(pkg()).mutating, false);
});

test('catalog: commands with spaces are quoted for display', () => {
  assert.equal(formatCommand('cmd', ['--flag', 'two words']), 'cmd --flag "two words"');
  assert.equal(formatCommand('cmd', []), 'cmd');
});

test('catalog: an unverified recipe always needs confirmation', () => {
  assert.equal(requiresConfirmation(pkg({ verified: true })), true, 'installing always needs consent');
  assert.equal(requiresConfirmation(pkg({ verified: false })), true);
  assert.equal(requiresConfirmation(pkg({ kind: 'manual', packageName: null })), false);
});

test('catalog: unverified packages carry a warning; verified ones do not', () => {
  assert.match(packageWarning(pkg({ verified: false })) ?? '', /未经验证/);
  assert.equal(packageWarning(pkg({ verified: true })), null);
  assert.match(packageWarning(pkg({ kind: 'manual', verified: true })) ?? '', /手动/);
});

// --- installer ---------------------------------------------------------------

test('installer: reports the version of an installed binary', async () => {
  const runner = scriptedRunner({ '--version': { stdout: '1.4.2\n' } });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  assert.equal(await installer.installedVersion(pkg()), '1.4.2');
  assert.deepEqual(runner.calls[0], { command: 'test-cli', args: ['--version'] });
});

test('installer: a missing binary reads as not installed', async () => {
  const runner = scriptedRunner({ '--version': { notFound: true, code: 1 } });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  assert.equal(await installer.installedVersion(pkg()), null);
});

test('installer: a binary that prints nothing still counts as installed', async () => {
  const runner = scriptedRunner({ '--version': { code: 0, stdout: '' } });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  // Zero exit but no parsable version: present, version unknown.
  assert.equal(await installer.installedVersion(pkg()), '');
});

test('installer: a non-zero exit is not proof the binary is absent', async () => {
  const runner = scriptedRunner({ '--version': { code: 1, stdout: '', stderr: 'unknown option' } });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  // The process ran, so the binary exists; a version flag it rejects does not
  // make the store offer a fresh install over the copy already on disk.
  assert.equal(await installer.installedVersion(pkg()), '');
});

test('installer: status keeps unreadable binaries out of "not installed"', async () => {
  const runner = scriptedRunner({
    'test-cli --version': { code: 0, stdout: '' },
    'view test-cli version': { stdout: '1.1.0' },
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const status = await installer.status();
  assert.equal(status[0]?.state, 'unreadable');
  assert.equal(status[0]?.installedVersion, null, 'no version to show');
  assert.match(status[0]?.detail ?? '', /版本号不可读/);
});

test('installer: status covers the whole catalog including manual entries', async () => {
  const runner = scriptedRunner({
    'test-cli --version': { stdout: '1.0.0' },
    'view test-cli version': { stdout: '1.1.0' },
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const status = await installer.status();
  assert.equal(status.length, 1);
  assert.equal(status[0]?.state, 'outdated');
  assert.equal(status[0]?.installedVersion, '1.0.0');
  assert.equal(status[0]?.latestVersion, '1.1.0');
});

test('installer: install runs the exact command it previewed', async () => {
  const runner = scriptedRunner({
    'install --global': { code: 0 },
    '--version': { stdout: '2.0.0' },
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], env: {} });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.command, 'npm install --global test-cli');
  assert.equal(outcome.version, '2.0.0');
  // The toolchain is probed first, so find the install rather than assuming it is first.
  const installCall = runner.calls.find((c) => c.args.includes('install'));
  assert.deepEqual(installCall, { command: 'npm', args: ['install', '--global', 'test-cli'] });
});

test('installer: a failed install surfaces the error and does not report success', async () => {
  const runner = scriptedRunner({ 'install --global': { code: 1, stderr: 'EACCES: permission denied' } });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /EACCES/);
});

test('installer: a manual package refuses to install and says what to do', async () => {
  const runner = scriptedRunner({});
  const manual = pkg({ kind: 'manual', packageName: null });
  const installer = new AgentInstaller({ runner, catalog: [manual] });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /手动安装/);
  assert.equal(runner.calls.length, 0, 'nothing is executed for a manual package');
});

test('installer: an unknown id is refused without running anything', async () => {
  const runner = scriptedRunner({});
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const outcome = await installer.install('nope');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /nope/);
  assert.equal(runner.calls.length, 0);
});

test('installer: remove runs the uninstall command', async () => {
  const runner = scriptedRunner({ 'uninstall --global': { code: 0 } });
  const installer = new AgentInstaller({ runner, catalog: [pkg()], env: {} });
  const outcome = await installer.remove('test');
  assert.equal(outcome.ok, true);
  // Detection probes the managers first, so find the uninstall rather than assuming
  // it is the first call.
  const uninstall = runner.calls.find((c) => c.args.includes('uninstall'));
  assert.deepEqual(uninstall, { command: 'npm', args: ['uninstall', '--global', 'test-cli'] });
});

test('installer: update is a reinstall and reports the new version', async () => {
  const runner = scriptedRunner({
    'install --global': { code: 0 },
    '--version': { stdout: '1.1.0' },
  });
  const installer = new AgentInstaller({ runner, catalog: [pkg()] });
  const outcome = await installer.update('test');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.version, '1.1.0');
});

test('installer: a package Node floor blocks the install before the command runs', async () => {
  // npm checks `engines` of dependencies but not of the globally installed package
  // itself, so without this check an old runtime would install a CLI it cannot run.
  const runner = scriptedRunner({});
  const installer = new AgentInstaller({
    runner,
    catalog: [pkg({ minimumNodeVersion: '24.15.0' })],
    platform: 'linux',
  });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /24\.15\.0/);
  assert.ok(!runner.calls.some((c) => c.args.includes('install')), 'the install must not have run');
});

test('installer: a package Node floor lets a new enough runtime install', async () => {
  const runner = scriptedRunner({
    'install --global': { code: 0 },
    '--version': { stdout: '2.0.0' },
  });
  // scriptedRunner reports Node 20.11.0; a floor of 20.6.0 passes on the minor.
  const installer = new AgentInstaller({ runner, catalog: [pkg({ minimumNodeVersion: '20.6.0' })] });
  const outcome = await installer.install('test');
  assert.equal(outcome.ok, true);
});

// --- catalog integrity -------------------------------------------------------

test('catalog: every entry is complete and honestly marked', () => {
  const ids = new Set<string>();
  for (const entry of CATALOG) {
    assert.ok(entry.id, 'id is required');
    assert.ok(!ids.has(entry.id), `duplicate id ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.name && entry.publisher && entry.description, `${entry.id} is missing text`);
    assert.ok(entry.binary, `${entry.id} needs a binary`);
    assert.ok(entry.versionArgs.length > 0, `${entry.id} needs version args`);
    if (entry.kind === 'npm') {
      assert.ok(entry.packageName, `${entry.id} is npm but has no package name`);
      assert.ok(entry.homepage, `${entry.id} is installable and needs a homepage to verify against`);
      assert.ok(entry.license && entry.license !== '未知', `${entry.id} must name its license`);
    } else {
      assert.equal(entry.packageName, null, `${entry.id} is manual but names a package`);
    }
    if (entry.minimumNodeVersion) {
      assert.match(entry.minimumNodeVersion, /^\d+\.\d+\.\d+$/, `${entry.id} minimumNodeVersion must be full semver`);
    }
  }
});

test('catalog: the store can install every official agent it lists', () => {
  // These are the agents the product promises to download or update to their
  // latest official release. Each must be an npm recipe, not a manual stub.
  const required = [
    'claude-code', 'codex', 'gemini', 'opencode', 'qwen', 'kimi', 'pi', 'codebuddy',
    'copilot', 'cline', 'kilo-code', 'crush', 'amp', 'auggie',
  ];
  for (const id of required) {
    const entry = findPackage(id);
    assert.ok(entry, `${id} is missing from the catalog`);
    assert.equal(entry!.kind, 'npm', `${id} must be installable`);
    assert.equal(entry!.verified, true, `${id} must have a confirmed recipe`);
    assert.ok(entry!.packageName, `${id} needs a package name`);
  }
});

test('catalog: mainstream manual entries carry official install notes, no invented packages', () => {
  // These have no official npm package (installer script, Python, or a
  // desktop app), so they must stay manual and explain the official route.
  for (const id of ['step-code', 'zcode', 'aider', 'goose', 'antigravity']) {
    const entry = findPackage(id);
    assert.ok(entry, `${id} is missing from the catalog`);
    assert.equal(entry!.kind, 'manual', `${id} must not invent an npm package`);
    assert.equal(entry!.packageName, null, `${id}`);
    assert.equal(entry!.verified, true, `${id} route is confirmed against official docs`);
    assert.ok(entry!.homepage, `${id} needs an official homepage`);
    assert.ok(entry!.notes && entry!.notes.length > 0, `${id} must carry its install route`);
    assert.equal(planInstall(entry!), null, `${id} has no automatic install plan`);
  }
});

test('catalog: an unverified entry explains why it is unverified', () => {
  for (const entry of CATALOG.filter((e) => !e.verified)) {
    assert.ok(entry.notes && entry.notes.length > 0, `${entry.id} must explain itself`);
  }
});

test('catalog: every npm entry can be installed and removed', () => {
  for (const entry of CATALOG.filter((e) => e.kind === 'npm')) {
    assert.ok(planInstall(entry), `${entry.id}`);
    assert.ok(planUninstall(entry), `${entry.id}`);
  }
});

test('catalog: findPackage resolves known ids and rejects unknown ones', () => {
  assert.equal(findPackage('claude-code')?.name, 'Claude Code');
  assert.equal(findPackage('definitely-not-real'), null);
});
