// MCP tool servers: manifest rules, process isolation, tool listing and calls.
//
// The fixture in tests/fixtures/mcp-stub.mjs is a real child process speaking the
// protocol, including the noisy parts (notifications, server-initiated requests,
// pagination) and the hostile parts (bad lines, crashes, hangs, protocol errors).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MCP_LIMITS,
  McpManifestError,
  parseMcpManifest,
} from '../src/core/mcp/manifest.ts';
import { mcpEnvironment, resolveMcpSpawn, type McpSpawn } from '../src/core/mcp/client.ts';
import { McpError, McpRegistry } from '../src/core/mcp/registry.ts';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const STUB = fileURLToPath(new URL('./fixtures/mcp-stub.mjs', import.meta.url));
const NODE = process.execPath;

function stubManifest(mode = 'normal', overrides: Record<string, unknown> = {}) {
  return {
    id: 'stub',
    name: 'Stub server',
    command: NODE,
    args: [STUB, mode],
    ...overrides,
  };
}

// Installing records the declaration but starts disabled; tests that exercise a
// live server enable it explicitly, the way a person now has to.
function installEnabled(registry: McpRegistry, manifest: Record<string, unknown>): void {
  const record = registry.install(manifest);
  registry.setEnabled(record.serverId, true);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'looma-mcp-'));
}

// --- manifest -----------------------------------------------------------------

