import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import type { AgentWorktree } from '../src/contracts/domain.ts';
import type { CommandResult, CommandRunner } from '../src/core/agents/agent-installer.ts';
import { WorktreeError, WorktreeManager } from '../src/core/agents/worktree-manager.ts';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '', notFound: false });

/** A runner that records git argv and answers the four commands the manager uses. */
class FakeGit implements CommandRunner {
  calls: string[][] = [];
  repo: string;
  notARepo = false;
  addFails: string | null = null;
  removeFails: string | null = null;

  constructor(repo: string) {
    this.repo = repo;
  }

  async run(command: string, args: string[]): Promise<CommandResult> {
    this.calls.push([command, ...args]);
    if (command !== 'git') return { code: 1, stdout: '', stderr: 'not git', notFound: false };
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
