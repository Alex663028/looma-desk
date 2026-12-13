// Per-agent git worktrees.
//
// An agent that edits files should not do so in the checkout the person is using.
// A linked worktree gives it a real directory with its own HEAD, while sharing the
// object store; removing it is a single git command. The manager owns only paths
// it created, under one root, so a corrupted record cannot make the app delete an
// arbitrary directory.
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentWorktree, Identifier } from '../../contracts/domain.ts';
import { newId } from '../util.ts';
import type { CommandRunner, CommandResult } from './agent-installer.ts';

export class WorktreeError extends Error {}

export interface WorktreeManagerConfig {
  runner: CommandRunner;
  /** directory that owns every linked worktree */
  root: string;
  clock?: () => number;
  idFactory?: () => string;
  maxWorktrees?: number;
  gitTimeoutMs?: number;
}

const GIT_TIMEOUT_MS = 30_000;
const MAX_WORKTREES = 8;
/** Git refs are passed as argv, but a leading dash still reads as an option. */
const SAFE_REF = /^[A-Za-z0-9._/@{}~^:+-]+$/;
const SAFE_SEGMENT = /[^A-Za-z0-9._-]+/g;

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim()) ?? '';
  return line.trim().slice(0, 300);
}

function segment(value: string): string {
  const cleaned = value.replace(SAFE_SEGMENT, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40);
  return cleaned || 'agent';
}

export class WorktreeManager {
  private readonly runner: CommandRunner;
  private readonly root: string;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly maxWorktrees: number;
  private readonly gitTimeoutMs: number;
  private readonly worktrees = new Map<Identifier, AgentWorktree>();

  constructor(config: WorktreeManagerConfig) {
    this.runner = config.runner;
    this.root = resolve(config.root);
    this.clock = config.clock ?? (() => Date.now());
    this.idFactory = config.idFactory ?? (() => newId('wt'));
    this.maxWorktrees = config.maxWorktrees ?? MAX_WORKTREES;
    this.gitTimeoutMs = config.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  }

  list(agentId?: Identifier): AgentWorktree[] {
    const all = [...this.worktrees.values()];
    const filtered = agentId === undefined ? all : all.filter((w) => w.agentId === agentId);
    return filtered.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /** Rehydrates persisted records, refusing anything outside the managed root. */
  restore(records: AgentWorktree[]): number {
    let restored = 0;
    for (const record of records) {
      if (!record || typeof record.id !== 'string' || typeof record.agentId !== 'string') continue;
      if (typeof record.path !== 'string' || !isAbsolute(record.path)) continue;
      if (typeof record.repoPath !== 'string' || !isAbsolute(record.repoPath)) continue;
      if (!this.insideRoot(record.path)) continue;
      this.worktrees.set(record.id, {
        id: record.id,
        agentId: record.agentId,
        path: resolve(record.path),
        repoPath: resolve(record.repoPath),
        baseRef: typeof record.baseRef === 'string' && record.baseRef ? record.baseRef : 'HEAD',
        createdAt: typeof record.createdAt === 'number' ? record.createdAt : this.clock(),
      });
      restored += 1;
    }
    return restored;
  }

  export(): AgentWorktree[] {
    return this.list();
  }

  /**
   * Creates a detached worktree at the repository's current HEAD.
   *
   * Detached rather than a new branch: the agent is not expected to commit or
   * merge, and a branch per agent would accumulate in the person's repository.
   */
  async create(input: { agentId: Identifier; repoPath: string; baseRef?: string }): Promise<AgentWorktree> {
    const agentId = input.agentId?.trim();
    if (!agentId) throw new WorktreeError('An agent id is required');
    if (!input.repoPath || !isAbsolute(input.repoPath)) {
      throw new WorktreeError('The repository path must be absolute');
    }
    const baseRef = (input.baseRef ?? 'HEAD').trim() || 'HEAD';
    if (!SAFE_REF.test(baseRef) || baseRef.startsWith('-')) {
      throw new WorktreeError('Unsupported base ref');
    }
    if (this.list(agentId).length >= this.maxWorktrees) {
      throw new WorktreeError(`This agent already has ${this.maxWorktrees} worktrees; remove one first`);
    }

    const top = await this.git(['-C', input.repoPath, 'rev-parse', '--show-toplevel']);
    if (top.code !== 0) {
      throw new WorktreeError(`Not a git repository: ${firstLine(top.stderr) || input.repoPath}`);
    }
    const repoPath = resolve(top.stdout.trim());
    if (!existsSync(repoPath)) throw new WorktreeError('The repository no longer exists');

    const id = this.idFactory();
    const path = resolve(this.root, `${segment(agentId)}-${segment(id).slice(-12)}`);
    if (!this.insideRoot(path)) throw new WorktreeError('Refusing to create a worktree outside the managed root');
    mkdirSync(this.root, { recursive: true });

    const added = await this.git(['-C', repoPath, 'worktree', 'add', '--detach', path, baseRef]);
    if (added.code !== 0) {
      throw new WorktreeError(`git worktree add failed: ${firstLine(added.stderr) || firstLine(added.stdout) || 'unknown error'}`);
    }

    const record: AgentWorktree = {
      id,
      agentId,
      path,
      repoPath,
      baseRef,
      createdAt: this.clock(),
    };
    this.worktrees.set(id, record);
    return { ...record };
  }

  /**
   * Removes a managed worktree and its checkout.
   *
   * If the directory was already deleted by hand, the record is still cleared and
   * git is pruned; refusing to forget a worktree that no longer exists would leave
   * the UI stuck with a row that cannot be fixed.
   */
  async remove(id: Identifier): Promise<boolean> {
    const record = this.worktrees.get(id);
    if (!record) return false;
    if (!this.insideRoot(record.path)) throw new WorktreeError('Refusing to remove a worktree outside the managed root');

    if (existsSync(record.path)) {
      const removed = await this.git(['-C', record.repoPath, 'worktree', 'remove', '--force', record.path]);
      if (removed.code !== 0) {
        throw new WorktreeError(`git worktree remove failed: ${firstLine(removed.stderr) || 'unknown error'}`);
      }
    }
    // Best effort: a missing repository must not keep a stale row alive forever.
    try {
      await this.git(['-C', record.repoPath, 'worktree', 'prune']);
    } catch {
      // ignored by design
    }
    this.worktrees.delete(id);
    return true;
  }

  private insideRoot(path: string): boolean {
    const rel = relative(this.root, resolve(path));
    return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
  }

  private async git(args: string[]): Promise<CommandResult> {
    const result = await this.runner.run('git', args, this.gitTimeoutMs);
    if (result.notFound) throw new WorktreeError('git is not installed or not on PATH');
    return result;
  }
}

/** Default location: beside the database, never inside the repository being cloned. */
export function worktreeRootFor(dataDir: string): string {
  return join(dataDir, 'worktrees');
}