test('mcp: manifest defaults name and timeout and keeps declared fields', () => {
  const workdir = tempDir();
  try {
    const parsed = parseMcpManifest({
      id: 'local.tools',
      command: NODE,
      args: ['--version'],
      workdir,
      env: { TOKEN_NAME: 'allowed-because-explicit' },
    });
    assert.equal(parsed.serverId, 'local.tools');
    assert.equal(parsed.name, 'local.tools');
    assert.equal(parsed.command, NODE);
    assert.deepEqual(parsed.args, ['--version']);
    assert.equal(parsed.workdir, workdir);
    assert.deepEqual(parsed.env, { TOKEN_NAME: 'allowed-because-explicit' });
    assert.equal(parsed.timeoutMs, MCP_LIMITS.defaultTimeoutMs);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test('mcp: manifest refuses bad fields by name, reporting all problems at once', () => {
  assert.throws(() => parseMcpManifest(null), McpManifestError);
  assert.throws(
    () => parseMcpManifest({ id: 'Bad Id', command: 'node', args: [1], timeoutMs: 5 }),
    (error: unknown) => {
      assert.ok(error instanceof McpManifestError);
      assert.equal(error.safeToDisplay, true);
      assert.match(error.message, /id must be/);
      assert.match(error.message, /command must be an absolute path/);
      assert.match(error.message, /args\[0\] is not a string/);
      assert.match(error.message, /timeoutMs must be/);
      return true;
    },
  );
  assert.throws(
    () => parseMcpManifest({ id: 'missing', command: join(tempDir(), 'does-not-exist.exe') }),
    /command does not exist/,
  );
  assert.throws(
    () => parseMcpManifest({ id: 'workdir', command: NODE, workdir: 'relative' }),
    /workdir must be an absolute path/,
  );
  assert.throws(
    () => parseMcpManifest({ id: 'env', command: NODE, env: { 'BAD-KEY': 'x' } }),
    /not a valid variable name/,
  );
  assert.throws(
    () => parseMcpManifest({ id: 'env2', command: NODE, env: { GOOD: 2 } }),
    /must be a string/,
  );
});

// --- environment --------------------------------------------------------------

test('mcp: the inherited environment drops secret-shaped names but keeps ordinary ones', () => {
  const env = mcpEnvironment({
    PATH: '/bin',
    HOME: '/home/u',
    OPENAI_API_KEY: 'sk-secret',
    GITHUB_TOKEN: 'ghp-secret',
    DB_PASSWORD: 'pw',
    LOOMA_TEST_SECRET: 'shh',
    LOOMA_STUB_ALLOWED: 'yes',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.LOOMA_STUB_ALLOWED, 'yes');
  assert.equal('OPENAI_API_KEY' in env, false);
  assert.equal('GITHUB_TOKEN' in env, false);
  assert.equal('DB_PASSWORD' in env, false);
  assert.equal('LOOMA_TEST_SECRET' in env, false);
});

// --- launch rules -------------------------------------------------------------

test('mcp: only Windows .cmd and .bat shims are routed through cmd.exe', () => {
  const exe = resolveMcpSpawn({ command: 'C:\\Program Files\\nodejs\\node.exe', args: ['server.js', 'a b'] }, 'win32', 'C:\\Windows\\cmd.exe');
  assert.equal(exe.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(exe.args, ['server.js', 'a b']);
  assert.equal(exe.windowsVerbatimArguments, false);

  const posix = resolveMcpSpawn({ command: '/usr/bin/npx', args: ['-y', 'server'] }, 'linux');
  assert.equal(posix.command, '/usr/bin/npx');
  assert.deepEqual(posix.args, ['-y', 'server']);
  assert.equal(posix.windowsVerbatimArguments, false);

  // On other systems a .cmd name is just a file name; no shell is involved.
  const linuxShim = resolveMcpSpawn({ command: '/opt/tool.cmd', args: ['a&b'] }, 'linux');
  assert.equal(linuxShim.command, '/opt/tool.cmd');
  assert.equal(linuxShim.windowsVerbatimArguments, false);

  const shim = resolveMcpSpawn(
    { command: 'C:\\Users\\me\\AppData\\Roaming\\npm\\mcp.cmd', args: ['server.js', '--flag', 'value with space'] },
    'win32',
    'C:\\Windows\\System32\\cmd.exe',
  );
  const line = '"C:\\Users\\me\\AppData\\Roaming\\npm\\mcp.cmd" "server.js" "--flag" "value with space"';
  assert.equal(shim.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(shim.args, ['/d', '/s', '/c', `"${line}"`]);
  assert.equal(shim.windowsVerbatimArguments, true);

  const upper = resolveMcpSpawn({ command: 'C:\\Tools\\RUN.BAT', args: [] }, 'win32');
  assert.equal(upper.command, 'cmd.exe');
  assert.equal(upper.windowsVerbatimArguments, true);
});

test('mcp: a Windows shim refuses arguments cmd.exe could reinterpret', () => {
  const shim = 'C:\\Users\\me\\npm\\mcp.cmd';
  for (const bad of ['a&calc', 'a|b', 'a<b', 'a>b', 'a^b', '%PATH%', 'say "hi"', 'two\nlines', 'cr\r']) {
    assert.throws(
      () => resolveMcpSpawn({ command: shim, args: [bad] }, 'win32'),
      (error: unknown) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, 'configuration');
        assert.equal(error.safeToDisplay, true);
        assert.match(error.message, /cmd\.exe would interpret/);
        return true;
      },
      `argument ${JSON.stringify(bad)} should be refused`,
    );
  }
  // An unsafe value in a plain executable's args is not our business: no shell parses it.
  const exe = resolveMcpSpawn({ command: 'C:\\Tools\\node.exe', args: ['a&b'] }, 'win32');
  assert.deepEqual(exe.args, ['a&b']);
});

test('mcp: on Windows a real .cmd shim opens a session through cmd.exe', { skip: process.platform !== 'win32' }, async () => {
  const dir = tempDir();
  try {
    copyFileSync(STUB, join(dir, 'stub.mjs'));
    const shim = join(dir, 'stub.cmd');
    // cmd.exe reads a batch file in the console's OEM code page, so a UTF-8 path that
    // contains non-ASCII characters (a Node install under `C:\Users\张三\...`) is
    // mangled before the executable is even started. Switching to UTF-8 on the first
    // line makes the rest of the file readable on every Windows locale.
    writeFileSync(shim, `@echo off\r\nchcp 65001 >nul\r\n"${NODE}" "%~dp0stub.mjs" %*\r\n`);
    const registry = new McpRegistry();
    installEnabled(registry, { id: 'shim', command: shim, args: ['normal'] });
    const tools = await registry.tools('shim');
    assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail', 'env']);
    const result = await registry.call('shim', 'echo', { text: 'from shim' });
    assert.equal(result.text, 'echo:from shim');
    assert.equal(result.isError, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp: a finishing session does not erase the tracking set of the session that replaced it', async () => {
  interface FakeChild extends EventEmitter {
    stdout: EventEmitter & { setEncoding: (encoding: string) => void };
    stderr: EventEmitter & { setEncoding: (encoding: string) => void };
    stdin: EventEmitter & { write: (chunk: string) => boolean };
    kill: () => boolean;
    killed: boolean;
  }
  const children: FakeChild[] = [];
  const spawn = (() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      stdin: Object.assign(new EventEmitter(), { write: () => true }),
      killed: false,
    }) as unknown as FakeChild;
    child.kill = () => { child.killed = true; return true; };
    children.push(child);
    return child;
  }) as unknown as McpSpawn;

  const registry = new McpRegistry({ spawn });
  installEnabled(registry, stubManifest('normal', { timeoutMs: 1_000 }));
  const first = registry.tools('stub');
  assert.equal(children.length, 1);
  // Disable aborts the first session and drops its set; enabling and starting a new
  // call registers a fresh set before the aborted session's finally block runs.
  registry.setEnabled('stub', false);
  registry.setEnabled('stub', true);
  const second = registry.tools('stub');
  assert.equal(children.length, 2);

  await assert.rejects(first, (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'cancelled');
    return true;
  });
  assert.equal(children[0]?.killed, true);

  // If the first session's cleanup had deleted the map entry by key, this disable
  // would find nothing to abort and the second call would linger until its timeout.
  registry.setEnabled('stub', false);
  await assert.rejects(second, (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'cancelled');
    return true;
  });
  assert.equal(children[1]?.killed, true);
});

test('mcp: a caller abort signal kills the in-flight session', async () => {
  interface FakeChild extends EventEmitter {
    stdout: EventEmitter & { setEncoding: (encoding: string) => void };
    stderr: EventEmitter & { setEncoding: (encoding: string) => void };
    stdin: EventEmitter & { write: (chunk: string) => boolean };
    kill: () => boolean;
    killed: boolean;
  }
  const children: FakeChild[] = [];
  const spawn = (() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      stdin: Object.assign(new EventEmitter(), { write: () => true }),
      killed: false,
    }) as unknown as FakeChild;
    child.kill = () => { child.killed = true; return true; };
    children.push(child);
    return child;
  }) as unknown as McpSpawn;

  const registry = new McpRegistry({ spawn });
  installEnabled(registry, stubManifest('normal', { timeoutMs: 60_000 }));

  // An already-aborted signal refuses before any process is spawned.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(registry.call('stub', 'echo', {}, preAborted.signal), (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'cancelled');
    return true;
  });
  assert.equal(children.length, 0, 'no session starts for a turn that is already cancelled');

  // Aborting mid-call kills the child instead of leaving the side effect
  // running until the session timeout.
  const controller = new AbortController();
  const pending = registry.call('stub', 'echo', { text: 'x' }, controller.signal);
  assert.equal(children.length, 1);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'cancelled');
    return true;
  });
  assert.equal(children[0]?.killed, true);
});

