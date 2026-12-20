import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { LOCAL_API_CHANNELS } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { AgentWorktree } from '../src/contracts/domain.ts';
import type { CommandResult, CommandRunner } from '../src/core/agents/agent-installer.ts';
import { WorktreeError, WorktreeManager } from '../src/core/agents/worktree-manager.ts';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '', notFound: false });

/** A runner that records git argv and answers the four commands the manager uses. */
class FakeGit implements CommandRunner {
  calls: string[][] = [];
  envs: (Record<string, string | undefined> | undefined)[] = [];
  repo: string;
  notARepo = false;
  addFails: string | null = null;
  removeFails: string | null = null;
  /** porcelain v1 -z fixture, NUL-separated */
  porcelain = '';
  /** `git diff --numstat HEAD` fixture */
  numstat = '';
  /** `git diff` text fixture */
  diffText = '';
  head = 'abc1234\n';

  constructor(repo: string) {
    this.repo = repo;
  }

  async run(command: string, args: string[], _timeout?: number, env?: Record<string, string | undefined>): Promise<CommandResult> {
    this.calls.push([command, ...args]);
    this.envs.push(env);
    if (command !== 'git') return { code: 1, stdout: '', stderr: 'not git', notFound: false };
    if (args[2] === 'rev-parse' && args[3] === '--short') return ok(this.head);
    if (args[2] === 'rev-parse') {
      return this.notARepo
        ? { code: 128, stdout: '', stderr: 'fatal: not a git repository', notFound: false }
        : ok(`${this.repo}\n`);
    }
    if (args[2] === 'worktree' && args[3] === 'add') {
      return this.addFails
        ? { code: 1, stdout: '', stderr: this.addFails, notFound: false }
        : ok();
    }
    if (args[2] === 'worktree' && args[3] === 'remove') {
      return this.removeFails
        ? { code: 1, stdout: '', stderr: this.removeFails, notFound: false }
        : ok();
    }
    if (args[2] === 'worktree' && args[3] === 'prune') return ok();
    // Read-only inspection: the fixtures below stand in for a real checkout.
    const sub = args[2] === '--no-optional-locks' ? args[3] : args[2];
    if (sub === 'status') return ok(this.porcelain);
    if (sub === 'diff' && args.includes('--numstat')) return ok(this.numstat);
    if (sub === 'diff') return ok(this.diffText);
    return { code: 1, stdout: '', stderr: 'unexpected command', notFound: false };
  }
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'looma-worktree-'));
  const root = join(base, 'worktrees');
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = new FakeGit(repo);
  let id = 0;
  const manager = new WorktreeManager({
    runner: git,
    root,
    idFactory: () => `wt${++id}`,
    clock: () => 1_000 + id,
  });
  return { base, root, repo, git, manager };
}

