// looma-node daemon: auth, tool boundaries, audit, and the real wire
// compatibility check against looma's own HTTP MCP client (fa2155f shipped
// with only a mocked fetch; here listMcpTools/callMcpTool talk to a live
// node server over a loopback socket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMcpManifest } from '../src/core/mcp/manifest.ts';
import { callMcpTool, listMcpTools } from '../src/core/mcp/client.ts';
import { validateConfig, initConfig } from '../node/lib/config.mjs';
import { createNodeServer } from '../node/lib/server.mjs';
import { parseCron, cronMatches, CronError } from '../node/lib/cron.mjs';

const TOKEN = 'test-token-that-is-long-enough-0123456789';

/**
 * Whether this process may create file symlinks at all.
 *
 * Windows answers `symlink()` with EPERM unless the user is elevated or Developer
 * Mode is on, and the escape case below cannot be arranged without them. The OS is
 * asked rather than the platform guessed, the same way the sandbox cases probe for
 * bubblewrap, so the case still runs on a Windows machine that does allow symlinks.
 */
const SYMLINKS_ALLOWED = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'looma-symlink-probe-'));
  try {
    symlinkSync(join(probe, 'target.txt'), join(probe, 'link.txt'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'looma-node-'));
  const shared = join(dir, 'shared');
  mkdirSync(shared);
  writeFileSync(join(shared, 'hello.txt'), 'hello node');
  writeFileSync(join(dir, 'secret.txt'), 'outside the root');
  return { dir, shared };
}

function makeConfig(dir: string, overrides: Record<string, unknown> = {}) {
  return validateConfig({
    listen: { host: '127.0.0.1', port: 0 },
    token: TOKEN,
    dataDir: join(dir, 'data'),
    tools: { system: true, files: true, schedule: true, ha: false },
    files: { root: join(dir, 'shared') },
    schedule: {
      commands: {
        echo: { command: process.execPath, fixedArgs: ['-e', 'console.log("ran")'], allowExtraArgs: false },
      },
    },
    ...overrides,
  }, dir);
}

async function withNode<T>(config: ReturnType<typeof makeConfig>, run: (base: string) => Promise<T>): Promise<T> {
  const node = createNodeServer(config);
  const address = await node.listen();
  try {
    return await run(`http://127.0.0.1:${address.port}/mcp`);
  } finally {
    await node.close();
  }
}

function loomaRecord(url: string, token = TOKEN) {
  return parseMcpManifest({
    id: 'home.node',
    name: 'Home node',
    transport: 'http',
    url,
    headers: { authorization: `Bearer ${token}` },
  });
}

async function rawPost(url: string, body: unknown, token?: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

test('looma client lists and calls node tools over real HTTP', async () => {
  const { dir } = makeWorkspace();
  await withNode(makeConfig(dir), async (url) => {
    const tools = await listMcpTools(loomaRecord(url));
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      'files.list', 'files.read', 'files.write',
      'schedule.add', 'schedule.list', 'schedule.remove',
      'system.status',
    ]);
    const write = tools.find((tool) => tool.name === 'files.write');
    assert.equal(write?.annotations?.destructive, true);
    const status = tools.find((tool) => tool.name === 'system.status');
    assert.equal(status?.annotations?.readOnly, true);

    const result = await callMcpTool(loomaRecord(url), 'system.status', {});
    assert.equal(result.isError, false);
    const parsed = JSON.parse(result.text) as { hostname: string; toolGroups: string[] };
    assert.ok(parsed.hostname);
    assert.deepEqual(parsed.toolGroups.sort(), ['files', 'schedule', 'system']);

    const read = await callMcpTool(loomaRecord(url), 'files.read', { path: 'hello.txt' });
    assert.equal(read.text, 'hello node');
  });
});

test('missing or wrong token is refused with a generic 401 and audited', async () => {
  const { dir } = makeWorkspace();
  await withNode(makeConfig(dir), async (url) => {
    const noToken = await rawPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.text, '{"error":"unauthorized"}');
    const wrong = await rawPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, 'wrong-token-wrong-token-wrong');
    assert.equal(wrong.status, 401);
    await assert.rejects(() => listMcpTools(loomaRecord(url, 'wrong-token-wrong-token-wrong')));
  });
  const audit = readFileSync(join(dir, 'data', 'audit.jsonl'), 'utf8');
  assert.ok(audit.includes('"result":"bad-token"'));
  assert.ok(!audit.includes(TOKEN));
});