// --- registry and real process ------------------------------------------------

test('mcp: installing the same id twice is refused and remove reports what happened', () => {
  const registry = new McpRegistry();
  const installed = registry.install(stubManifest());
  assert.equal(installed.enabled, false, 'a freshly installed server starts disabled');
  assert.throws(() => registry.install(stubManifest()), (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'duplicate');
    return true;
  });
  assert.equal(registry.remove('missing').removed, false);
  assert.equal(registry.remove('stub').removed, true);
  assert.equal(registry.get('stub'), undefined);
});

test('mcp: a disabled server refuses tool listing and calls', async () => {
  const registry = new McpRegistry();
  registry.install(stubManifest());
  await assert.rejects(registry.tools('stub'), (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'disabled');
    assert.equal(error.safeToDisplay, true);
    return true;
  });
  await assert.rejects(
    registry.call('stub', 'echo', { text: 'x' }),
    /disabled/,
  );
  assert.throws(() => registry.setEnabled('missing', true), /Unknown MCP server/);
  await assert.rejects(registry.tools('missing'), /Unknown MCP server/);
});

test('mcp: tools lists every page and ignores notifications and server requests', async () => {
  const registry = new McpRegistry();
  installEnabled(registry, stubManifest('normal'));
  const tools = await registry.tools('stub');
  assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail', 'env']);
  assert.equal(tools[0]?.description, 'Echo the text back');
  assert.deepEqual(tools[0]?.inputSchema, { type: 'object', properties: { text: { type: 'string' } } });
});

