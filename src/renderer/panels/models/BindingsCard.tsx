import React from 'react';
import type { Agent, AgentModelBinding, Identifier } from '../../../contracts/domain.ts';
import { Card, EmptyState } from '../../components/primitives.tsx';
import { t } from '../../view-model/i18n.ts';
import type { ModelRow } from './model-types.ts';

export interface BindingsCardProps {
  models: ModelRow[];
  agents: Agent[];
  bindings: Record<Identifier, AgentModelBinding>;
  onBind: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
  /** Sets the second model tried when the primary fails; nulls clear it. */
  onBindFallback: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
}

export function BindingsCard({
  models,
  agents,
  bindings,
  onBind,
  onBindFallback,
}: BindingsCardProps): React.ReactElement {
  return (
    <Card
      title={t('models.bindings')}
      meta={<span>{Object.keys(bindings).length}</span>}
    >
      {agents.length === 0 ? (
        <EmptyState title={t('agents.empty.title')} hint={t('models.bindHint')} />
      ) : (
        <ul className="rows">
          {agents.filter((a) => a.state !== 'archived').map((a) => {
            const current = bindings[a.id];
            return (
              <li className="row" key={a.id}>
                <div className="row__main">
                  <span className="row__name">{a.displayName}</span>
                  <span className="row__meta">
                    {current ? `${current.providerId} · ${current.model}` : t('models.unbound')}
                  </span>
                </div>
                <div className="row__side row__side--stack">
                  <select
                    className="input"
                    aria-label={t('models.primary')}
                    value={current ? `${current.providerId}::${current.model}` : ''}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) { onBind(a.id, null, null); return; }
                      const [providerId, model] = v.split('::');
                      if (providerId && model) onBind(a.id, providerId, model);
                    }}
                  >
                    <option value="">{t('models.unbound')}</option>
                    {models.map((m) => (
                      <option key={`${m.providerId}::${m.model}`} value={`${m.providerId}::${m.model}`}>
                        {m.label} ({m.priceLabel})
                      </option>
                    ))}
                  </select>
                  {/* Only meaningful with a primary: a fallback is tried after
                      that one fails, not on its own. */}
                  {current && (
                    <select
                      className="input"
                      aria-label={t('models.fallback')}
                      title={t('models.fallbackHint')}
                      value={current.fallback ? `${current.fallback.providerId}::${current.fallback.model}` : ''}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) { onBindFallback(a.id, null, null); return; }
                        const [providerId, model] = v.split('::');
                        if (providerId && model) onBindFallback(a.id, providerId, model);
                      }}
                    >
                      <option value="">{t('models.noFallback')}</option>
                      {models
                        .filter((m) => !(m.providerId === current.providerId && m.model === current.model))
                        .map((m) => (
                          <option key={`${m.providerId}::${m.model}`} value={`${m.providerId}::${m.model}`}>
                            {m.label} ({m.priceLabel})
                          </option>
                        ))}
                    </select>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
