import React from 'react';
import type { Group, Identifier, UsageEntry } from '../../contracts/domain.ts';
import { Card, EmptyState } from '../components/primitives.tsx';
import { formatCost, formatTokens } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';
import { conversationUsageRows } from '../view-model/usage-view.ts';

export function UsagePanel({
  usage,
  byGroup,
  groups,
}: {
  usage: UsageEntry;
  byGroup: Record<Identifier, UsageEntry>;
  groups: Group[];
}): React.ReactElement {
  const rows = conversationUsageRows(byGroup, groups);

  const totalTokens = usage.tokensIn + usage.tokensOut;
  const maxCost = rows.reduce((m, r) => Math.max(m, r.usage.cost), 0);

  return (
    <div className="panel">
      <Card title={t('usage.title')} meta={<span>{formatCost(usage.cost)}</span>}>
        <dl className="stats">
          <div className="stat">
            <dt>{t('usage.tokensIn')}</dt><dd>{formatTokens(usage.tokensIn)}</dd>
          </div>
          <div className="stat">
            <dt>{t('usage.tokensOut')}</dt><dd>{formatTokens(usage.tokensOut)}</dd>
          </div>
          <div className="stat">
            <dt>{t('usage.totalTokens')}</dt><dd>{formatTokens(totalTokens)}</dd>
          </div>
          <div className="stat">
            <dt>{t('usage.cost')}</dt><dd>{formatCost(usage.cost)}</dd>
          </div>
        </dl>
        <p className="hint">{t('usage.budgetNote')}</p>
      </Card>

      <Card title={t('usage.byConversation')} meta={<span>{rows.length}</span>}>
        {rows.length === 0 ? (
          <EmptyState title={t('usage.empty.title')} hint={t('usage.empty.hint')} />
        ) : (
          <ul className="rows">
            {rows.map((r) => (
              <li className="row" key={r.id}>
                <div className="row__main">
                  <span className="row__name">{r.label}</span>
                  <span className="row__meta">
                    {t('usage.tokensPair', {
                      in: formatTokens(r.usage.tokensIn),
                      out: formatTokens(r.usage.tokensOut),
                    })}
                  </span>
                  <div className="bar">
                    <div
                      className="bar__fill"
                      style={{ width: maxCost > 0 ? `${Math.max(2, (r.usage.cost / maxCost) * 100)}%` : '0%' }}
                    />
                  </div>
                </div>
                <div className="row__side">
                  <span className="row__meta">{formatCost(r.usage.cost)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