test('mcp: calling a tool returns its text, flags tool errors and rejects unknown tools', async () => {
  const registry = new McpRegistry();
  installEnabled(registry, stubManifest('normal'));
  const ok = await registry.call('stub', 'echo', { text: 'hello' });
  assert.equal(ok.isError, false);
  assert.equal(ok.text, 'echo:hello');

  const failed = await registry.call('stub', 'fail', {});
  assert.equal(failed.isError, true);
  assert.match(failed.text, /tool failed on purpose/);

  await assert.rejects(
    registry.call('stub', 'missing', {}),
    (error: unknown) => {
      assert.ok(error instanceof McpError);
      assert.match(error.message, /unknown tool/);
      assert.equal(error.safeToDisplay, true);
      return true;
    },
  );
});

test('mcp: the child sees ordinary inherited variables but not secret-shaped ones', async () => {
  const previousSecret = process.env.LOOMA_TEST_SECRET;
  const previousAllowed = process.env.LOOMA_STUB_ALLOWED;
  process.env.LOOMA_TEST_SECRET = 'inherited-secret';
  process.env.LOOMA_STUB_ALLOWED = 'inherited-allowed';
  try {
    const registry = new McpRegistry();
    installEnabled(registry, stubManifest('normal'));
    const result = await registry.call('stub', 'env', {});
    const seen = JSON.parse(result.text) as { secret: string | null; allowed: string | null; hasPath: boolean };
    assert.equal(seen.secret, null, 'secret-shaped inherited variable is filtered');
    assert.equal(seen.allowed, 'inherited-allowed');
    assert.equal(seen.hasPath, true);
  } finally {
    if (previousSecret === undefined) delete process.env.LOOMA_TEST_SECRET;
    else process.env.LOOMA_TEST_SECRET = previousSecret;
    if (previousAllowed === undefined) delete process.env.LOOMA_STUB_ALLOWED;
    else process.env.LOOMA_STUB_ALLOWED = previousAllowed;
  }
});

test('mcp: a server may be given an explicit environment through its manifest', async () => {
  const registry = new McpRegistry();
  installEnabled(registry, stubManifest('normal', { env: { LOOMA_TEST_SECRET: 'declared-on-purpose' } }));
  const result = await registry.call('stub', 'env', {});
  const seen = JSON.parse(result.text) as { secret: string | null };
  assert.equal(seen.secret, 'declared-on-purpose', 'an explicit manifest value is passed through');
});

test('mcp: protocol noise fails with a displayable error instead of hanging or leaking', async () => {
  const cases: { mode: string; pattern: RegExp; timeoutMs?: number }[] = [
    { mode: 'badline', pattern: /not JSON/i },
    { mode: 'die', pattern: /exited|closed|crashed|stopped|ended/i },
    { mode: 'error', pattern: /listing failed on purpose/ },
    { mode: 'slow', pattern: /timed out|timeout|did not answer/i, timeoutMs: 1_000 },
  ];
  for (const item of cases) {
    const registry = new McpRegistry();
    installEnabled(registry, stubManifest(item.mode, item.timeoutMs ? { timeoutMs: item.timeoutMs } : {}));
    await assert.rejects(
      registry.tools('stub'),
      (error: unknown) => {
        assert.ok(error instanceof McpError, `${item.mode} should raise McpError`);
        assert.equal(error.safeToDisplay, true, `${item.mode} error is safe to display`);
        assert.match(error.message, item.pattern, `${item.mode}: ${error.message}`);
        return true;
      },
    );
  }
});

test('mcp: restore revalidates stored records and treats missing enabled as off', () => {
  const registry = new McpRegistry();
  const restored = registry.restore([
    { ...stubManifest('normal'), enabled: true, installedAt: 10, updatedAt: 20 },
    { ...stubManifest('normal', { id: 'off-by-default' }) },
    { id: 'bad-path', command: 'relative-command', enabled: true },
    'not an object',
  ]);
  assert.equal(restored, 2, 'invalid rows are dropped');
  assert.equal(registry.get('stub')?.enabled, true);
  assert.equal(registry.get('off-by-default')?.enabled, false);
  assert.equal(registry.get('bad-path'), undefined);
  assert.equal(registry.list().length, 2);
});

// --- host wiring, persistence and HTTP error surface --------------------------

