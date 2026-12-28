// The opt-in OS sandbox: wrapper construction per platform, fail-closed where
// no sandbox exists, and a real bubblewrap run proving home is hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  createSandboxWorkdir, resolveSandboxedSpawn, sandboxProfileName, sandboxWorkdirName,
  SandboxUnavailableError, SANDBOX_WORKDIR_PARENT,
} from '../src/core/sandbox.ts';

test('sandbox: linux wraps in bubblewrap with home hidden and workdir bound', () => {
  const wrapped = resolveSandboxedSpawn({
    command: '/usr/bin/node', args: ['server.mjs'], workdir: '/home/x/work',
    platform: 'linux', homeDir: '/home/x', exists: () => true,
  });
  assert.match(wrapped.command, /bwrap$/);
  const joined = wrapped.args.join(' ');
  assert.match(joined, /--tmpfs \/home\/x/);
  assert.match(joined, /--bind \/home\/x\/work \/home\/x\/work/);
  assert.deepEqual(wrapped.args.slice(-3), ['--', '/usr/bin/node', 'server.mjs'].slice(-3));
});

test('sandbox: missing bubblewrap and unsupported platforms fail closed', () => {
  assert.throws(
    () => resolveSandboxedSpawn({
      command: '/usr/bin/node', args: [], workdir: '/tmp/w',
      platform: 'linux', exists: () => false,
    }),
    SandboxUnavailableError,
  );
  assert.throws(
    () => resolveSandboxedSpawn({
      command: 'C:\\node.exe', args: [], workdir: 'C:\\work', platform: 'win32',
      homeDir: 'C:\\Users\\x', exists: () => false,
    }),
    /sandbox helper was not found/,
    'windows without the helper refuses rather than pretending to isolate',
  );
  const wrapped = resolveSandboxedSpawn({
    command: 'C:\\node.exe', args: ['server.mjs'], workdir: 'C:\\work',
    platform: 'win32', homeDir: 'C:\\Users\\x',
    helperPath: 'C:\\app\\resources\\sandbox-helper.exe', exists: () => true,
  });
  assert.equal(wrapped.command, 'C:\\app\\resources\\sandbox-helper.exe');
  assert.deepEqual(wrapped.args.slice(0, 2), ['--workdir', 'C:\\work']);
  assert.deepEqual(wrapped.args.slice(-3), ['--', 'C:\\node.exe', 'server.mjs']);
});

test('sandbox: macOS profile denies home and allows the workdir', () => {
  const wrapped = resolveSandboxedSpawn({
    command: '/usr/local/bin/node', args: [], workdir: '/Users/x/work',
    platform: 'darwin', homeDir: '/Users/x', exists: () => true,
  });
  assert.equal(wrapped.command, '/usr/bin/sandbox-exec');
  const profile = wrapped.args[1] ?? '';
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /deny file-read\* \(subpath "\/Users\/x"\)/);
  assert.match(profile, /allow file-read\* file-write\* \(subpath "\/Users\/x\/work"\)/);
  assert.match(profile, /deny file-read\* \(subpath "\/private\/tmp"\)/);
  assert.match(profile, /deny file-read\* \(subpath "\/private\/var\/folders"\)/);
  assert.doesNotMatch(profile, /allow file-write\* \(subpath "\/private\/tmp"\)/,
    'the shared temp area is not writable; TMPDIR points at the workdir instead');
});

test('sandbox: a real bubblewrap run cannot read home but can write its workdir', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, () => {
  const workdir = mkdtempSync(join(tmpdir(), 'looma-sandbox-'));
  const secret = join(homedir(), `.looma-sandbox-secret-${process.pid}`);
  writeFileSync(secret, 'home-secret');
  try {
    const script = `
      const fs = require('node:fs');
      let home = 'hidden';
      try { home = fs.readFileSync(${JSON.stringify(secret)}, 'utf8'); } catch {}
      fs.writeFileSync('inside.txt', 'written');
      console.log(JSON.stringify({ home, wrote: fs.readFileSync('inside.txt', 'utf8') }));
    `;
    const wrapped = resolveSandboxedSpawn({
      command: process.execPath, args: ['-e', script], workdir,
    });
    const out = execFileSync(wrapped.command, wrapped.args, { encoding: 'utf8', cwd: workdir });
    const seen = JSON.parse(out) as { home: string; wrote: string };
    assert.equal(seen.home, 'hidden', 'the home directory is not readable inside the sandbox');
    assert.equal(seen.wrote, 'written');
    assert.equal(readFileSync(join(workdir, 'inside.txt'), 'utf8'), 'written');
  } finally {
    rmSync(secret, { force: true });
    rmSync(workdir, { recursive: true, force: true });
  }
});