test('files tools refuse traversal and symlink escapes', {
  skip: SYMLINKS_ALLOWED ? false : 'the OS refuses to create file symlinks (Windows without Developer Mode or elevation)',
}, async () => {
  const { dir, shared } = makeWorkspace();
  symlinkSync(join(dir, 'secret.txt'), join(shared, 'escape.txt'));
  symlinkSync(dir, join(shared, 'escape-dir'));
  await withNode(makeConfig(dir), async (url) => {
    for (const path of ['../secret.txt', 'escape.txt', 'escape-dir/secret.txt', '/etc/passwd']) {
      const result = await callMcpTool(loomaRecord(url), 'files.read', { path });
      assert.equal(result.isError, true, `expected refusal for ${path}`);
      assert.ok(!result.text.includes('outside the root'));
    }
    const writeEscape = await callMcpTool(loomaRecord(url), 'files.write', { path: '../pwned.txt', content: 'x' });
    assert.equal(writeEscape.isError, true);
    assert.equal(existsSync(join(dir, 'pwned.txt')), false);
    const writeOk = await callMcpTool(loomaRecord(url), 'files.write', { path: 'note.txt', content: 'inside' });
    assert.equal(writeOk.isError, false);
    assert.equal(readFileSync(join(shared, 'note.txt'), 'utf8'), 'inside');
  });
});

test('files tools refuse dangling symlinks, not just live escapes', {
  skip: SYMLINKS_ALLOWED ? false : 'the OS refuses to create file symlinks (Windows without Developer Mode or elevation)',
}, async () => {
  // Regression: `existsSync`/`realpath` follow links, so a dangling symlink
  // (target does not exist yet) looked like "no file here" and the old
  // parent check waved it through — files.write then created the target
  // outside the root. Every component is now lstat-checked.
  const { dir, shared } = makeWorkspace();
  // Dangling final component pointing outside the root at a missing target.
  symlinkSync(join(dir, 'pwned.txt'), join(shared, 'dangle.txt'));
  // Final component pointing outside at a file that does exist.
  symlinkSync(join(dir, 'secret.txt'), join(shared, 'live.txt'));
  // Intermediate directory component is a link to outside.
  symlinkSync(dir, join(shared, 'linked-dir'));
  // Dangling intermediate component: the directory it names does not exist.
  symlinkSync(join(dir, 'no-such-dir'), join(shared, 'dangle-dir'));
  // A link that stays inside the root is refused too: no component below the
  // root may be a symlink, so the rule never depends on where it points.
  symlinkSync(join(shared, 'hello.txt'), join(shared, 'inside-link.txt'));
  await withNode(makeConfig(dir), async (url) => {
    for (const path of ['dangle.txt', 'live.txt', 'linked-dir/pwned.txt', 'dangle-dir/pwned.txt', 'inside-link.txt']) {
      const write = await callMcpTool(loomaRecord(url), 'files.write', { path, content: 'escaped' });
      assert.equal(write.isError, true, `files.write must refuse ${path}`);
    }
    assert.equal(existsSync(join(dir, 'pwned.txt')), false, 'the dangling target must not be created');
    assert.equal(readFileSync(join(dir, 'secret.txt'), 'utf8'), 'outside the root', 'the live target must not be overwritten');
    assert.equal(readFileSync(join(shared, 'hello.txt'), 'utf8'), 'hello node');

    for (const path of ['dangle.txt', 'live.txt', 'linked-dir/secret.txt', 'inside-link.txt']) {
      const read = await callMcpTool(loomaRecord(url), 'files.read', { path });
      assert.equal(read.isError, true, `files.read must refuse ${path}`);
      assert.ok(!read.text.includes('outside the root'));
    }
    for (const path of ['linked-dir', 'dangle-dir']) {
      const list = await callMcpTool(loomaRecord(url), 'files.list', { path });
      assert.equal(list.isError, true, `files.list must refuse ${path}`);
    }
    // Ordinary paths still work, including creating a new file and listing
    // the root that merely contains the links.
    const writeOk = await callMcpTool(loomaRecord(url), 'files.write', { path: 'note.txt', content: 'inside' });
    assert.equal(writeOk.isError, false);
    const listOk = await callMcpTool(loomaRecord(url), 'files.list', { path: '.' });
    assert.equal(listOk.isError, false);
  });
});

