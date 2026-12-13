import React from 'react';
import type { Agent, AgentWorktree, Identifier } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, Toolbar } from '../components/primitives.tsx';
import { formatAgentState, toneForAgentState, formatRelativeTime } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

export function RosterPanel({
  agents,
  now,
  busy,
  activeAgentIds,
  worktrees,
  worktreeBusy,
  worktreeError,
  onCreate,
  onCreateWorktree,
  onRemoveWorktree,
}: {
  agents: Agent[];
  now: number;
  busy: boolean;
  /** agents mid-way through an adapter call, from the host's live view */
  activeAgentIds: Identifier[];
  /** per-agent git worktrees, as the host persisted them */
  worktrees: AgentWorktree[];
  worktreeBusy: boolean;
  worktreeError: string | null;
  onCreate: (displayName: string, persona: string) => void;
  onCreateWorktree: (agentId: Identifier, repoPath: string) => void;
  onRemoveWorktree: (worktreeId: Identifier) => void;
}): React.ReactElement {
  const [name, setName] = React.useState('');
  const [persona, setPersona] = React.useState('');
  const [worktreeAgent, setWorktreeAgent] = React.useState('');
  const [repoPath, setRepoPath] = React.useState('');
  const active = agents.filter((a) => a.state !== 'archived');

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    onCreate(name.trim(), persona.trim());
    setName('');
    setPersona('');
  }

  function submitWorktree(e: React.FormEvent): void {
    e.preventDefault();
    if (!worktreeAgent || !repoPath.trim()) return;
    onCreateWorktree(worktreeAgent, repoPath.trim());
    setRepoPath('');
  }

  function agentName(id: Identifier): string {
    return agents.find((a) => a.id === id)?.displayName ?? id;
  }

  return (
    <div className="panel">
      <Card title={t('agents.title')} meta={<span>{t('agents.activeCount', { n: active.length })}</span>}>
        {active.length === 0 ? (
          <EmptyState title={t('agents.empty.title')} hint={t('agents.empty.hint')} />
        ) : (
          <ul className="rows">
            {active.map((a) => (
              <li className="row" key={a.id}>
                <div className="row__main">
                  <span className="row__name">{a.displayName}</span>
                  <span className="row__sub">{a.persona || t('agents.noPersona')}</span>
                </div>
                <div className="row__side">
                  {/* Two badges on purpose: "working" is live work, not a
                      configured state, and hiding the configured state would
                      make a paused agent look like it had just been resumed. */}
                  {activeAgentIds.includes(a.id) && <Badge tone="active">{t('agents.working')}</Badge>}
                  <Badge tone={toneForAgentState(a.state)}>{formatAgentState(a.state)}</Badge>
                  <span className="row__meta">{formatRelativeTime(a.updatedAt, now)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={t('agents.add.title')}>
        <form onSubmit={submit} className="form">
          <Field label={t('agents.name')}>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('agents.namePlaceholder')}
              required
            />
          </Field>
          <Field label={t('agents.persona')} hint={t('agents.personaHint')}>
            <textarea
              className="input input--area"
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              placeholder={t('agents.personaPlaceholder')}
              rows={3}
            />
          </Field>
          <Toolbar>
            <Button variant="primary" type="submit" disabled={busy || name.trim().length === 0}>
              {busy ? t('common.creating') : t('agents.create')}
            </Button>
          </Toolbar>
        </form>
      </Card>

      <Card
        title={t('worktrees.title')}
        meta={<span>{t('worktrees.count', { n: worktrees.length })}</span>}
      >
        <form onSubmit={submitWorktree} className="form">
          <Field label={t('worktrees.agent')}>
            <select
              className="input"
              value={worktreeAgent}
              onChange={(e) => setWorktreeAgent(e.target.value)}
              required
            >
              <option value="">{t('worktrees.pickAgent')}</option>
              {active.map((a) => (
                <option key={a.id} value={a.id}>{a.displayName}</option>
              ))}
            </select>
          </Field>
          <Field label={t('worktrees.repo')} hint={t('worktrees.repoHint')}>
            <input
              className="input"
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="C:\\path\\to\\repo"
              required
            />
          </Field>
          <Toolbar>
            <Button
              variant="primary"
              type="submit"
              disabled={worktreeBusy || !worktreeAgent || repoPath.trim().length === 0}
            >
              {worktreeBusy ? t('worktrees.creating') : t('worktrees.create')}
            </Button>
          </Toolbar>
        </form>
        {worktreeError && <ErrorBanner message={worktreeError} />}
        {worktrees.length === 0 ? (
          <EmptyState title={t('worktrees.empty.title')} hint={t('worktrees.empty.hint')} />
        ) : (
          <ul className="rows">
            {worktrees.map((w) => (
              <li className="row" key={w.id}>
                <div className="row__main">
                  <span className="row__name">{agentName(w.agentId)}</span>
                  <span className="row__sub" title={w.path}>{w.path}</span>
                </div>
                <div className="row__side">
                  <span className="row__meta">{t('worktrees.base')}: {w.baseRef}</span>
                  <Button
                    variant="danger"
                    onClick={() => onRemoveWorktree(w.id)}
                    disabled={worktreeBusy}
                  >
                    {t('worktrees.remove')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