test('mcp: host channels install, enable, list tools, call, persist across restart and remove', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'state.sqlite');
  const host = new AppHost({ dbPath });
  try {
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.mcpInstall, { document: '{not json', confirm: true }),
      (error: unknown) => {
        assert.ok(error instanceof McpError);
        assert.match(error.message, /not valid JSON/);
        assert.equal(error.safeToDisplay, true);
        return true;
      },
    );

    const record = await host.dispatch(IPC_CHANNELS.mcpInstall, {
      document: JSON.stringify(stubManifest('normal', { env: { LOOMA_TEST_SECRET: 'declared-on-purpose' } })), confirm: true,
    }) as { serverId: string; enabled: boolean; envKeys: string[] };
    assert.equal(record.serverId, 'stub');
    assert.equal(record.enabled, false, 'installing does not enable the server');
    // Secrets stay in the host: channels answering the renderer carry env names
    // only, never the values the person typed into the manifest.
    assert.deepEqual(record.envKeys, ['LOOMA_TEST_SECRET']);
    assert.equal(JSON.stringify(record).includes('declared-on-purpose'), false);
    const listed = await host.dispatch(IPC_CHANNELS.mcpList, undefined);
    assert.equal(JSON.stringify(listed).includes('declared-on-purpose'), false,
      'mcpList must not hand env values to the renderer');
    await assert.rejects(host.dispatch(IPC_CHANNELS.mcpTools, { serverId: 'stub' }), /disabled/);
    assert.equal((listed as unknown[]).length, 1);

    await host.dispatch(IPC_CHANNELS.mcpEnable, { serverId: 'stub', enabled: false });
    await assert.rejects(host.dispatch(IPC_CHANNELS.mcpTools, { serverId: 'stub' }), /disabled/);
    await host.dispatch(IPC_CHANNELS.mcpEnable, { serverId: 'stub', enabled: true });

    const tools = await host.dispatch(IPC_CHANNELS.mcpTools, { serverId: 'stub' }) as { name: string }[];
    assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail', 'env']);

    const called = await host.dispatch(IPC_CHANNELS.mcpCall, {
      serverId: 'stub', tool: 'echo', args: { text: 'from host' }, confirm: true,
    }) as { text: string; isError: boolean };
    assert.equal(called.text, 'echo:from host');
    assert.equal(called.isError, false);

    await assert.rejects(
      host.dispatch(IPC_CHANNELS.mcpCall, { serverId: 'stub', tool: 'echo', args: ['not', 'an', 'object'] } as never),
      /JSON object/,
    );
  } finally {
    host.close();
  }

  const reopened = new AppHost({ dbPath });
  try {
    assert.ok(reopened.restore() > 0);
    const servers = reopened.mcp.list();
    assert.equal(servers.length, 1, 'installed server persists across restart');
    assert.equal(servers[0]?.serverId, 'stub');
    assert.equal(servers[0]?.enabled, true);
    // The manual call above left an audit row, and it survives the restart.
    const audit = await reopened.dispatch(IPC_CHANNELS.mcpAudit, undefined) as {
      actor: string; serverId: string; tool: string; outcome: string; argsSha256: string;
    }[];
    assert.equal(audit.length, 1);
    assert.deepEqual(
      [audit[0]?.actor, audit[0]?.serverId, audit[0]?.tool, audit[0]?.outcome],
      ['local', 'stub', 'echo', 'ok'],
    );
    assert.match(audit[0]?.argsSha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(audit).includes('from host'), false, 'arguments are hashed, not stored');
    const removed = await reopened.dispatch(IPC_CHANNELS.mcpRemove, { serverId: 'stub' }) as { removed: boolean };
    assert.equal(removed.removed, true);
    assert.equal(reopened.mcp.list().length, 0);
    const again = await reopened.dispatch(IPC_CHANNELS.mcpRemove, { serverId: 'stub' }) as { removed: boolean };
    assert.equal(again.removed, false);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp: the local HTTP API shows a configuration error verbatim, not request failed', async () => {
  const dir = tempDir();
  const staticDir = join(dir, 'renderer');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>x</body></html>');
  const host = new AppHost({ dbPath: ':memory:' });
  const token = 'MCP-TEST-TOKEN';
  const server = new WebServer(host, { staticDir, port: 0, localToken: token });
  try {
    const addr = await server.start();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-looma-local-token': token },
      body: JSON.stringify({ channel: IPC_CHANNELS.mcpInstall, payload: { document: '{not json', confirm: true } }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { error?: string };
    assert.match(body.error ?? '', /not valid JSON/);
  } finally {
    await server.stop();
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp: env values are sealed into the credential store, not the database', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'state.sqlite');
  // A persistent credential store double: same map across the restart, like the
  // sealed file the shell supplies.
  const secrets = new Map<string, string>();
  const credentials = {
    persistent: true,
    get: (ref: string) => secrets.get(ref) ?? null,
    set: (ref: string, secret: string) => { secrets.set(ref, secret); },
    remove: (ref: string) => { secrets.delete(ref); },
    list: () => [...secrets.keys()],
  };
  const host = new AppHost({ dbPath, credentials });
  try {
    await host.dispatch(IPC_CHANNELS.mcpInstall, {
      document: JSON.stringify(stubManifest('normal', { env: { LOOMA_TEST_SECRET: 'sealed-on-purpose' } })), confirm: true,
    });
    assert.equal(
      readFileSync(dbPath).includes('sealed-on-purpose'),
      false,
      'the database row must not contain the env value',
    );
    assert.ok(secrets.has('mcp-env:stub:LOOMA_TEST_SECRET'), 'the value lives in the credential store');
  } finally {
    host.close();
  }

  const reopened = new AppHost({ dbPath, credentials });
  try {
    reopened.restore();
    await reopened.dispatch(IPC_CHANNELS.mcpEnable, { serverId: 'stub', enabled: true });
    const result = await reopened.dispatch(IPC_CHANNELS.mcpCall, {
      serverId: 'stub', tool: 'env', args: {}, confirm: true,
    }) as { text: string };
    const seen = JSON.parse(result.text) as { secret: string | null };
    assert.equal(seen.secret, 'sealed-on-purpose', 'the server still receives its env after a restart');

    // Removing the server prunes its credential refs on the next save.
    await reopened.dispatch(IPC_CHANNELS.mcpRemove, { serverId: 'stub' });
    assert.equal(secrets.has('mcp-env:stub:LOOMA_TEST_SECRET'), false);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp: a manifest may not set launch-hijacking env variables', () => {
  for (const key of ['PATH', 'COMSPEC', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES']) {
    assert.throws(
      () => parseMcpManifest(stubManifest('normal', { env: { [key]: 'x' } })),
      /may not be set by a manifest/,
      `${key} must be refused`,
    );
  }
});

test('mcp: the inherited environment drops private, cookie and database names', () => {
  const env = mcpEnvironment({
    PRIVATE_KEY: 'x', SESSION_COOKIE: 'x', DATABASE_URL: 'x', PWD: '/home/x',
    ORDINARY: 'kept',
  });
  assert.deepEqual(Object.keys(env), ['ORDINARY']);
});

test('mcp: manual console call passes the destructive approval gate (0.8.11)', async () => {
  const host = new AppHost({ dbPath: ':memory:' });
  try {
    await host.dispatch(IPC_CHANNELS.mcpInstall, {
      document: JSON.stringify(stubManifest('normal')), confirm: true,
    });
    await host.dispatch(IPC_CHANNELS.mcpEnable, { serverId: 'stub', enabled: true });
    // `fail` is destructiveHint: the manual call must wait for approval, and
    // denying it must refuse execution (previously it ran straight through).
    const denied = host.dispatch(IPC_CHANNELS.mcpCall, {
      serverId: 'stub', tool: 'fail', args: {}, confirm: true,
    }) as Promise<unknown>;
    const denial = assert.rejects(denied, /did not approve/);
    for (let i = 0; i < 100 && host.toolApprovals.list().length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const pending = host.toolApprovals.list();
    assert.equal(pending.length, 1, 'manual destructive call prompts');
    assert.equal(pending[0]?.agentId, 'local');
    assert.equal(pending[0]?.tool, 'fail');
    host.toolApprovals.decide(pending[0]!.id, 'deny');
    await denial;
    const audit = await host.dispatch(IPC_CHANNELS.mcpAudit, undefined) as { outcome: string }[];
    assert.equal(audit[0]?.outcome, 'approval-denied');
    // Read-only manual calls still run without a prompt.
    const ok = await host.dispatch(IPC_CHANNELS.mcpCall, {
      serverId: 'stub', tool: 'echo', args: { text: 'hi' }, confirm: true,
    }) as { text: string };
    assert.equal(ok.text, 'echo:hi');
    assert.equal(host.toolApprovals.list().length, 0);
    // An unlisted tool is refused before any session executes it.
    await assert.rejects(
      host.dispatch(IPC_CHANNELS.mcpCall, { serverId: 'stub', tool: 'nope', args: {}, confirm: true }),
      /unknown tool/,
    );
  } finally { host.close(); }
});
