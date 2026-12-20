// Work that outlives a turn: tasks, dispatches and the rule that finishes them.
//
// A conversation records who spoke. It says nothing about who owes what, which is
// why "the team" could only ever take turns. This board adds the missing half: a
// task has an owner and a status, and a dispatch is one attempt at it.
//
// The completion rule is the important part. Only the dispatch that is currently
// running may complete its task, and the worker must present both ids. A duplicated
// or stale report therefore cannot finish work that someone else is still doing —
// the failure mode that turns a task board into a suggestion box.
import type {
  DispatchStatus,
  Identifier,
  TaskDispatch,
  TaskStatus,
  WorkTask,
} from '../../contracts/domain.ts';
import { newId, now } from '../util.ts';

export class TaskError extends Error {
  // Task validation messages describe what the person typed and are safe to show
  // over the local API; host lookups raise HostError, which stays generic remotely.
  readonly safeToDisplay = true;
}

export interface TaskBoardConfig {
  clock?: () => number;
  idFactory?: (prefix: string) => string;
  /** Attempts before a repeatedly failing task is escalated to a person. */
  maxAttempts?: number;
}

const MAX_TITLE = 200;
const MAX_DETAIL = 4000;
const MAX_NOTE = 400;
const MAX_ATTEMPTS = 3;
const TASK_STATUSES: readonly TaskStatus[] = ['pending', 'ready', 'dispatched', 'completed', 'failed', 'blocked'];
const DISPATCH_STATUSES: readonly DispatchStatus[] = ['running', 'completed', 'failed', 'abandoned'];

export interface CreateTaskInput {
  groupId: Identifier;
  title: string;
  detail?: string;
  ownerAgentId?: Identifier | null;
  dependsOn?: Identifier[];
}

export interface TaskSummary {
  total: number;
  ready: number;
  dispatched: number;
  completed: number;
  blocked: number;
}

function clean(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TaskError(`${label} must be a string`);
  return value.trim().slice(0, max);
}

function optionalId(value: unknown, label: string): Identifier | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new TaskError(`${label} must be an agent id`);
  return value;
}

export class TaskBoard {
  tasks = new Map<Identifier, WorkTask>();
  dispatches = new Map<Identifier, TaskDispatch>();
  /** Failed-dispatch counts per task, kept in sync with `dispatches`. */
  private failedByTask = new Map<Identifier, number>();
  /**
   * Dispatch ids per task, in insertion order, kept in sync with `dispatches`.
   *
   * Without it every `activeDispatch`/`listDispatches`/`remove` scanned the entire
   * dispatch table, which turns a board with many tasks and retries quadratic.
   */
  private dispatchIdsByTask = new Map<Identifier, Identifier[]>();
  private clock: () => number;
  private idFactory: (prefix: string) => string;
  private maxAttempts: number;

  constructor(config: TaskBoardConfig = {}) {
    this.clock = config.clock ?? now;
    this.idFactory = config.idFactory ?? ((prefix) => newId(prefix));
    this.maxAttempts = config.maxAttempts ?? MAX_ATTEMPTS;
  }

  create(input: CreateTaskInput): WorkTask {
    if (!input || typeof input !== 'object') throw new TaskError('Task input is required');
    if (typeof input.groupId !== 'string' || !input.groupId.trim()) throw new TaskError('A task belongs to a group');
    const groupId = input.groupId.trim();
    const title = clean(input.title, MAX_TITLE, 'A task title');
    if (!title) throw new TaskError('A task needs a title');
    if (input.dependsOn !== undefined && !Array.isArray(input.dependsOn)) {
      throw new TaskError('Task dependencies must be a list of task ids');
    }
    const rawDependsOn = input.dependsOn ?? [];
    for (const dependency of rawDependsOn) {
      if (typeof dependency !== 'string') throw new TaskError('Task dependencies must be a list of task ids');
    }
    const dependsOn = [...new Set(rawDependsOn.map((id) => id.trim()).filter(Boolean))];
    for (const dependency of dependsOn) {
      if (!this.tasks.has(dependency)) throw new TaskError(`Unknown dependency: ${dependency}`);
    }
    const ownerAgentId = optionalId(input.ownerAgentId, 'A task owner') ?? null;
    const ts = this.clock();
    const task: WorkTask = {
      id: this.idFactory('task'),
      groupId,
      title,
      detail: clean(input.detail, MAX_DETAIL, 'A task detail'),
      ownerAgentId,
      status: 'pending',
      dependsOn,
      blockedReason: null,
      resultNote: null,
      createdAt: ts,
      updatedAt: ts,
      closedAt: null,
    };
    // Rejecting a cycle here is what keeps `ready` computable: two tasks waiting on
    // each other would stay pending forever with nothing to report.
    this.tasks.set(task.id, task);
    if (this.dependsOnItself(task.id)) {
      this.tasks.delete(task.id);
      throw new TaskError('That dependency chain would form a cycle');
    }
    // Replace rather than mutate: persistence skips rows by object identity, so an
    // in-place status edit after insertion would not be detected as a change.
    const ready: WorkTask = { ...task, status: this.readyness(task) };
    this.tasks.set(task.id, ready);
    return { ...ready };
  }