test('sandbox: a sandboxed MCP server still lists and calls tools', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, async () => {
  const { McpRegistry } = await import('../src/core/mcp/registry.ts');
  const { fileURLToPath } = await import('node:url');
  const stub = fileURLToPath(new URL('./fixtures/mcp-stub.mjs', import.meta.url));
  const registry = new McpRegistry();
  registry.install({ id: 'stub', command: process.execPath, args: [stub, 'normal'] });
  registry.setSandboxed('stub', true);
  registry.setEnabled('stub', true);
  const tools = await registry.tools('stub');
  assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail', 'env']);
  assert.equal(tools[0]?.annotations?.readOnly, true);
  const result = await registry.call('stub', 'echo', { text: 'boxed' });
  assert.equal(result.text, 'echo:boxed');
  // No declared workdir: the server runs in a private per-instance directory
  // under temp, never the temp root the sandbox would then grant wholesale.
  const envResult = await registry.call('stub', 'env', {});
  const seen = JSON.parse(envResult.text) as { cwd: string; tmpdir: string | null };
  assert.notEqual(seen.cwd, tmpdir(), 'the default sandbox cwd is not the temp root');
  assert.equal(basename(dirname(seen.cwd)), SANDBOX_WORKDIR_PARENT);
  assert.match(basename(seen.cwd), /^mcp-stub-[0-9a-f]{8}-/);
  assert.equal(seen.tmpdir, seen.cwd, 'scratch files land in the granted directory');
});

test('sandbox: a workdir at or above home is refused, in manifest and at spawn', async () => {
  const { isUnsafeWorkdir } = await import('../src/core/sandbox.ts');
  assert.equal(isUnsafeWorkdir('/home/x', '/home/x'), true);
  assert.equal(isUnsafeWorkdir('/home', '/home/x'), true);
  assert.equal(isUnsafeWorkdir('/', '/home/x'), true);
  assert.equal(isUnsafeWorkdir('/home/x/work', '/home/x'), false);
  assert.equal(isUnsafeWorkdir(tmpdir(), homedir()), true, 'the temp root itself is refused');
  assert.equal(isUnsafeWorkdir(dirname(tmpdir()), homedir(), tmpdir()), true,
    'an ancestor of temp is refused');
  assert.equal(isUnsafeWorkdir(join(tmpdir(), 'looma-sandbox', 'x-1'), homedir()), false,
    'a private subdirectory of temp is the intended default');
  assert.throws(
    () => resolveSandboxedSpawn({
      command: '/usr/bin/node', args: [], workdir: tmpdir(), platform: 'linux', exists: () => true,
    }),
    /temp directory/,
    'a sandboxed spawn in the temp root is refused at spawn, not just in the manifest',
  );
  assert.throws(
    () => resolveSandboxedSpawn({
      command: '/usr/bin/node', args: [], workdir: homedir(), platform: 'linux', exists: () => true,
    }),
    /re-expose/,
  );
  const { parseMcpManifest } = await import('../src/core/mcp/manifest.ts');
  assert.throws(
    () => parseMcpManifest({ id: 'x', command: process.execPath, workdir: homedir() }),
    /workdir must not be the home or temp directory/,
  );
});


