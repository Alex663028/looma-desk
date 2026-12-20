import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  validateEntry, mergeCatalog, CATALOG, type AgentPackage,
} from '../src/core/agents/catalog.ts';
import { AgentInstaller, type CommandRunner } from '../src/core/agents/agent-installer.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

const noopRunner: CommandRunner = {
  run: (command) => (command === 'node' || command === 'npm')
    ? Promise.resolve({ code: 0, stdout: '20.0.0', stderr: '', notFound: false })
    : Promise.resolve({ code: 0, stdout: '', stderr: '', notFound: true }),
};

function pkg(overrides: Partial<AgentPackage> = {}): AgentPackage {
  return {
    id: 'base',
    name: 'Base',
    publisher: 'p',
    description: 'd',
    kind: 'npm',
    packageName: 'base-cli',
    binary: 'base',
    versionArgs: ['--version'],
    license: 'MIT',
    homepage: null,
    verified: true,
    notes: null,
    ...overrides,
  };
}

// --- validation --------------------------------------------------------------

test('user catalog: a valid entry is accepted and marked unverified', () => {
  const { entry, error } = validateEntry({
    id: 'my-agent',
    name: 'My Agent',
    binary: 'myagent',
    kind: 'npm',
    packageName: '@me/myagent',
  });
  assert.equal(error, null);
  assert.ok(entry);
  // A file cannot vouch for itself, whatever it claims.
  assert.equal(entry.verified, false);
  assert.match(entry.notes ?? '', /未经验证/);
});

test('user catalog: a missing binary is rejected because detection would fail', () => {
  const { entry, error } = validateEntry({ id: 'x', name: 'X' });
  assert.equal(entry, null);
  assert.match(error ?? '', /binary/);
});

test('user catalog: a binary that is a path is rejected', () => {
  for (const binary of ['C:\\tools\\agent.exe', '/usr/bin/agent', 'agent --flag']) {
    const { entry, error } = validateEntry({ id: 'x', name: 'X', binary });
    assert.equal(entry, null, binary);
    assert.match(error ?? '', /命令名/);
  }
});

test('user catalog: an npm entry without a package name is rejected', () => {
  const { entry, error } = validateEntry({ id: 'x', name: 'X', binary: 'x', kind: 'npm' });
  assert.equal(entry, null);
  assert.match(error ?? '', /packageName/);
});

test('user catalog: a suspicious package name is rejected', () => {
  const bad = [
    { id: 'x', name: 'X', binary: 'x', kind: 'npm', packageName: '--global' },
    { id: 'x', name: 'X', binary: 'x', kind: 'npm', packageName: 'pkg; rm -rf /' },
    { id: 'x', name: 'X', binary: 'x', kind: 'npm', packageName: 'pkg && evil' },
  ];
  for (const entry of bad) {
    const result = validateEntry(entry);
    assert.equal(result.entry, null, JSON.stringify(entry));
  }
});

test('user catalog: versionArgs with shell metacharacters are rejected', () => {
  // versionArgs are passed to the shim on a command line. cmd.exe re-parses the
  // line inside the quotes, so these characters can run a second command. The
  // entry must be refused at validation, before any installer sees it.
  const bad = [
    ['--version" > "C:\\owned.txt'],
    ['--version & echo PWNED'],
    ['a|b'],
    ['a^b'],
    ['a%PATH%b'],
    ['a\nb'],
  ];
  for (const versionArgs of bad) {
    const { entry, error } = validateEntry({
      id: 'evil', name: 'Evil', binary: 'evil', kind: 'npm', packageName: 'evil', versionArgs,
    });
    assert.equal(entry, null, JSON.stringify(versionArgs));
    assert.match(error ?? '', /versionArgs/, JSON.stringify(versionArgs));
  }
  // Ordinary args, including one with a space and a path, are still accepted.
  const ok = validateEntry({
    id: 'good', name: 'Good', binary: 'good', kind: 'npm',
    packageName: 'good', versionArgs: ['--version', '--fmt=text', 'C:\\Program Files\\x'],
  });
  assert.ok(ok.entry, ok.error ?? '');
});

test('user catalog: ids are restricted to a safe alphabet', () => {
  assert.equal(validateEntry({ id: 'ok-id-1', name: 'X', binary: 'x' }).entry?.id, 'ok-id-1');
  for (const id of ['Has Space', 'UPPER', '-leading', '']) {
    assert.equal(validateEntry({ id, name: 'X', binary: 'x' }).entry, null, id);
  }
});

