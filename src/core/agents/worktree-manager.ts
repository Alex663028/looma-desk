// Per-agent git worktrees.
//
// An agent that edits files should not do so in the checkout the person is using.
// A linked worktree gives it a real directory with its own HEAD, while sharing the
// object store; removing it is a single git command. The manager owns only paths
// it created, under one root, so a corrupted record cannot make the app delete an
// arbitrary directory.
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  AgentWorktree, Identifier, WorktreeDiffView, WorktreeFileChange, WorktreeStatusView,
} from '../../contracts/domain.ts';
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
/** Files a status view lists; beyond this a person needs a narrower question. */
const MAX_STATUS_FILES = 200;
/** Characters of diff text returned to the caller. */
const MAX_DIFF_CHARS = 120_000;
/** An untracked file is shown in full only up to this size. */
const MAX_UNTRACKED_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 400;
/** An untracked file larger than this is not read at all. */
const MAX_UNTRACKED_READ = 8 * 1024 * 1024;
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

/** One line of `git status --porcelain=v1 -z`, before paths are merged. */
interface StatusEntry {
  path: string;
  /** the index column */
  x: string;
  /** the working-tree column */
  y: string;
}

/**
 * Parses porcelain v1 in NUL mode.
 *
 * The copy mode (`-z`) is not cosmetic: without it a path containing a newline or a
 * quote is escaped, and a rename is written as `old -> new` on one line. With it, every
 * field is NUL-terminated and a rename is `XY new\0old\0`.
 */
function parsePorcelain(text: string): StatusEntry[] {
  const out: StatusEntry[] = [];
  const fields = text.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i];
    if (!entry || entry.length < 4) continue;
    // slice rather than index: an indexed read is `string | undefined` under
    // noUncheckedIndexedAccess, and this entry has already been length-checked.
    const x = entry.slice(0, 1);
    const y = entry.slice(1, 2);
    const path = entry.slice(3);
    if (x === 'R' || x === 'C') i += 1;
    out.push({ path, x, y });
  }
  return out;
}

/**
 * Parses `git diff --numstat`.
 *
 * A rename is summarised as `old => new` or with a brace expression, which is why a
 * path here may not match the status entry; the counts are then simply absent rather
 * than wrong. Binary files are reported as `-\t-`.
 */
function parseNumstat(text: string): Map<string, { additions: number | null; deletions: number | null }> {
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const first = line.indexOf('\t');
    const second = line.indexOf('\t', first + 1);
    if (first < 0 || second < 0) continue;
    const added = line.slice(0, first);
    const removed = line.slice(first + 1, second);
    const path = line.slice(second + 1).replace(/\\/g, '/');
    const binary = added === '-' || removed === '-';
    counts.set(path, {
      additions: binary ? null : Number.parseInt(added, 10),
      deletions: binary ? null : Number.parseInt(removed, 10),
    });
  }
  return counts;
}

