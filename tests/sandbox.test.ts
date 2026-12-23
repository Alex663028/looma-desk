// The opt-in OS sandbox: wrapper construction per platform, fail-closed where
// no sandbox exists, and a real bubblewrap run proving home is hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSandboxedSpawn, SandboxUnavailableError } from '../src/core/sandbox.ts';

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
});

test('sandbox: a workdir at or above home is refused, in manifest and at spawn', async () => {
  const { isUnsafeWorkdir } = await import('../src/core/sandbox.ts');
  assert.equal(isUnsafeWorkdir('/home/x', '/home/x'), true);
  assert.equal(isUnsafeWorkdir('/home', '/home/x'), true);
  assert.equal(isUnsafeWorkdir('/', '/home/x'), true);
  assert.equal(isUnsafeWorkdir('/home/x/work', '/home/x'), false);
  assert.throws(
    () => resolveSandboxedSpawn({
      command: '/usr/bin/node', args: [], workdir: homedir(), platform: 'linux', exists: () => true,
    }),
    /re-expose/,
  );
  const { parseMcpManifest } = await import('../src/core/mcp/manifest.ts');
  assert.throws(
    () => parseMcpManifest({ id: 'x', command: process.execPath, workdir: homedir() }),
    /workdir must not be the home directory/,
  );
});