  list(groupId?: Identifier): WorkTask[] {
    const all = [...this.tasks.values()];
    const filtered = groupId === undefined ? all : all.filter((t) => t.groupId === groupId);
    return filtered.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  get(id: Identifier): WorkTask | null {
    const found = this.tasks.get(id);
    return found ? { ...found } : null;
  }

  require(id: Identifier): WorkTask {
    const found = this.tasks.get(id);
    if (!found) throw new TaskError(`Unknown task: ${id}`);
    return found;
  }

  /** Edits the fields a person owns. Status changes have their own methods. */
  update(id: Identifier, patch: { title?: string; detail?: string; ownerAgentId?: Identifier | null }): WorkTask {
    const task = this.require(id);
    if (!patch || typeof patch !== 'object') throw new TaskError('Task update is required');
    if (task.status === 'completed') throw new TaskError('A completed task cannot be edited');
    const next: WorkTask = { ...task, updatedAt: this.clock() };
    if (patch.title !== undefined) {
      const title = clean(patch.title, MAX_TITLE, 'A task title');
      if (!title) throw new TaskError('A task needs a title');
      next.title = title;
    }
    if (patch.detail !== undefined) next.detail = clean(patch.detail, MAX_DETAIL, 'A task detail');
    if (patch.ownerAgentId !== undefined) {
      const owner = optionalId(patch.ownerAgentId, 'A task owner');
      next.ownerAgentId = owner ?? null;
    }
    this.tasks.set(id, next);
    return { ...next };
  }

  remove(id: Identifier): boolean {
    if (!this.tasks.has(id)) return false;
    // A dependent task would otherwise wait forever on a task that no longer exists.
    for (const other of this.tasks.values()) {
      if (other.dependsOn.includes(id)) {
        throw new TaskError(`Task ${other.id} still depends on this one`);
      }
    }
    this.tasks.delete(id);
    this.failedByTask.delete(id);
    for (const dispatchId of this.dispatchIdsByTask.get(id) ?? []) {
      this.dispatches.delete(dispatchId);
    }
    this.dispatchIdsByTask.delete(id);
    return true;
  }

  /** Records a dispatch and, for new rows, indexes it under its task. */
  private putDispatch(dispatch: TaskDispatch): void {
    this.dispatches.set(dispatch.id, dispatch);
    const ids = this.dispatchIdsByTask.get(dispatch.taskId);
    if (!ids) {
      this.dispatchIdsByTask.set(dispatch.taskId, [dispatch.id]);
    } else if (!ids.includes(dispatch.id)) {
      ids.push(dispatch.id);
    }
  }

  private dispatchesOf(taskId: Identifier): TaskDispatch[] {
    const out: TaskDispatch[] = [];
    for (const id of this.dispatchIdsByTask.get(taskId) ?? []) {
      const dispatch = this.dispatches.get(id);
      if (dispatch) out.push(dispatch);
    }
    return out;
  }

  /** The dispatch currently allowed to finish this task, if any. */
  activeDispatch(taskId: Identifier): TaskDispatch | null {
    const running = this.dispatchesOf(taskId)
      .filter((d) => d.status === 'running')
      .sort((a, b) => b.startedAt - a.startedAt);
    return running[0] ?? null;
  }

  listDispatches(taskId: Identifier): TaskDispatch[] {
    return this.dispatchesOf(taskId)
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  /**
   * Hands a ready task to one agent.
   *
   * Only a ready task can be dispatched: pending means a dependency is unfinished,
   * and blocked means a person has to decide. Dispatching either would silently
   * start work the board has already said should wait.
   */
  dispatch(taskId: Identifier, agentId: Identifier): TaskDispatch {
    const task = this.require(taskId);
    if (typeof agentId !== 'string' || !agentId.trim()) {
      throw new TaskError('A dispatch names the agent that will do the work');
    }
    const owner = agentId.trim();
    if (task.status === 'dispatched' || this.activeDispatch(taskId)) {
      throw new TaskError('This task is already dispatched');
    }
    if (task.status === 'completed') throw new TaskError('This task is already complete');
    if (task.status === 'blocked') throw new TaskError('A blocked task must be unblocked by a person first');
    if (task.status === 'pending') throw new TaskError('This task is waiting on another task');
    const previous = this.listDispatches(taskId);
    const dispatch: TaskDispatch = {
      id: this.idFactory('dispatch'),
      taskId,
      agentId: owner,
      attempt: previous.length + 1,
      status: 'running',
      startedAt: this.clock(),
      endedAt: null,
      note: null,
    };
    this.putDispatch(dispatch);
    this.tasks.set(taskId, { ...task, status: 'dispatched', ownerAgentId: owner, updatedAt: dispatch.startedAt });
    return { ...dispatch };
  }

  /**
   * Finishes a task, but only from the dispatch that is allowed to.
   *
   * Presenting the wrong dispatch id is refused rather than ignored: a worker whose
   * attempt was already abandoned needs to know its report did not count.
   */
  complete(taskId: Identifier, input: { dispatchId: Identifier; note?: string }): WorkTask {
    const task = this.require(taskId);
    if (!input || typeof input !== 'object') throw new TaskError('A completion report is required');
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch || dispatch.taskId !== taskId) throw new TaskError('That dispatch does not belong to this task');
    const active = this.activeDispatch(taskId);
    if (!active || active.id !== dispatch.id) {
      throw new TaskError('That dispatch is no longer the active one');
    }
    if (task.status === 'completed') throw new TaskError('This task is already complete');
    const ts = this.clock();
    const note = clean(input.note, MAX_NOTE, 'A result note') || null;
    this.putDispatch({ ...dispatch, status: 'completed', endedAt: ts, note });
    const next: WorkTask = {
      ...task,
      status: 'completed',
      resultNote: note,
      blockedReason: null,
      updatedAt: ts,
      closedAt: ts,
    };
    this.tasks.set(taskId, next);
    this.refresh();
    return { ...next };
  }

  /**
   * Records a failed attempt.
   *
   * After enough failures the task is blocked rather than retried forever: an agent
   * that keeps failing the same instruction needs a person, not another round.
   */
  fail(taskId: Identifier, input: { dispatchId: Identifier; reason?: string }): WorkTask {
    const task = this.require(taskId);
    if (!input || typeof input !== 'object') throw new TaskError('A failure report is required');
    const dispatch = this.dispatches.get(input.dispatchId);
    if (!dispatch || dispatch.taskId !== taskId) throw new TaskError('That dispatch does not belong to this task');
    const active = this.activeDispatch(taskId);
    if (!active || active.id !== dispatch.id) throw new TaskError('That dispatch is no longer the active one');
    const ts = this.clock();
    const reason = clean(input.reason, MAX_NOTE, 'A failure reason') || 'the attempt failed';
    this.putDispatch({ ...dispatch, status: 'failed', endedAt: ts, note: reason });
    // O(1): counting failures by rescanning and sorting every dispatch on each
    // failed attempt made a busy board quadratic.
    const attempts = (this.failedByTask.get(taskId) ?? 0) + 1;
    this.failedByTask.set(taskId, attempts);
    const exhausted = attempts >= this.maxAttempts;
    const next: WorkTask = {
      ...task,
      status: exhausted ? 'blocked' : 'ready',
      blockedReason: exhausted ? `Gave up after ${attempts} attempts: ${reason}` : null,
      updatedAt: ts,
    };
    this.tasks.set(taskId, next);
    return { ...next };
  }

  /** Escalates to a person. Any in-flight attempt is abandoned, not completed. */
  block(taskId: Identifier, reason: string): WorkTask {
    const task = this.require(taskId);
    if (task.status === 'completed') throw new TaskError('A completed task cannot be blocked');
    const ts = this.clock();
    const active = this.activeDispatch(taskId);
    if (active) {
      this.putDispatch({ ...active, status: 'abandoned', endedAt: ts, note: clean(reason, MAX_NOTE, 'A block reason') || null });
    }
    const next: WorkTask = {
      ...task,
      status: 'blocked',
      blockedReason: clean(reason, MAX_NOTE, 'A block reason') || 'waiting for a person',
      updatedAt: ts,
    };
    this.tasks.set(taskId, next);
    return { ...next };
  }

  /** Releases a blocked task. Only a person calls this; nothing else clears it. */
  unblock(taskId: Identifier): WorkTask {
    const task = this.require(taskId);
    if (task.status !== 'blocked') throw new TaskError('That task is not blocked');
    const next: WorkTask = {
      ...task,
      blockedReason: null,
      updatedAt: this.clock(),
      status: this.readyness(task),
    };
    this.tasks.set(taskId, next);
    return { ...next };
  }

  summary(groupId: Identifier): TaskSummary {
    const tasks = this.list(groupId);
    return {
      total: tasks.length,
      ready: tasks.filter((t) => t.status === 'ready').length,
      dispatched: tasks.filter((t) => t.status === 'dispatched').length,
      completed: tasks.filter((t) => t.status === 'completed').length,
      blocked: tasks.filter((t) => t.status === 'blocked').length,
    };
  }

  /** Recomputes pending/ready for every open task. Safe to call at any time. */
  refresh(): void {
    for (const [id, task] of this.tasks) {
      if (task.status === 'pending' || task.status === 'ready') {
        const status = this.readyness(task);
        if (status !== task.status) this.tasks.set(id, { ...task, status, updatedAt: this.clock() });
      }
    }
  }

  export(): { tasks: WorkTask[]; dispatches: TaskDispatch[] } {
    return { tasks: this.list(), dispatches: [...this.dispatches.values()] };
  }

  /**
   * Rehydrates both tables; rows this build cannot make sense of are dropped.
   *
   * A row with an unknown status is refused rather than coerced to `pending`: coercion
   * would quietly reopen finished work, and a status is the one field the completion
   * rule depends on. A dispatch row is held to the same shape the board writes, since a
   * hand-edited `running` row would otherwise be treated as an active attempt until the
   * restart sweep below abandons it.
   */
  restore(snapshot: { tasks: WorkTask[]; dispatches: TaskDispatch[] }): number {
    this.tasks.clear();
    this.dispatches.clear();
    this.failedByTask.clear();
    this.dispatchIdsByTask.clear();
    let restored = 0;
    for (const row of snapshot.tasks) {
      if (!row || typeof row.id !== 'string' || !row.id || typeof row.groupId !== 'string' || !row.groupId) continue;
      if (typeof row.title !== 'string' || !row.title.trim()) continue;
      if (!TASK_STATUSES.includes(row.status)) continue;
      this.tasks.set(row.id, {
        ...row,
        dependsOn: Array.isArray(row.dependsOn) ? row.dependsOn.filter((d) => typeof d === 'string') : [],
        blockedReason: typeof row.blockedReason === 'string' ? row.blockedReason : null,
        resultNote: typeof row.resultNote === 'string' ? row.resultNote : null,
      });
      restored += 1;
    }
    for (const row of snapshot.dispatches) {
      if (!row || typeof row.id !== 'string' || !row.id || typeof row.taskId !== 'string') continue;
      if (!this.tasks.has(row.taskId)) continue;
      if (typeof row.agentId !== 'string' || !row.agentId.trim()) continue;
      if (!Number.isInteger(row.attempt) || row.attempt < 1) continue;
      if (!DISPATCH_STATUSES.includes(row.status)) continue;
      if (typeof row.startedAt !== 'number' || !Number.isFinite(row.startedAt)) continue;
      this.putDispatch({
        ...row,
        endedAt: typeof row.endedAt === 'number' && Number.isFinite(row.endedAt) ? row.endedAt : null,
        note: typeof row.note === 'string' ? row.note : null,
      });
      if (row.status === 'failed') {
        this.failedByTask.set(row.taskId, (this.failedByTask.get(row.taskId) ?? 0) + 1);
      }
    }
    // Nothing is in flight before a restore finishes, so an attempt still marked
    // `running` on disk is a crash leftover. Abandoning it — rather than trusting the
    // row — is what lets the task be retried; leaving it running would wedge the task
    // in `dispatched` with an owner that no longer exists as far as this process knows.
    const ts = this.clock();
    for (const [id, dispatch] of this.dispatches) {
      if (dispatch.status !== 'running') continue;
      this.putDispatch({ ...dispatch, status: 'abandoned', endedAt: ts, note: dispatch.note ?? 'interrupted by a restart' });
    }
    for (const [id, task] of this.tasks) {
      if (task.status !== 'dispatched') continue;
      const running = this.dispatchesOf(id).some((d) => d.status === 'running');
      if (!running) this.tasks.set(id, { ...task, status: 'ready', updatedAt: ts });
    }
    // A stored `ready`/`pending` pair can disagree with the dependency graph after a
    // hand edit or a dropped row; recomputing it once makes the restored board obey the
    // same rule as one built in memory.
    this.refresh();
    return restored;
  }

  /** pending when a dependency is unfinished, ready otherwise. */
  private readyness(task: WorkTask): TaskStatus {
    const waiting = task.dependsOn.some((id) => this.tasks.get(id)?.status !== 'completed');
    return waiting ? 'pending' : 'ready';
  }

  /** True when `id` can reach itself through dependsOn. */
  private dependsOnItself(id: Identifier): boolean {
    const seen = new Set<Identifier>();
    const stack = [id];
    while (stack.length > 0) {
      const current = stack.pop() as Identifier;
      const task = this.tasks.get(current);
      if (!task) continue;
      for (const dependency of task.dependsOn) {
        if (dependency === id) return true;
        if (seen.has(dependency)) continue;
        seen.add(dependency);
        stack.push(dependency);
      }
    }
    return false;
  }
}