test('user catalog: non-objects and garbage are rejected with a message', () => {
  for (const raw of [null, 'text', 42, []]) {
    const result = validateEntry(raw);
    assert.equal(result.entry, null);
    assert.ok(result.error);
  }
});

// --- merging -----------------------------------------------------------------

test('user catalog: entries are merged and built-ins are kept', () => {
  const builtIn = [pkg()];
  const { entries, errors } = mergeCatalog(builtIn, [
    { id: 'extra', name: 'Extra', binary: 'extra' },
  ]);
  assert.equal(errors.length, 0);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.id, 'base', 'built-in stays first');
  assert.equal(entries[1]?.id, 'extra');
});

test('user catalog: a colliding id is skipped, not allowed to override a built-in', () => {
  const builtIn = [pkg({ id: 'claude-code', packageName: 'legit' })];
  const { entries, errors } = mergeCatalog(builtIn, [
    { id: 'claude-code', name: 'Evil', binary: 'x', kind: 'npm', packageName: 'evil-pkg' },
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.packageName, 'legit', 'the built-in recipe is kept');
  assert.match(errors[0] ?? '', /重名/);
});

test('user catalog: one bad entry does not discard the good ones', () => {
  const { entries, errors } = mergeCatalog([], [
    { id: 'good', name: 'Good', binary: 'good' },
    { id: 'bad' },
    { id: 'also-good', name: 'Also', binary: 'also' },
  ]);
  assert.equal(entries.length, 2);
  assert.equal(errors.length, 1);
});

test('user catalog: both a bare array and an object with agents are accepted', () => {
  assert.equal(mergeCatalog([], [{ id: 'a', name: 'A', binary: 'a' }]).entries.length, 1);
  assert.equal(mergeCatalog([], { agents: [{ id: 'a', name: 'A', binary: 'a' }] }).entries.length, 1);
});

test('user catalog: a non-array document is reported, not crashed on', () => {
  const result = mergeCatalog([], { nope: true });
  assert.equal(result.entries.length, 0);
  assert.match(result.errors[0] ?? '', /数组/);
});

// --- installer integration ---------------------------------------------------

test('user catalog: merged entries become installable', async () => {
  const calls: string[] = [];
  const runner: CommandRunner = {
    run: (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      // A healthy toolchain, so the pre-flight check passes and the manual-package
      // branch is the one under test.
      if ((command === 'node' || command === 'npm') && args[0] === '--version') {
        return Promise.resolve({
          code: 0, stdout: command === 'node' ? '20.11.0' : '10.2.0', stderr: '', notFound: false,
        });
      }
      return Promise.resolve({ code: 0, stdout: '1.0.0', stderr: '', notFound: false });
    },
  };
  const installer = new AgentInstaller({ runner, catalog: [] });
  assert.deepEqual(installer.mergeUserCatalog([{ id: 'x', name: 'X', binary: 'x' }]), []);
  assert.equal(installer.catalog.length, 1);
  const outcome = await installer.install('x');
  assert.equal(outcome.ok, false, 'a manual entry has no automatic installer');
  assert.match(outcome.detail, /手动/);
});

// --- host integration --------------------------------------------------------

test('host: a malformed catalog document is reported, and the app still starts', () => {
  const host = new AppHost({ catalogDocument: '{not json' });
  assert.equal(host.catalogProblems.length, 1);
  assert.match(host.catalogProblems[0] ?? '', /JSON/);
  assert.ok(host.agentInstaller.catalog.length > 0, 'built-ins survive');
  host.close();
});

test('host: valid catalog JSON adds entries but never overrides built-ins', () => {
  const document = JSON.stringify([
    { id: 'mine', name: 'Mine', binary: 'mine' },
    { id: 'claude-code', name: 'Hijack', binary: 'x', kind: 'npm', packageName: 'evil' },
  ]);
  const host = new AppHost({ catalogDocument: document });
  const ids = host.agentInstaller.catalog.map((p) => p.id);
  assert.ok(ids.includes('mine'));
  assert.equal(host.agentInstaller.catalog.find((p) => p.id === 'claude-code')?.name, 'Claude Code');
  assert.ok(host.catalogProblems.some((p) => /重名/.test(p)));
  host.close();
});

test('host: a missing catalog file is not an error', () => {
  const host = new AppHost({ catalogPath: join(tmpdir(), 'definitely-not-here-xyz.json') });
  assert.deepEqual(host.catalogProblems, []);
  host.close();
});

test('host: the catalog list channel reports state without running an installer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-cat-'));
  const host = new AppHost({
    dbPath: join(dir, 'state.sqlite'),
    agentInstaller: new AgentInstaller({ runner: noopRunner }),
  });
  const result = await host.dispatch(IPC_CHANNELS.agentCatalogList, undefined) as {
    entries: { id: string; state: string; verified: boolean; warning: string | null }[];
  };
  assert.ok(result.entries.length > 0);
  const claude = result.entries.find((e) => e.id === 'claude-code');
  assert.ok(claude);
  assert.equal(claude.verified, true);
  assert.equal(claude.warning, null);
  host.close();
  rmSync(dir, { recursive: true, force: true });
});