test('schedule only runs whitelisted commands and persists jobs', async () => {
  const { dir } = makeWorkspace();
  await withNode(makeConfig(dir), async (url) => {
    const refused = await callMcpTool(loomaRecord(url), 'schedule.add', {
      name: 'evil', cron: '* * * * *', command: 'rm',
    });
    assert.equal(refused.isError, true);
    assert.ok(refused.text.includes('not whitelisted'));

    const extraArgs = await callMcpTool(loomaRecord(url), 'schedule.add', {
      name: 'sneaky', cron: '* * * * *', command: 'echo', args: ['; rm -rf /'],
    });
    assert.equal(extraArgs.isError, true);

    const badCron = await callMcpTool(loomaRecord(url), 'schedule.add', {
      name: 'bad', cron: 'not a cron', command: 'echo',
    });
    assert.equal(badCron.isError, true);

    const added = await callMcpTool(loomaRecord(url), 'schedule.add', {
      name: 'nightly', cron: '30 3 * * *', command: 'echo',
    });
    assert.equal(added.isError, false);
    const job = JSON.parse(added.text) as { id: string };
    const listed = await callMcpTool(loomaRecord(url), 'schedule.list', {});
    assert.ok(listed.text.includes('nightly'));
    const removed = await callMcpTool(loomaRecord(url), 'schedule.remove', { id: job.id });
    assert.equal(removed.isError, false);
  });
  const jobs = JSON.parse(readFileSync(join(dir, 'data', 'schedule-jobs.json'), 'utf8')) as unknown[];
  assert.deepEqual(jobs, []);
});

test('audit log hashes arguments instead of recording them', async () => {
  const { dir } = makeWorkspace();
  await withNode(makeConfig(dir), async (url) => {
    await callMcpTool(loomaRecord(url), 'files.write', { path: 'diary.txt', content: 'my secret diary' });
  });
  const audit = readFileSync(join(dir, 'data', 'audit.jsonl'), 'utf8');
  assert.ok(audit.includes('"tool":"files.write"'));
  assert.ok(audit.includes('"argsHash"'));
  assert.ok(!audit.includes('my secret diary'));
});

test('only enabled tool groups exist; ha stays absent until configured', async () => {
  const { dir } = makeWorkspace();
  const config = makeConfig(dir, { tools: { system: true, files: false, schedule: false, ha: false } });
  await withNode(config, async (url) => {
    const tools = await listMcpTools(loomaRecord(url));
    assert.deepEqual(tools.map((tool) => tool.name), ['system.status']);
    await assert.rejects(() => callMcpTool(loomaRecord(url), 'ha.states', {}), /unknown tool/);
  });
});

test('config validation refuses unsafe shapes and --init never overwrites', () => {
  const { dir } = makeWorkspace();
  assert.throws(
    () => validateConfig({ token: 'short' }, dir),
    /at least 24 characters/,
  );
  assert.throws(
    () => validateConfig({ token: TOKEN, tools: { ha: true }, ha: { baseUrl: '', token: '' } }, dir),
    /ha\.baseUrl/,
  );
  assert.throws(
    () => validateConfig({ token: TOKEN, tools: { schedule: true }, schedule: { commands: {} } }, dir),
    /whitelist at least one command/,
  );
  const path = join(dir, 'looma-node.json');
  const created = initConfig(path);
  assert.ok(created.token.length >= 24);
  assert.throws(() => initConfig(path), /already exists/);
});

test('cron parser matches fields, steps and the dom/dow rule', () => {
  const every15 = parseCron('*/15 * * * *');
  assert.equal(cronMatches(every15, new Date(2026, 11, 27, 10, 30)), true);
  assert.equal(cronMatches(every15, new Date(2026, 11, 27, 10, 31)), false);
  const weekdayMorning = parseCron('0 9 * * 1-5');
  assert.equal(cronMatches(weekdayMorning, new Date(2026, 11, 28, 9, 0)), true); // Monday
  assert.equal(cronMatches(weekdayMorning, new Date(2026, 11, 27, 9, 0)), false); // Sunday
  const domOrDow = parseCron('0 0 1 * 1');
  assert.equal(cronMatches(domOrDow, new Date(2026, 11, 28, 0, 0)), true); // Monday, not the 1st
  assert.throws(() => parseCron('61 * * * *'), CronError);
  assert.throws(() => parseCron('* * * *'), CronError);
  assert.throws(() => parseCron('@daily'), CronError);
});