test('sandbox: the default workdir is a private per-instance subdirectory of temp', () => {
  const base = mkdtempSync(join(tmpdir(), 'looma-sandbox-base-'));
  try {
    const first = createSandboxWorkdir('mcp-stub', base);
    const second = createSandboxWorkdir('mcp-stub', base);
    try {
      assert.notEqual(first.path, base);
      assert.notEqual(first.path, tmpdir());
      assert.equal(dirname(first.path), join(base, SANDBOX_WORKDIR_PARENT));
      assert.match(basename(first.path), /^mcp-stub-[0-9a-f]{8}-/);
      assert.notEqual(first.path, second.path,
        'concurrent instances of one server never share a directory');
      assert.equal(statSync(first.path).isDirectory(), true);
      if (process.platform !== 'win32') {
        assert.equal(statSync(first.path).mode & 0o777, 0o700, 'owner-only');
        assert.equal(statSync(join(base, SANDBOX_WORKDIR_PARENT)).mode & 0o777, 0o700);
      }
    } finally {
      first.dispose();
      second.dispose();
    }
    assert.equal(existsSync(first.path), false, 'dispose removes the directory');
    assert.equal(existsSync(second.path), false);
    first.dispose(); // disposing twice is a no-op, not an error
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('sandbox: a hostile owner id cannot traverse out of the sandbox parent', () => {
  for (const id of ['../../evil', '..\\..\\evil', '/etc/passwd', '..', '.', '', 'a/b', 'CON', 'x'.repeat(200)]) {
    const name = sandboxWorkdirName(id);
    assert.doesNotMatch(name, /[/\\]/, `${JSON.stringify(id)} sanitises to one path segment`);
    assert.notEqual(name, '.');
    assert.notEqual(name, '..');
    assert.ok(name.length <= 57, 'the name stays bounded');
  }
  assert.notEqual(sandboxWorkdirName('a/b'), sandboxWorkdirName('a-b'),
    'ids that sanitise alike still get different directories');
  const base = mkdtempSync(join(tmpdir(), 'looma-sandbox-base-'));
  try {
    const workdir = createSandboxWorkdir('../../evil', base);
    try {
      assert.equal(dirname(workdir.path), join(base, SANDBOX_WORKDIR_PARENT),
        'the created directory stays inside the sandbox parent');
    } finally {
      workdir.dispose();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('sandbox: a pre-planted symlink parent is refused, not followed', {
  skip: process.platform === 'win32',
}, () => {
  const base = mkdtempSync(join(tmpdir(), 'looma-sandbox-base-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'looma-sandbox-elsewhere-'));
  try {
    symlinkSync(elsewhere, join(base, SANDBOX_WORKDIR_PARENT));
    assert.throws(
      () => createSandboxWorkdir('mcp-stub', base),
      SandboxUnavailableError,
      'another local user pre-planting the parent must fail closed',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('sandbox: windows profile is per owner, stable, and carries no raw id', () => {
  assert.equal(sandboxProfileName('mcp-stub'), sandboxProfileName('mcp-stub'));
  assert.notEqual(sandboxProfileName('mcp-stub'), sandboxProfileName('plugin-echo'),
    'one owner\'s ACL grants must not become every sandboxed child\'s');
  assert.doesNotMatch(sandboxProfileName('../../evil'), /evil|[/\\]/);
  assert.ok(sandboxProfileName('x'.repeat(500)).length <= 64);
  const wrapped = resolveSandboxedSpawn({
    command: 'C:\\node.exe', args: [], workdir: 'C:\\work', platform: 'win32',
    homeDir: 'C:\\Users\\x', ownerId: 'mcp-stub',
    helperPath: 'C:\\app\\resources\\sandbox-helper.exe', exists: () => true,
  });
  const profileAt = wrapped.args.indexOf('--profile');
  assert.equal(wrapped.args[profileAt + 1], sandboxProfileName('mcp-stub'));
});

test('sandbox: a sandboxed plugin with no workdir runs in a private directory', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, async () => {
  const { PluginAgentAdapter } = await import('../src/core/plugins/plugin-adapter.ts');
  const { parsePluginManifest, PLUGIN_PROTOCOL_VERSION } = await import('../src/core/plugins/manifest.ts');
  const { fileURLToPath } = await import('node:url');
  const fixture = fileURLToPath(new URL('./fixtures/plugin-echo.mjs', import.meta.url));
  const parsed = parsePluginManifest({
    api: PLUGIN_PROTOCOL_VERSION, id: 'test.echo', name: 'Fixture', version: '1.0.0',
    command: process.execPath, args: [fixture, 'env'], capabilities: ['chat'],
  });
  const adapter = new PluginAgentAdapter({
    record: { ...parsed, enabled: true, installedAt: 1, updatedAt: 1, commandPin: null, sandboxed: true },
  });
  const reply = await adapter.invoke({
    agentId: 'agent-1', prompt: 'hi', context: 'hi', skills: [], memories: [], remainingTokens: null,
  });
  const seen = JSON.parse(reply.body) as { cwd: string; tmpdir: string | null };
  assert.notEqual(seen.cwd, tmpdir(), 'the default sandbox cwd is not the temp root');
  assert.equal(basename(dirname(seen.cwd)), SANDBOX_WORKDIR_PARENT);
  assert.match(basename(seen.cwd), /^plugin-test\.echo-[0-9a-f]{8}-/);
  assert.equal(seen.tmpdir, seen.cwd);
  assert.equal(existsSync(seen.cwd), false, 'the private directory is removed after the turn');
});