function combine(entries: StatusEntry[], counts: Map<string, { additions: number | null; deletions: number | null }>): WorktreeFileChange[] {
  return entries
    .map(({ path, x, y }) => {
      const untracked = x === '?' && y === '?';
      const counted = counts.get(path);
      return {
        path,
        staged: !untracked && x !== ' ' && x !== '?',
        unstaged: !untracked && y !== ' ' && y !== '?',
        untracked,
        additions: counted?.additions ?? null,
        deletions: counted?.deletions ?? null,
      } satisfies WorktreeFileChange;
    })
    .sort((a, b) => a.path.localeCompare(b.path));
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
    this.worktrees.clear();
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
    if (input.baseRef !== undefined && input.baseRef !== null && typeof input.baseRef !== 'string') {
      throw new WorktreeError('The base ref must be a string');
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

  /** A worktree record that exists, or an error a person can read. */
  private requireRecord(id: Identifier): AgentWorktree {
    const record = this.worktrees.get(id);
    if (!record) throw new WorktreeError('Unknown worktree');
    return record;
  }

  /**
   * What an agent changed in its worktree.
   *
   * Read-only by construction: `rev-parse`, `status` and `diff` are the only commands
   * used, and none of them writes to the index, the working tree or the object store.
   * `--no-optional-locks` stops git from refreshing the index behind the person's back,
   * and `--no-ext-diff --no-textconv` stop repository configuration or `.gitattributes`
   * from launching an external program while displaying a diff. Git itself can still
   * launch `core.fsmonitor` for `status` and any hooks for worktree operations, so every
   * invocation also disables fsmonitor and points hooks at an empty managed directory.
   * A worktree an agent has been editing is otherwise a black box — the reason this view
   * exists rather than a raw shell escape.
   */
  async status(id: Identifier): Promise<WorktreeStatusView> {
    const record = this.requireRecord(id);
    if (!existsSync(record.path)) {
      throw new WorktreeError('The worktree directory is gone; remove the record');
    }
    const [head, state, numstat] = await Promise.all([
      this.git(['-C', record.path, 'rev-parse', '--short', 'HEAD']),
      this.git(['-C', record.path, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']),
      this.git(['-C', record.path, '--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--numstat', 'HEAD']),
    ]);
    if (state.code !== 0) {
      throw new WorktreeError(`git status failed: ${firstLine(state.stderr) || 'unknown error'}`);
    }
    const files = combine(parsePorcelain(state.stdout), parseNumstat(numstat.stdout));
    return {
      worktreeId: record.id,
      path: record.path,
      clean: files.length === 0,
      files: files.slice(0, MAX_STATUS_FILES),
      truncated: files.length > MAX_STATUS_FILES,
      head: head.code === 0 ? firstLine(head.stdout) || null : null,
      observedAt: this.clock(),
    };
  }

  /**
   * The text of one change, capped.
   *
   * `staged` selects which half is shown: `git diff` and `git diff --cached` answer
   * different questions, and merging them would show a patch nobody applied. An
   * untracked file has no diff at all, so its content is read instead — only inside the
   * worktree root, and only up to the size a person can actually read.
   */
  async diff(
    id: Identifier,
    request: { file?: string | null; staged?: boolean } = {},
  ): Promise<WorktreeDiffView> {
    const record = this.requireRecord(id);
    if (!existsSync(record.path)) {
      throw new WorktreeError('The worktree directory is gone; remove the record');
    }
    const staged = request.staged === true;
    const wanted = request.file ?? null;
    // The status call is not decoration: it is the list this method may diff, which is
    // what makes a path from a caller harmless.
    const status = await this.status(id);
    // Only an absent file means "the whole worktree". An empty string is a bad request,
    // not a request for everything.
    if (wanted !== null) {
      const change = this.changedFile(status, wanted);
      if (change.untracked) return this.untrackedView(record, change);
      const result = await this.git([
        '-C', record.path, '--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv',
        ...(staged ? ['--cached'] : []), '--no-color', '--', change.path,
      ]);
      if (result.code !== 0) {
        throw new WorktreeError(`git diff failed: ${firstLine(result.stderr) || 'unknown error'}`);
      }
      return this.capped(record, change.path, staged, result.stdout);
    }
    const result = await this.git([
      '-C', record.path, '--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv',
      ...(staged ? ['--cached'] : []), '--no-color',
    ]);
    if (result.code !== 0) {
      throw new WorktreeError(`git diff failed: ${firstLine(result.stderr) || 'unknown error'}`);
    }
    return this.capped(record, null, staged, result.stdout);
  }

  private capped(record: AgentWorktree, file: string | null, staged: boolean, text: string): WorktreeDiffView {
    const truncated = text.length > MAX_DIFF_CHARS;
    return {
      worktreeId: record.id,
      path: record.path,
      file,
      staged,
      diff: truncated ? text.slice(0, MAX_DIFF_CHARS) : text,
      truncated,
      observedAt: this.clock(),
    };
  }

  /**
   * Resolves a requested file against the status list.
   *
   * A path that git did not report is refused, so a traversal attempt never reaches
   * `resolve` and an argv that starts with a dash never reaches git.
   */
  private changedFile(status: WorktreeStatusView, requested: string): WorktreeFileChange {
    const cleaned = requested.trim();
    const hasControl = [...cleaned].some((char) => (char.codePointAt(0) ?? 0) < 32);
    if (!cleaned || cleaned.length > MAX_PATH_LENGTH || cleaned.startsWith('-') || hasControl) {
      throw new WorktreeError('That file name is not usable');
    }
    const normalized = cleaned.split('\\').join('/').replace(/^\.\//, '');
    const found = status.files.find((file) => file.path === normalized);
    if (!found) throw new WorktreeError('That file has no changes in this worktree');
    return found;
  }

  /**
   * Resolves an untracked path to a regular file inside the worktree.
   *
   * The status list has already vouched for the name, but git reports symlinks as
   * untracked entries too: reading through one would follow it to whatever it points
   * at. Every component below the worktree root is therefore inspected without
   * following links, and a symlink anywhere on the path is refused.
   */
  private resolveUntracked(record: AgentWorktree, changePath: string): { path: string; size: number } {
    const target = resolve(record.path, changePath);
    const rel = relative(record.path, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new WorktreeError('That path is outside the worktree');
    }
    const parts = changePath.split('/').filter((part) => part !== '' && part !== '.');
    if (parts.length === 0 || parts.some((part) => part === '..')) {
      throw new WorktreeError('That path is outside the worktree');
    }
    let current = record.path;
    let info: ReturnType<typeof lstatSync> | null = null;
    for (let i = 0; i < parts.length; i += 1) {
      current = join(current, parts[i]!);
      try {
        info = lstatSync(current);
      } catch {
        throw new WorktreeError('That file is no longer there');
      }
      if (info.isSymbolicLink()) {
        throw new WorktreeError('That path is a symbolic link and is not shown');
      }
      const last = i === parts.length - 1;
      if (last && !info.isFile()) {
        throw new WorktreeError('That path is not a regular file');
      }
      if (!last && !info.isDirectory()) {
        throw new WorktreeError('That file is no longer there');
      }
    }
    return { path: current, size: info?.size ?? 0 };
  }

  /** An untracked file, rendered as a new file: there is no diff to ask git for. */
  private untrackedView(record: AgentWorktree, change: WorktreeFileChange): WorktreeDiffView {
    const view = (diff: string, truncated: boolean): WorktreeDiffView => ({
      worktreeId: record.id,
      path: record.path,
      file: change.path,
      staged: false,
      diff,
      truncated,
      observedAt: this.clock(),
    });
    const { path: target, size } = this.resolveUntracked(record, change.path);
    if (size > MAX_UNTRACKED_READ) {
      return view(`new file: ${change.path}\n(file too large to show: ${size} bytes)\n`, true);
    }
    const raw = readFileSync(target);
    if (raw.subarray(0, 8192).includes(0)) {
      return view(`new file: ${change.path}\n(binary file, ${size} bytes)\n`, false);
    }
    const slice = raw.subarray(0, MAX_UNTRACKED_BYTES);
    const lines = slice.toString('utf8').split('\n');
    const body = lines.map((line) => `+${line.endsWith('\r') ? line.slice(0, -1) : line}`).join('\n');
    const text = `new file: ${change.path}\n@@ ${lines.length} lines, ${size} bytes @@\n${body}\n`;
    return view(text, raw.length > MAX_UNTRACKED_BYTES);
  }

  private insideRoot(path: string): boolean {
    const rel = relative(this.root, resolve(path));
    return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
  }

  private async git(args: string[]): Promise<CommandResult> {
    // Repository config is attacker-controlled when a user opens an untrusted checkout.
    // fsmonitor is a command hook that `git status` runs; hooks can run on worktree
    // creation. Disable both for every operation, not just diff. Passing them through
    // Git's environment-config channel keeps argv positions stable for callers and
    // tests while still overriding repository config.
    const result = await this.runner.run('git', args, this.gitTimeoutMs, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: join(this.root, '.hooks-disabled'),
    });
    if (result.notFound) throw new WorktreeError('git is not installed or not on PATH');
    return result;
  }
}

/** Default location: beside the database, never inside the repository being cloned. */
export function worktreeRootFor(dataDir: string): string {
  return join(dataDir, 'worktrees');
}
