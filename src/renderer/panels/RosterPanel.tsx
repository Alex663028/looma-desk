import React from 'react';
import type { Agent } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field, Toolbar } from '../components/primitives.tsx';
import { formatAgentState, toneForAgentState, formatRelativeTime } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

export function RosterPanel({
  agents,
  now,
  busy,
  onCreate,
}: {
  agents: Agent[];
  now: number;
  busy: boolean;
  onCreate: (displayName: string, persona: string) => void;
}): React.ReactElement {
  const [name, setName] = React.useState('');
  const [persona, setPersona] = React.useState('');
  const active = agents.filter((a) => a.state !== 'archived');

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    onCreate(name.trim(), persona.trim());
    setName('');
    setPersona('');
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
    </div>
  );
}
