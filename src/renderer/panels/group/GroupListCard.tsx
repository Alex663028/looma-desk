import React from 'react';
import type { Agent, Group, Identifier, Message, UsageEntry } from '../../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState } from '../../components/primitives.tsx';
import { summarizeGroup } from '../../view-model/thread.ts';
import { formatCost, formatTokens, formatRelativeTime } from '../../view-model/format.ts';
import { t } from '../../view-model/i18n.ts';

export interface GroupListCardProps {
  agents: Agent[];
  groups: Group[];
  messagesByGroup: Record<Identifier, Message[]>;
  usageByGroup: Record<Identifier, UsageEntry>;
  hardStops: Identifier[];
  selectedGroupId: Identifier | null;
  now: number;
  busy: boolean;
  onSelect: (id: Identifier) => void;
  onCreate: (title: string, agentIds: Identifier[]) => void;
}

export function GroupListCard({
  agents,
  groups,
  messagesByGroup,
  usageByGroup,
  hardStops,
  selectedGroupId,
  now,
  busy,
  onSelect,
  onCreate,
}: GroupListCardProps): React.ReactElement {
  const [title, setTitle] = React.useState('');
  const available = agents.filter((a) => a.state !== 'archived');
  // Preselect the first agent so "new conversation" is one click, like every
  // chat app; a single agent is a valid conversation.
  const [picked, setPicked] = React.useState<Identifier[]>([]);
  React.useEffect(() => {
    setPicked((prev) => {
      const valid = prev.filter((id) => available.some((a) => a.id === id));
      if (valid.length > 0) return valid;
      return available.length > 0 ? [available[0]!.id] : [];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available.map((a) => a.id).join(',')]);

  function togglePick(id: Identifier): void {
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  return (
    <>
      <Card title={t('groups.new')}>
        {available.length === 0 ? (
          <EmptyState title={t('groups.new')} hint={t('groups.noAgents')} />
        ) : (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              if (picked.length < 1) return;
              const fallback = available
                .filter((a) => picked.includes(a.id))
                .map((a) => a.displayName)
                .join(' · ');
              onCreate(title.trim() || fallback || t('groups.new'), picked);
              setTitle('');
            }}
          >
            <input
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('groups.titlePlaceholder')}
            />
            <div className="chips">
              {available.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className={`chip${picked.includes(a.id) ? ' chip--on' : ''}`}
                  aria-pressed={picked.includes(a.id)}
                  onClick={() => togglePick(a.id)}
                >
                  {a.displayName}
                </button>
              ))}
            </div>
            <Button
              variant="primary"
              type="submit"
              disabled={busy || picked.length < 1 || picked.length > 6}
              title={picked.length < 1 ? t('groups.pickAtLeastOne') : undefined}
            >
              {t('groups.create', { n: picked.length })}
            </Button>
          </form>
        )}
      </Card>

      <Card title={t('groups.title')} meta={<span>{groups.length}</span>}>
        {groups.length === 0 ? (
          <EmptyState title={t('groups.empty.title')} hint={t('groups.empty.hint')} />
        ) : (
          <ul className="rows">
            {groups.map((g) => {
              const summary = summarizeGroup(g, messagesByGroup[g.id] ?? [], formatCost);
              return (
                <li
                  key={g.id}
                  className={`row row--pick${g.id === selectedGroupId ? ' row--active' : ''}`}
                  onClick={() => onSelect(g.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter') onSelect(g.id); }}
                >
                  <div className="row__main">
                    <span className="row__name">{summary.title}</span>
                    <span className="row__sub">{summary.lastPreview}</span>
                  </div>
                  <div className="row__side">
                    <span className="row__meta">{t('groups.memberCount', { n: summary.memberCount })}</span>
                    <span className="row__meta">
                      {t('groups.usageSummary', {
                        tokens: formatTokens((usageByGroup[g.id]?.tokensIn ?? 0) + (usageByGroup[g.id]?.tokensOut ?? 0)),
                        cost: formatCost(usageByGroup[g.id]?.cost ?? 0),
                      })}
                    </span>
                    {hardStops.includes(g.id) && (
                      <Badge tone="danger">{t('groups.restoredHardStop')}</Badge>
                    )}
                    {summary.lastActivityAt !== null && (
                      <span className="row__meta">{formatRelativeTime(summary.lastActivityAt, now)}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </>
  );
}