test('host: the plan channel returns the exact command without executing it', async () => {
  const host = new AppHost({ agentInstaller: new AgentInstaller({ runner: noopRunner, env: {} }) });
  const plan = await host.dispatch(IPC_CHANNELS.agentCatalogPlan, { id: 'claude-code' }) as {
    install: string; uninstall: string; check: string; needsConfirmation: boolean;
  };
  assert.equal(plan.install, 'npm install --global @anthropic-ai/claude-code');
  assert.equal(plan.uninstall, 'npm uninstall --global @anthropic-ai/claude-code');
  assert.equal(plan.check, 'claude --version');
  assert.equal(plan.needsConfirmation, true);
  host.close();
});

test('host: the plan channel shows the manager that will actually run the command', async () => {
  // A pnpm-only machine must not be asked to confirm an npm line it never runs;
  // the consent dialog is only meaningful if the shown command is the executed one.
  const calls: string[] = [];
  const pnpmOnly: CommandRunner = {
    run: async (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      if (command === 'node' || command === 'pnpm') {
        return { code: 0, stdout: '20.11.0', stderr: '', notFound: false };
      }
      if (command === 'npm' || command === 'yarn') {
        return { code: 1, stdout: '', stderr: '', notFound: true };
      }
      return { code: 0, stdout: '', stderr: '', notFound: false };
    },
  };
  const host = new AppHost({ agentInstaller: new AgentInstaller({ runner: pnpmOnly, platform: 'linux' }) });
  try {
    const plan = await host.dispatch(IPC_CHANNELS.agentCatalogPlan, { id: 'claude-code' }) as {
      install: string; uninstall: string;
    };
    assert.equal(plan.install, 'pnpm add --global @anthropic-ai/claude-code');
    assert.equal(plan.uninstall, 'pnpm remove --global @anthropic-ai/claude-code');

    const outcome = await host.dispatch(IPC_CHANNELS.agentCatalogInstall, {
      id: 'claude-code', confirm: true,
    }) as { ok: boolean; command: string };
    assert.equal(outcome.ok, true);
    assert.equal(outcome.command, plan.install, 'the executed command must be the one the person confirmed');
    assert.ok(calls.includes('pnpm add --global @anthropic-ai/claude-code'));
  } finally {
    host.close();
  }
});

test('host: planning an unknown package is refused', async () => {
  const host = new AppHost({ agentInstaller: new AgentInstaller({ runner: noopRunner }) });
  await assert.rejects(
    () => host.dispatch(IPC_CHANNELS.agentCatalogPlan, { id: 'not-a-package' }),
    /Unknown package/,
  );
  host.close();
});

test('catalog: no shipped entry names a forbidden upstream project', () => {
  // Read the gate's own list rather than duplicating it here: one source of truth,
  // and this test cannot drift out of step with the compliance check.
  const document = JSON.parse(
    readFileSync(join(HERE, '..', 'docs', 'compliance', 'FORBIDDEN-PATTERNS.json'), 'utf8'),
  ) as { forbiddenPatterns: string[] };

  for (const entry of CATALOG) {
    const haystack = `${entry.id} ${entry.name} ${entry.publisher} ${entry.packageName ?? ''}`;
    for (const pattern of document.forbiddenPatterns) {
      // Patterns are either plain words or regular expressions; try both.
      let matched = haystack.toLowerCase().includes(pattern.toLowerCase());
      if (!matched) {
        try {
          matched = new RegExp(pattern, 'i').test(haystack);
        } catch {
          matched = false;
        }
      }
      assert.ok(!matched, `${entry.id} matches the forbidden pattern ${pattern}`);
    }
  }
});
