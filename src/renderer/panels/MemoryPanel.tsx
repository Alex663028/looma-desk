import React from 'react';
import type { MemoryRecord, MemoryScope, Identifier } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field } from '../components/primitives.tsx';
import { formatRelativeTime, truncate } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';
import { performAction } from '../view-model/action-feedback.ts';

const SCOPES: MemoryScope[] = ['session', 'long-term', 'persona', 'shared'];

const TONE: Record<MemoryScope, 'neutral' | 'active' | 'attention' | 'muted'> = {
  session: 'muted',
  'long-term': 'active',
  persona: 'attention',
  shared: 'neutral',
};

export function MemoryPanel({
  memories,
  now,
  onWrite,
  onForget,
}: {
  memories: MemoryRecord[];
  now: number;
  onWrite: (text: string, scope: string) => void | Promise<unknown>;
  onForget: (recordId: Identifier) => void;
}): React.ReactElement {
  const [text, setText] = React.useState('');
  const [scope, setScope] = React.useState<MemoryScope>('long-term');
  const [filter, setFilter] = React.useState<'all' | MemoryScope>('all');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const visible = filter === 'all' ? memories : memories.filter((m) => m.scope === filter);

  async function save(): Promise<void> {
    const value = text.trim();
    if (!value || saving) return;
    setError(null);
    setSaving(true);
    try {
      await performAction(
        () => onWrite(value, scope),
        // Only discard the draft after the host has persisted it. Text typed while
        // the request was in flight belongs to the next draft and is not cleared.
        () => setText((current) => current.trim() === value ? '' : current),
        setError,
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="panel">
      <Card
        title={t('memory.title')}
        meta={
          <div className="chips">
            <button type="button" className={`chip${filter === 'all' ? ' chip--on' : ''}`} onClick={() => setFilter('all')}>
              {t('common.all')} ({memories.length})
            </button>
            {SCOPES.map((s) => {
              const n = memories.filter((m) => m.scope === s).length;
              return (
                <button
                  key={s}
                  type="button"
                  className={`chip${filter === s ? ' chip--on' : ''}`}
                  onClick={() => setFilter(s)}
                >
                  {t(`memory.scope.${s}`)} ({n})
                </button>
              );
            })}
          </div>
        }
      >
        {visible.length === 0 ? (
          <EmptyState title={t('memory.empty.title')} hint={t('memory.empty.hint')} />
        ) : (
          <ul className="rows">
            {visible.map((m) => (
              <li className="row" key={m.id}>
                <div className="row__main">
                  <span className="row__sub">{truncate(m.text, 140)}</span>
                  <span className="row__meta">
                    {t('memory.importance', { n: m.importance.toFixed(2) })}
                    {' · '}
                    {m.expiresAt !== null ? t('memory.expires') : t('memory.noExpiry')}
                  </span>
                </div>
                <div className="row__side">
                  <Badge tone={TONE[m.scope]}>{t(`memory.scope.${m.scope}`)}</Badge>
                  <span className="row__meta">{formatRelativeTime(m.createdAt, now)}</span>
                  <Button variant="ghost" onClick={() => onForget(m.id)}>{t('memory.forget')}</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={t('memory.remember')}>
        <Field label={t('memory.scope')} hint={t('memory.scopeHint')}>
          <select className="input" value={scope} onChange={(e) => setScope(e.target.value as MemoryScope)}>
            {SCOPES.map((s) => <option key={s} value={s}>{t(`memory.scope.${s}`)}</option>)}
          </select>
        </Field>
        <Field label={t('memory.fact')}>
          <textarea
            className="input input--area"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('memory.factPlaceholder')}
            rows={3}
          />
        </Field>
        {error && <p className="hint hint--danger" role="alert">{error}</p>}
        <Button
          variant="primary"
          disabled={saving || text.trim().length === 0}
          onClick={() => { void save(); }}
        >
          {saving ? t('common.saving') : t('memory.save')}
        </Button>
      </Card>
    </div>
  );
}
