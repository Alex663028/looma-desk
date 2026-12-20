import React from 'react';
import type {
  Agent,
  Group,
  Identifier,
  TaskDispatch,
  TaskStatus,
  WorkTask,
  DispatchStatus,
} from '../../contracts/domain.ts';
import type { ActionResult } from '../view-model/action-feedback.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field } from '../components/primitives.tsx';
import { formatRelativeTime, truncate } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

const TASK_STATUSES: TaskStatus[] = ['pending', 'ready', 'dispatched', 'completed', 'failed', 'blocked'];

const STATUS_TONE: Record<TaskStatus, 'neutral' | 'active' | 'attention' | 'danger' | 'muted'> = {
  pending: 'muted',
  ready: 'active',
  dispatched: 'attention',
  completed: 'active',
  failed: 'danger',
  blocked: 'danger',
};

const DISPATCH_TONE: Record<DispatchStatus, 'neutral' | 'active' | 'attention' | 'danger' | 'muted'> = {
  running: 'attention',
  completed: 'active',
  failed: 'danger',
  abandoned: 'muted',
};

export interface TaskCreateDraft {
  groupId: Identifier;
  title: string;
  detail?: string;
  ownerAgentId?: Identifier | null;
  dependsOn?: Identifier[];
}

export interface TasksPanelProps {
  groups: Group[];
  agents: Agent[];
  tasks: WorkTask[];
  dispatches: Record<Identifier, TaskDispatch[]>;
  busy: boolean;
  error: string | null;
  now: number;
  onCreate: (input: TaskCreateDraft) => Promise<ActionResult>;
  onUpdate: (
    taskId: Identifier,
    patch: { title?: string; detail?: string; ownerAgentId?: Identifier | null },
  ) => Promise<ActionResult>;
  onRemove: (taskId: Identifier) => void;
  onDispatch: (taskId: Identifier, agentId: Identifier) => Promise<ActionResult>;
  onRun: (taskId: Identifier) => Promise<ActionResult>;
  onComplete: (taskId: Identifier, dispatchId: Identifier, note?: string) => Promise<ActionResult>;
  onBlock: (taskId: Identifier, reason: string) => Promise<ActionResult>;
  onUnblock: (taskId: Identifier) => Promise<ActionResult>;
  onLoadDispatches: (taskId: Identifier) => Promise<ActionResult>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function TasksPanel({
  groups,
  agents,
  tasks,
  dispatches,
  busy,
  error,
  now,
  onCreate,
  onUpdate,
  onRemove,
  onDispatch,
  onRun,
  onComplete,
  onBlock,
  onUnblock,
  onLoadDispatches,
}: TasksPanelProps): React.ReactElement {
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [groupFilter, setGroupFilter] = React.useState<'all' | Identifier>('all');
  const [statusFilter, setStatusFilter] = React.useState<'all' | TaskStatus>('all');

  const [newGroupId, setNewGroupId] = React.useState<Identifier>(groups[0]?.id ?? '');
  const [title, setTitle] = React.useState('');
  const [detail, setDetail] = React.useState('');
  const [ownerId, setOwnerId] = React.useState('');
  const [depends, setDepends] = React.useState<Identifier[]>([]);
  const [creating, setCreating] = React.useState(false);

  const [expanded, setExpanded] = React.useState<Record<Identifier, boolean>>({});
  const [dispatchChoice, setDispatchChoice] = React.useState<Record<Identifier, Identifier>>({});
  const [notes, setNotes] = React.useState<Record<Identifier, string>>({});
  const [blockReasons, setBlockReasons] = React.useState<Record<Identifier, string>>({});
  const [runningId, setRunningId] = React.useState<Identifier | null>(null);

  const [editingId, setEditingId] = React.useState<Identifier | null>(null);
  const [editDraft, setEditDraft] = React.useState<{ title: string; detail: string; ownerAgentId: string }>({
    title: '',
    detail: '',
    ownerAgentId: '',
  });

  const requestedDispatches = React.useRef<Set<Identifier>>(new Set());

  React.useEffect(() => {
    if (groups.length === 0) {
      if (newGroupId !== '') setNewGroupId('');
      return;
    }
    if (!groups.some((g) => g.id === newGroupId)) {
      setNewGroupId(groups[0]!.id);
      setOwnerId('');
      setDepends([]);
    }
  }, [groups, newGroupId]);

  // Tasks that are in flight need their dispatch list to show the active attempt
  // and to offer "complete"; request it once per task and let explicit expansion retry.
  React.useEffect(() => {
    for (const task of tasks) {
      if (task.status !== 'dispatched') continue;
      if (dispatches[task.id] !== undefined) continue;
      if (requestedDispatches.current.has(task.id)) continue;
      requestedDispatches.current.add(task.id);
      void Promise.resolve(onLoadDispatches(task.id)).catch(() => {});
    }
  }, [tasks, dispatches, onLoadDispatches]);

  const agentMap = React.useMemo(() => new Map(agents.map((a) => [a.id, a.displayName])), [agents]);
  const groupMap = React.useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const taskMap = React.useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  function agentName(id: Identifier | null | undefined): string {
    if (!id) return t('tasks.ownerNone');
    return agentMap.get(id) ?? t('tasks.agentUnknown');
  }

  function membersOf(groupId: Identifier) {
    return groupMap.get(groupId)?.members ?? [];
  }

  function changeCreateGroup(id: Identifier): void {
    setNewGroupId(id);
    setOwnerId('');
    setDepends([]);
  }

  function toggleDepends(taskId: Identifier): void {
    setDepends((current) => (
      current.includes(taskId) ? current.filter((id) => id !== taskId) : [...current, taskId]
    ));
  }

  async function submitCreate(): Promise<void> {
    const value = title.trim();
    if (!value || creating || !newGroupId) return;
    setLocalError(null);
    setCreating(true);
    try {
      const result = await onCreate({
        groupId: newGroupId,
        title: value,
        ...(detail.trim() ? { detail: detail.trim() } : {}),
        ownerAgentId: ownerId || null,
        ...(depends.length > 0 ? { dependsOn: depends } : {}),
      });
      if (!result || result.ok) {
        setTitle('');
        setDetail('');
        setDepends([]);
      } else if (result.detail) {
        setLocalError(result.detail);
      }
    } catch (e) {
      setLocalError(messageOf(e));
    } finally {
      setCreating(false);
    }
  }

  function beginEdit(task: WorkTask): void {
    setLocalError(null);
    setEditingId(task.id);
    setEditDraft({ title: task.title, detail: task.detail, ownerAgentId: task.ownerAgentId ?? '' });
  }

  async function saveEdit(taskId: Identifier): Promise<void> {
    const value = editDraft.title.trim();
    if (!value || busy) return;
    setLocalError(null);
    try {
      const result = await onUpdate(taskId, {
        title: value,
        detail: editDraft.detail,
        ownerAgentId: editDraft.ownerAgentId || null,
      });
      if (result && result.ok) setEditingId(null);
      else if (result?.detail) setLocalError(result.detail);
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  function toggleDispatches(taskId: Identifier): void {
    const next = !expanded[taskId];
    setExpanded((current) => ({ ...current, [taskId]: next }));
    if (next) {
      requestedDispatches.current.add(taskId);
      void Promise.resolve(onLoadDispatches(taskId)).catch(() => {});
    }
  }

  async function dispatchTask(task: WorkTask): Promise<void> {
    if (busy) return;
    const members = membersOf(task.groupId);
    const agentId = dispatchChoice[task.id] ?? task.ownerAgentId ?? members[0]?.agentId ?? '';
    if (!agentId) return;
    setLocalError(null);
    try {
      const result = await onDispatch(task.id, agentId);
      if (result && !result.ok && result.detail) setLocalError(result.detail);
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  async function runTask(taskId: Identifier): Promise<void> {
    if (busy || runningId) return;
    setLocalError(null);
    setRunningId(taskId);
    try {
      const result = await onRun(taskId);
      if (result && !result.ok && result.detail) setLocalError(result.detail);
    } catch (e) {
      setLocalError(messageOf(e));
    } finally {
      setRunningId(null);
    }
  }

  async function completeTask(taskId: Identifier, dispatchId: Identifier): Promise<void> {
    if (busy) return;
    setLocalError(null);
    try {
      const result = await onComplete(taskId, dispatchId, notes[taskId] ?? '');
      if (result && result.ok) {
        setNotes((current) => ({ ...current, [taskId]: '' }));
      } else if (result?.detail) {
        setLocalError(result.detail);
      }
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  async function blockTask(taskId: Identifier): Promise<void> {
    if (busy) return;
    setLocalError(null);
    try {
      const result = await onBlock(taskId, blockReasons[taskId] ?? '');
      if (result && result.ok) {
        setBlockReasons((current) => ({ ...current, [taskId]: '' }));
      } else if (result?.detail) {
        setLocalError(result.detail);
      }
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  async function unblockTask(taskId: Identifier): Promise<void> {
    if (busy) return;
    setLocalError(null);
    try {
      const result = await onUnblock(taskId);
      if (result && !result.ok && result.detail) setLocalError(result.detail);
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  const selectedGroup = groupMap.get(newGroupId);
  const newMembers = selectedGroup?.members ?? [];
  const dependencyOptions = tasks.filter((task) => task.groupId === newGroupId);
  const filtered = tasks.filter((task) => (
    (groupFilter === 'all' || task.groupId === groupFilter)
    && (statusFilter === 'all' || task.status === statusFilter)
  ));
  const summary = { ready: 0, dispatched: 0, completed: 0, blocked: 0 };
  for (const task of tasks) {
    if (task.status === 'ready') summary.ready += 1;
    else if (task.status === 'dispatched') summary.dispatched += 1;
    else if (task.status === 'completed') summary.completed += 1;
    else if (task.status === 'blocked') summary.blocked += 1;
  }
  const errorText = localError ?? error;

  return (
    <div className="panel">
      {errorText && <ErrorBanner message={errorText} />}

      <Card title={t('tasks.title')} meta={t('tasks.count', { n: tasks.length })}>
        <p className="hint">{t('tasks.hint')}</p>
        <p className="hint">{t('tasks.summary', summary)}</p>

        <div className="chips">
          <button
            type="button"
            className={`chip${groupFilter === 'all' ? ' chip--on' : ''}`}
            aria-pressed={groupFilter === 'all'}
            onClick={() => setGroupFilter('all')}
          >
            {t('common.all')} ({tasks.length})
          </button>
          {groups.map((group) => {
            const n = tasks.filter((task) => task.groupId === group.id).length;
            return (
              <button
                key={group.id}
                type="button"
                className={`chip${groupFilter === group.id ? ' chip--on' : ''}`}
                aria-pressed={groupFilter === group.id}
                onClick={() => setGroupFilter(group.id)}
              >
                {group.title} ({n})
              </button>
            );
          })}
        </div>
        <div className="chips">
          <button
            type="button"
            className={`chip${statusFilter === 'all' ? ' chip--on' : ''}`}
            aria-pressed={statusFilter === 'all'}
            onClick={() => setStatusFilter('all')}
          >
            {t('tasks.filterAll')}
          </button>
          {TASK_STATUSES.map((status) => (
            <button
              key={status}
              type="button"
              className={`chip${statusFilter === status ? ' chip--on' : ''}`}
              aria-pressed={statusFilter === status}
              onClick={() => setStatusFilter(status)}
            >
              {t(`tasks.status.${status}`)}
            </button>
          ))}
        </div>

        {tasks.length === 0 ? (
          <EmptyState title={t('tasks.empty.title')} hint={t('tasks.empty.hint')} />
        ) : filtered.length === 0 ? (
          <EmptyState title={t('tasks.emptyFiltered')} hint={t('tasks.emptyFilteredHint')} />
        ) : (
          <ul className="rows">
            {filtered.map((task) => {
              const group = groupMap.get(task.groupId);
              const members = membersOf(task.groupId);
              const isEditing = editingId === task.id;
              const isRunning = runningId === task.id;
              const isExpanded = expanded[task.id] === true;
              const attempts = dispatches[task.id];
              const active = attempts?.find((d) => d.status === 'running') ?? null;
              const choice = dispatchChoice[task.id] ?? task.ownerAgentId ?? members[0]?.agentId ?? '';
              const editOwnerMissing = editDraft.ownerAgentId !== ''
                && !members.some((m) => m.agentId === editDraft.ownerAgentId);
              const canEdit = task.status !== 'completed';
              const canBlock = task.status !== 'completed' && task.status !== 'blocked';

              return (
                <React.Fragment key={task.id}>
                  <li className="row row--peek">
                    {isEditing ? (
                      <div className="row__main">
                        <Field label={t('tasks.name')}>
                          <input
                            className="input"
                            value={editDraft.title}
                            onChange={(e) => setEditDraft({ ...editDraft, title: e.target.value })}
                          />
                        </Field>
                        <Field label={t('tasks.detail')}>
                          <textarea
                            className="input input--area"
                            rows={2}
                            value={editDraft.detail}
                            onChange={(e) => setEditDraft({ ...editDraft, detail: e.target.value })}
                          />
                        </Field>
                        <Field label={t('tasks.owner')}>
                          <select
                            className="input"
                            value={editDraft.ownerAgentId}
                            onChange={(e) => setEditDraft({ ...editDraft, ownerAgentId: e.target.value })}
                          >
                            <option value="">{t('tasks.ownerNone')}</option>
                            {members.map((m) => (
                              <option key={m.agentId} value={m.agentId}>{agentName(m.agentId)}</option>
                            ))}
                            {editOwnerMissing && (
                              <option value={editDraft.ownerAgentId}>{agentName(editDraft.ownerAgentId)}</option>
                            )}
                          </select>
                        </Field>
                        <div className="toolbar">
                          <Button
                            variant="primary"
                            disabled={busy || editDraft.title.trim() === ''}
                            onClick={() => { void saveEdit(task.id); }}
                          >
                            {t('common.save')}
                          </Button>
                          <Button onClick={() => setEditingId(null)}>{t('common.cancel')}</Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="row__main">
                          <span className="row__name">{task.title}</span>
                          <span className="row__sub">
                            {group?.title ?? t('tasks.groupUnknown')}
                            {' · '}
                            {t('tasks.ownerLabel', { name: agentName(task.ownerAgentId) })}
                          </span>
                          {task.detail && <span className="row__sub">{truncate(task.detail, 200)}</span>}
                          <span className="row__meta">
                            <Badge tone={STATUS_TONE[task.status]}>{t(`tasks.status.${task.status}`)}</Badge>
                            {' · '}
                            {formatRelativeTime(task.createdAt, now)}
                            {task.dependsOn.length > 0 && (
                              <>
                                {' · '}
                                {t('tasks.dependsOn', {
                                  names: task.dependsOn.map((id) => taskMap.get(id)?.title ?? id).join(', '),
                                })}
                              </>
                            )}
                          </span>
                          {task.blockedReason && (
                            <span className="row__meta">
                              {t('tasks.blockedReason', { reason: task.blockedReason })}
                            </span>
                          )}
                          {task.resultNote && (
                            <span className="row__meta">
                              {t('tasks.resultNote', { note: truncate(task.resultNote, 200) })}
                            </span>
                          )}
                        </div>

                        <div className="row__main">
                          {task.status === 'ready' && (
                            <div className="toolbar">
                              <select
                                className="input input--compact"
                                aria-label={t('tasks.dispatchAgent')}
                                value={choice}
                                onChange={(e) => setDispatchChoice({ ...dispatchChoice, [task.id]: e.target.value })}
                              >
                                {members.length === 0 && <option value="">{t('tasks.ownerNone')}</option>}
                                {members.map((m) => (
                                  <option key={m.agentId} value={m.agentId}>{agentName(m.agentId)}</option>
                                ))}
                              </select>
                              <Button
                                variant="primary"
                                disabled={busy || !choice}
                                onClick={() => { void dispatchTask(task); }}
                              >
                                {t('tasks.dispatch')}
                              </Button>
                              <Button
                                disabled={busy || !task.ownerAgentId}
                                title={t('tasks.runHint')}
                                onClick={() => { void runTask(task.id); }}
                              >
                                {isRunning ? t('tasks.running') : t('tasks.run')}
                              </Button>
                              {!task.ownerAgentId && <span className="hint">{t('tasks.ownerRequired')}</span>}
                            </div>
                          )}

                          {task.status === 'dispatched' && (
                            <div className="toolbar">
                              {attempts === undefined ? null : active ? (
                                <>
                                  <span className="hint">
                                    {t('tasks.currentDispatch', { n: active.attempt })}
                                  </span>
                                  <input
                                    className="input"
                                    value={notes[task.id] ?? ''}
                                    onChange={(e) => setNotes({ ...notes, [task.id]: e.target.value })}
                                    placeholder={t('tasks.completeNotePlaceholder')}
                                    aria-label={t('tasks.completeNote')}
                                  />
                                  <Button
                                    variant="primary"
                                    disabled={busy}
                                    onClick={() => { void completeTask(task.id, active.id); }}
                                  >
                                    {t('tasks.complete')}
                                  </Button>
                                </>
                              ) : (
                                <span className="hint">{t('tasks.noActiveDispatch')}</span>
                              )}
                            </div>
                          )}

                          {canBlock && (
                            <div className="toolbar">
                              <input
                                className="input"
                                value={blockReasons[task.id] ?? ''}
                                onChange={(e) => setBlockReasons({ ...blockReasons, [task.id]: e.target.value })}
                                placeholder={t('tasks.blockReasonPlaceholder')}
                                aria-label={t('tasks.blockReason')}
                              />
                              <Button disabled={busy} onClick={() => { void blockTask(task.id); }}>
                                {t('tasks.block')}
                              </Button>
                            </div>
                          )}

                          <div className="toolbar">
                            {task.status === 'blocked' && (
                              <Button disabled={busy} onClick={() => { void unblockTask(task.id); }}>
                                {t('tasks.unblock')}
                              </Button>
                            )}
                            <Button onClick={() => toggleDispatches(task.id)}>
                              {isExpanded ? t('tasks.hideDispatches') : t('tasks.loadDispatches')}
                            </Button>
                            {canEdit && (
                              <Button onClick={() => beginEdit(task)}>{t('tasks.edit')}</Button>
                            )}
                            <Button
                              variant="danger"
                              disabled={busy}
                              onClick={() => {
                                setLocalError(null);
                                onRemove(task.id);
                              }}
                            >
                              {t('tasks.remove')}
                            </Button>
                          </div>
                        </div>
                      </>
                    )}
                  </li>
                  {isExpanded && !isEditing && (
                    <li className="row row--peek">
                      {attempts === undefined ? (
                        <span className="hint">{t('tasks.loadDispatches')}</span>
                      ) : attempts.length === 0 ? (
                        <span className="hint">{t('tasks.dispatchesEmpty')}</span>
                      ) : (
                        <ul className="rows">
                          {attempts.map((attempt) => (
                            <li className="row" key={attempt.id}>
                              <div className="row__main">
                                <span className="row__name">
                                  {t('tasks.attempt', { n: attempt.attempt })}
                                  {' · '}
                                  {agentName(attempt.agentId)}
                                </span>
                                <span className="row__meta">
                                  <Badge tone={DISPATCH_TONE[attempt.status]}>
                                    {t(`tasks.dispatchStatus.${attempt.status}`)}
                                  </Badge>
                                  {' · '}
                                  {formatRelativeTime(attempt.startedAt, now)}
                                </span>
                                {attempt.note && <span className="row__sub">{attempt.note}</span>}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  )}
                </React.Fragment>
              );
            })}
          </ul>
        )}
      </Card>

      <Card title={t('tasks.create')}>
        {groups.length === 0 ? (
          <p className="hint">{t('tasks.noGroups')}</p>
        ) : (
          <form className="form" onSubmit={(e) => { e.preventDefault(); void submitCreate(); }}>
            <Field label={t('tasks.group')}>
              <select
                className="input"
                value={newGroupId}
                onChange={(e) => changeCreateGroup(e.target.value)}
              >
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>{group.title}</option>
                ))}
              </select>
            </Field>
            <Field label={t('tasks.name')}>
              <input
                className="input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('tasks.namePlaceholder')}
              />
            </Field>
            <Field label={t('tasks.detail')}>
              <textarea
                className="input input--area"
                rows={2}
                value={detail}
                onChange={(e) => setDetail(e.target.value)}
              />
            </Field>
            <Field label={t('tasks.owner')}>
              <select className="input" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
                <option value="">{t('tasks.ownerNone')}</option>
                {newMembers.map((m) => (
                  <option key={m.agentId} value={m.agentId}>{agentName(m.agentId)}</option>
                ))}
              </select>
            </Field>
            <div className="field">
              <span className="field__label">{t('tasks.depends')}</span>
              {dependencyOptions.length === 0 ? (
                <span className="field__hint">{t('tasks.dependsNone')}</span>
              ) : (
                <div className="chips">
                  {dependencyOptions.map((dep) => {
                    const on = depends.includes(dep.id);
                    return (
                      <button
                        key={dep.id}
                        type="button"
                        className={`chip${on ? ' chip--on' : ''}`}
                        aria-pressed={on}
                        onClick={() => toggleDepends(dep.id)}
                      >
                        {dep.title}
                      </button>
                    );
                  })}
                </div>
              )}
              <span className="field__hint">{t('tasks.dependsHint')}</span>
            </div>
            <div className="toolbar">
              <Button
                type="submit"
                variant="primary"
                disabled={busy || creating || title.trim() === ''}
              >
                {creating ? t('tasks.creating') : t('tasks.createButton')}
              </Button>
            </div>
          </form>
        )}
      </Card>
    </div>
  );
}
