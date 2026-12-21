// Task dispatch execution: runs one dispatched task to completion through the
// group engine and settles the dispatch on the task board.
import type { Identifier, Message, TaskDispatch, WorkTask } from '../contracts/domain.ts';
import type { GroupEngine } from '../core/conversation/group-engine.ts';
import type { TaskBoard } from '../core/tasks/task-board.ts';
import { HostError } from './host-error.ts';

export interface TaskRunDeps {
  tasks: TaskBoard;
  engine: GroupEngine;
}

export interface TaskRunResult {
  task: WorkTask;
  dispatch: TaskDispatch;
  reason: string;
  detail: string | null;
  messages: Message[];
}

/**
 * Runs one dispatched task to completion.
 *
 * The dispatch is taken before the turn and presented after it, which is what
 * makes the completion authoritative: if the attempt was abandoned while the
 * provider was answering, `complete()` refuses and the reply stands as a message
 * rather than silently closing work a person had already taken back.
 */
export async function runTask(deps: TaskRunDeps, taskId: Identifier): Promise<TaskRunResult> {
  const task = deps.tasks.require(taskId);
  const owner = task.ownerAgentId;
  if (!owner) throw new HostError('This task has no owner to dispatch it to');
  const group = deps.engine.groups.get(task.groupId);
  if (!group) throw new HostError('This task belongs to a group that no longer exists');
  if (!group.members.some((m) => m.agentId === owner)) {
    throw new HostError("The owner is not a member of this task's group");
  }
  // The UI exposes "dispatch" and "run" as separate controls. A task dispatched
  // by hand has an active attempt already; run must continue that attempt rather
  // than call dispatch() again and reject itself as already dispatched.
  const dispatch = task.status === 'dispatched'
    ? deps.tasks.activeDispatch(taskId)
    : deps.tasks.dispatch(taskId, owner);
  if (!dispatch) throw new HostError('This task has no active dispatch to run');
  const body = task.detail ? `${task.title}\n\n${task.detail}` : task.title;
  let result;
  try {
    result = await deps.engine.runRound(
      task.groupId,
      { eventId: `task::${taskId}::${dispatch.id}`, author: { kind: 'human' }, body, mentions: [owner] },
      { speakers: [owner], taskId },
    );
  } catch (e) {
    // The dispatch must not stay `running` after a synchronous failure: nothing is
    // in flight, and the task has to be dispatchable again.
    deps.tasks.fail(taskId, { dispatchId: dispatch.id, reason: e instanceof Error ? e.message : String(e) });
    throw e;
  }
  const answered = result.messages.filter((m) => m.author.kind === 'agent').length > 0;
  if (result.stopReason === 'completed' && answered) {
    const last = result.messages.filter((m) => m.author.kind === 'agent').at(-1);
    deps.tasks.complete(taskId, { dispatchId: dispatch.id, note: last?.body ?? '' });
  } else {
    deps.tasks.fail(taskId, { dispatchId: dispatch.id, reason: result.stopDetail ?? result.stopReason });
  }
  return {
    task: deps.tasks.require(taskId),
    // The attempt as it stands now, not as it was when it was taken: a caller that
    // shows this back to a person must not see `running` after the run returned.
    dispatch: deps.tasks.dispatches.get(dispatch.id) ?? dispatch,
    reason: result.stopReason,
    detail: result.stopDetail ?? null,
    messages: result.messages,
  };
}