test('worktrees: create runs git and records an isolated path under the root', async () => {
  const { base, root, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });

    assert.equal(record.agentId, 'a1');
    assert.equal(record.repoPath, resolve(repo));
    assert.equal(record.baseRef, 'HEAD');
    assert.ok(record.path.startsWith(resolve(root)), 'path stays under the managed root');
    assert.equal(manager.list().length, 1);
    assert.deepEqual(manager.list('a2'), []);

    const add = git.calls.find((call) => call[3] === 'worktree' && call[4] === 'add');
    assert.ok(add, 'worktree add was invoked');
    assert.ok(add.includes('--detach'));
    assert.ok(add.includes(record.path));
    assert.equal(add[add.length - 1], 'HEAD');
    assert.ok(git.envs.some((env) => env?.GIT_CONFIG_KEY_0 === 'core.fsmonitor'
      && env.GIT_CONFIG_VALUE_0 === 'false'), 'repository fsmonitor is disabled for every git operation');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: a non-repository and a relative path are refused with actionable errors', async () => {
  const { base, repo, git, manager } = setup();
  try {
    git.notARepo = true;
    await assert.rejects(
      () => manager.create({ agentId: 'a1', repoPath: repo }),
      (error: unknown) => error instanceof WorktreeError && /not a git repository/i.test(error.message),
    );
    git.notARepo = false;
    await assert.rejects(
      () => manager.create({ agentId: 'a1', repoPath: 'relative/path' }),
      WorktreeError,
    );
    assert.equal(manager.list().length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: a base ref that reads as a git option is rejected', async () => {
  const { base, repo, manager } = setup();
  try {
    for (const baseRef of ['--upload-pack=evil', 'HEAD; rm -rf /', '-b']) {
      await assert.rejects(() => manager.create({ agentId: 'a1', repoPath: repo, baseRef }), WorktreeError);
    }
    assert.equal(manager.list().length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: an id with path separators cannot escape the root', async () => {
  const { base, root, repo, manager } = setup();
  try {
    const record = await manager.create({ agentId: '../../etc', repoPath: repo });
    assert.ok(record.path.startsWith(resolve(root)));
    assert.ok(!record.path.includes('..'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: the per-agent cap is enforced', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const capped = new WorktreeManager({ runner: git, root: join(base, 'capped'), maxWorktrees: 2 });
    await capped.create({ agentId: 'a1', repoPath: repo });
    await capped.create({ agentId: 'a1', repoPath: repo });
    await assert.rejects(() => capped.create({ agentId: 'a1', repoPath: repo }), /remove one first/);
    // A different agent has its own allowance.
    await capped.create({ agentId: 'a2', repoPath: repo });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: remove forgets the record even when the directory is already gone', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    assert.equal(await manager.remove('missing'), false);
    assert.equal(await manager.remove(record.id), true);
    assert.equal(manager.list().length, 0);
    const remove = git.calls.find((call) => call[3] === 'worktree' && call[4] === 'remove');
    assert.equal(remove, undefined, 'a deleted checkout is not passed to git');
    assert.ok(git.calls.some((call) => call[3] === 'worktree' && call[4] === 'prune'), 'git is still pruned');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: remove deletes a checkout that still exists', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    mkdirSync(record.path, { recursive: true });
    assert.equal(await manager.remove(record.id), true);
    const remove = git.calls.find((call) => call[3] === 'worktree' && call[4] === 'remove');
    assert.ok(remove?.includes('--force'));
    assert.ok(remove?.includes(record.path));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: restore refuses records outside the managed root', () => {
  const { base, root, repo, git, manager } = setup();
  try {
    const outside: AgentWorktree = {
      id: 'evil', agentId: 'a1', path: join(base, 'elsewhere'), repoPath: repo,
      baseRef: 'HEAD', createdAt: 1,
    };
    const inside: AgentWorktree = {
      id: 'good', agentId: 'a1', path: join(root, 'good'), repoPath: repo,
      baseRef: 'HEAD', createdAt: 2,
    };
    assert.equal(manager.restore([outside, inside]), 1);
    assert.deepEqual(manager.list().map((w) => w.id), ['good']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: a host round-trips worktree records through the database', async () => {
  const base = mkdtempSync(join(tmpdir(), 'looma-worktree-host-'));
  const dbPath = join(base, 'state.sqlite');
  const root = join(base, 'worktrees');
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = new FakeGit(repo);
  try {
    const host = new AppHost({ dbPath, worktreeRoot: root, worktreeRunner: git });
    const agent = await host.dispatch(IPC_CHANNELS.agentCreate, {
      displayName: 'Writer', persona: 'writes',
    }) as { id: string };
    const record = await host.dispatch(IPC_CHANNELS.worktreeCreate, {
      agentId: agent.id, repoPath: repo,
    }) as AgentWorktree;
    assert.equal(record.agentId, agent.id);
    assert.equal((await host.dispatch(IPC_CHANNELS.worktreeList, undefined) as AgentWorktree[]).length, 1);
    host.close();

    const reopened = new AppHost({ dbPath, worktreeRoot: root, worktreeRunner: git });
    reopened.restore();
    const restored = await reopened.dispatch(IPC_CHANNELS.worktreeList, {
      agentId: agent.id,
    }) as AgentWorktree[];
    assert.equal(restored.length, 1, 'the record survives a restart');
    assert.equal(restored[0]!.path, record.path);
    assert.deepEqual(await reopened.dispatch(IPC_CHANNELS.worktreeRemove, {
      worktreeId: restored[0]!.id,
    }), { removed: true });
    assert.equal((await reopened.dispatch(IPC_CHANNELS.worktreeList, undefined) as unknown[]).length, 0);
    reopened.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// --- read-only inspection ----------------------------------------------------

test('worktrees: status merges the index column, the worktree column and untracked files', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    // A real `git worktree add` creates the checkout; the fake runner does not.
    mkdirSync(record.path, { recursive: true });
    // ' M' unstaged, 'M ' staged, '??' untracked, 'R ' rename with its origin following.
    git.porcelain = ' M src/app.ts\u0000M  src/staged.ts\u0000?? notes.md\u0000R  src/new-name.ts\u0000src/old-name.ts\u0000';
    git.numstat = '3\t1\tsrc/app.ts\n12\t0\tsrc/staged.ts\n';
    const status = await manager.status(record.id);

    assert.equal(status.clean, false);
    assert.equal(status.truncated, false);
    assert.equal(status.head, 'abc1234');
    assert.deepEqual(status.files.map((f) => f.path), ['notes.md', 'src/app.ts', 'src/new-name.ts', 'src/staged.ts']);
    const app = status.files.find((f) => f.path === 'src/app.ts');
    assert.deepEqual(app, { path: 'src/app.ts', staged: false, unstaged: true, untracked: false, additions: 3, deletions: 1 });
    const staged = status.files.find((f) => f.path === 'src/staged.ts');
    assert.equal(staged?.staged, true);
    assert.equal(staged?.unstaged, false);
    const untracked = status.files.find((f) => f.path === 'notes.md');
    assert.deepEqual(untracked, { path: 'notes.md', staged: false, unstaged: false, untracked: true, additions: null, deletions: null });
    // A rename is reported under its new path, not as 'old -> new'.
    assert.ok(status.files.some((f) => f.path === 'src/new-name.ts'));
    assert.equal(status.files.some((f) => f.path === 'src/old-name.ts'), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: a clean worktree and a long file list are both reported honestly', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    // A real `git worktree add` creates the checkout; the fake runner does not.
    mkdirSync(record.path, { recursive: true });
    const clean = await manager.status(record.id);
    assert.equal(clean.clean, true);
    assert.deepEqual(clean.files, []);

    const many = Array.from({ length: 205 }, (_, i) => `?? f${String(i).padStart(3, '0')}.txt`).join('\u0000') + '\u0000';
    git.porcelain = many;
    const capped = await manager.status(record.id);
    assert.equal(capped.files.length, 200, 'the view is capped');
    assert.equal(capped.truncated, true, 'and it says so');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: a file diff is scoped to that path and honours the staged flag', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    // A real `git worktree add` creates the checkout; the fake runner does not.
    mkdirSync(record.path, { recursive: true });
    git.porcelain = ' M src/app.ts\u0000';
    git.diffText = 'diff --git a/src/app.ts b/src/app.ts\n+added line\n';

    const unstaged = await manager.diff(record.id, { file: 'src/app.ts' });
    assert.equal(unstaged.file, 'src/app.ts');
    assert.equal(unstaged.staged, false);
    assert.match(unstaged.diff, /\+added line/);
    const plain = git.calls.at(-1) ?? [];
    assert.deepEqual(plain.slice(3), ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--', 'src/app.ts']);

    await manager.diff(record.id, { file: 'src/app.ts', staged: true });
    const cached = git.calls.at(-1) ?? [];
    assert.deepEqual(cached.slice(3), ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--cached', '--no-color', '--', 'src/app.ts']);

    const whole = await manager.diff(record.id, {});
    assert.equal(whole.file, null);
    assert.deepEqual((git.calls.at(-1) ?? []).slice(3), ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--no-color']);
    // Every read command declines optional locks and external diff drivers.
    const readCalls = git.calls.filter((call) => call.includes('status') || call.includes('diff'));
    assert.ok(readCalls.length > 0);
    for (const call of readCalls) {
      assert.ok(call.includes('--no-optional-locks'), `missing --no-optional-locks in ${call.join(' ')}`);
      if (call.includes('diff')) {
        assert.ok(call.includes('--no-ext-diff'), `missing --no-ext-diff in ${call.join(' ')}`);
        assert.ok(call.includes('--no-textconv'), `missing --no-textconv in ${call.join(' ')}`);
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: a path git did not report is refused without running git', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    // A real `git worktree add` creates the checkout; the fake runner does not.
    mkdirSync(record.path, { recursive: true });
    git.porcelain = ' M src/app.ts\u0000';
    const before = git.calls.length;
    for (const file of ['../../etc/passwd', 'C:/Windows/win.ini', '--upload-pack=evil', 'src/other.ts', '']) {
      await assert.rejects(() => manager.diff(record.id, { file }), WorktreeError, `should refuse ${JSON.stringify(file)}`);
    }
    const diffCalls = git.calls.slice(before).filter((call) => call.includes('diff') && !call.includes('--numstat'));
    assert.deepEqual(diffCalls, [], 'no diff was requested for an unreported path');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: an untracked file is shown from its content, binary is named as binary', async () => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    // A real `git worktree add` creates the checkout; the fake runner does not.
    mkdirSync(record.path, { recursive: true });
    mkdirSync(record.path, { recursive: true });
    writeFileSync(join(record.path, 'notes.md'), 'first line\nsecond line\n');
    writeFileSync(join(record.path, 'logo.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    git.porcelain = '?? notes.md\u0000?? logo.bin\u0000';

    const text = await manager.diff(record.id, { file: 'notes.md' });
    assert.match(text.diff, /^new file: notes\.md/);
    assert.match(text.diff, /\+first line/);
    assert.match(text.diff, /\+second line/);
    assert.equal(text.truncated, false);

    const binary = await manager.diff(record.id, { file: 'logo.bin' });
    assert.match(binary.diff, /binary file, 5 bytes/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: an untracked symbolic link is refused rather than followed outside', async (t) => {
  const { base, repo, git, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    mkdirSync(record.path, { recursive: true });
    const outside = join(base, 'outside-secret.txt');
    writeFileSync(outside, 'top secret\n');
    const outsideDir = join(base, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'secret.txt'), 'top secret\n');
    mkdirSync(join(record.path, 'nested'), { recursive: true });
    let linkMade = false;
    let junctionMade = false;
    try {
      symlinkSync(outside, join(record.path, 'link.txt'));
      linkMade = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EPERM', 'EACCES', 'ENOSYS', 'UNKNOWN'].includes(code ?? '')) throw error;
    }
    try {
      symlinkSync(outsideDir, join(record.path, 'nested', 'escape'), 'junction');
      junctionMade = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EPERM', 'EACCES', 'ENOSYS', 'UNKNOWN'].includes(code ?? '')) throw error;
    }
    if (!linkMade && !junctionMade) {
      t.skip('creating symlinks or junctions is not permitted here');
      return;
    }
    if (linkMade) {
      git.porcelain = '?? link.txt\u0000';
      await assert.rejects(
        () => manager.diff(record.id, { file: 'link.txt' }),
        (error: unknown) => error instanceof WorktreeError && /symbolic link/i.test(error.message),
      );
    }
    if (junctionMade) {
      // A linked directory as an intermediate component is refused as well.
      git.porcelain = '?? nested/escape/secret.txt\u0000';
      await assert.rejects(
        () => manager.diff(record.id, { file: 'nested/escape/secret.txt' }),
        (error: unknown) => error instanceof WorktreeError && /symbolic link/i.test(error.message),
      );
    }
    // A real file inside the same worktree still renders normally.
    writeFileSync(join(record.path, 'nested', 'real.txt'), 'ok\n');
    git.porcelain = '?? nested/real.txt\u0000';
    const real = await manager.diff(record.id, { file: 'nested/real.txt' });
    assert.match(real.diff, /\+ok/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: status and diff refuse a record whose directory is gone', async () => {
  const { base, repo, manager } = setup();
  try {
    const record = await manager.create({ agentId: 'a1', repoPath: repo });
    // A real `git worktree add` creates the checkout; the fake runner does not.
    mkdirSync(record.path, { recursive: true });
    rmSync(record.path, { recursive: true, force: true });
    await assert.rejects(() => manager.status(record.id), /directory is gone/);
    await assert.rejects(() => manager.diff(record.id, {}), /directory is gone/);
    await assert.rejects(() => manager.status('unknown'), /Unknown worktree/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktrees: the host serves both views over the local API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-worktree-host-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = new FakeGit(repo);
  const host = new AppHost({
    dbPath: join(dir, 'state.sqlite'),
    worktreeRunner: git,
    worktreeRoot: join(dir, 'worktrees'),
  });
  try {
    const agent = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: '' }) as { id: string };
    const worktree = await host.dispatch(IPC_CHANNELS.worktreeCreate, { agentId: agent.id, repoPath: repo }) as { id: string; path: string };
    mkdirSync(worktree.path, { recursive: true });
    writeFileSync(join(worktree.path, 'notes.md'), 'hello\n');
    git.porcelain = '?? notes.md\u0000';

    const status = await host.dispatch(IPC_CHANNELS.worktreeStatus, { worktreeId: worktree.id }) as {
      clean: boolean; files: { path: string; untracked: boolean }[];
    };
    assert.equal(status.clean, false);
    assert.equal(status.files[0]?.path, 'notes.md');
    assert.equal(status.files[0]?.untracked, true);

    const diff = await host.dispatch(IPC_CHANNELS.worktreeDiff, { worktreeId: worktree.id, file: 'notes.md' }) as { diff: string };
    assert.match(diff.diff, /\+hello/);

    for (const channel of [IPC_CHANNELS.worktreeStatus, IPC_CHANNELS.worktreeDiff]) {
      assert.ok(LOCAL_API_CHANNELS.has(channel), `${channel} must be reachable over the local API`);
    }
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
