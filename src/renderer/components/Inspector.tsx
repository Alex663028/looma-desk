import React from 'react';
import type { AppState } from '../state/app-store.ts';
import { selectActiveAgentCount } from '../state/selectors.ts';
import { Badge, Button } from './primitives.tsx';
import { UsageChart } from './UsageChart.tsx';
import { formatCost, formatTokens } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

// A docked inspector: the "what is going on" column. Panels on the right are a
// harness convention because they keep context visible while you work in the middle.
export function Inspector({
  state,
  now,
  onClose,
}: {
  state: AppState;
  now: number;
  onClose: () => void;
}): React.ReactElement {
  const selected = state.groups.find((g) => g.id === state.selectedGroupId) ?? null;
  const messages = selected ? state.messagesByGroup[selected.id] ?? [] : [];

  // The ledger owns spend: message history can be partial, while restored usage is
  // still real. Never derive aggregate cost from only the visible transcript.
  const points = state.groups.map((g) => ({
    label: g.title,
    value: state.usageByGroup[g.id]?.cost ?? 0,
  }));

  return (
    <aside className="inspector" aria-label={t('inspector.title')}>
      <header className="inspector__head">
        <h2 className="inspector__title">{t('inspector.title')}</h2>
        <Button variant="ghost" onClick={onClose}>{t('inspector.hide')}</Button>
      </header>
      <div className="inspector__body">
        <section className="inspector__section">
          <p className="inspector__label">{t('inspector.conversation')}</p>
          {selected ? (
            <>
              <div className="inspector__kv">
                <span className="inspector__k">{t('inspector.titleLabel')}</span>
                <span className="inspector__v">{selected.title}</span>
              </div>
              <div className="inspector__kv">
                <span className="inspector__k">{t('inspector.agents')}</span>
                <span className="inspector__v">{selected.members.length}</span>
              </div>
              <div className="inspector__kv">
                <span className="inspector__k">{t('inspector.messages')}</span>
                <span className="inspector__v">{messages.length}</span>
              </div>
              <div className="inspector__kv">
                <span className="inspector__k">{t('inspector.turnPolicy')}</span>
                <span className="inspector__v">{selected.turnPolicy.kind}</span>
              </div>
              <div className="inspector__kv">
                <span className="inspector__k">{t('inspector.context')}</span>
                <span className="inspector__v">{selected.contextWindow}</span>
              </div>
              <div className="inspector__kv">
                <span className="inspector__k">{t('inspector.budget')}</span>
                <span className="inspector__v">
                  {selected.budget.maxTokens !== null
                    ? `${formatTokens(selected.budget.maxTokens)} tok`
                    : t('inspector.noBudget')}
                  {selected.budget.maxCost !== null ? ` · ${formatCost(selected.budget.maxCost)}` : ''}
                </span>
              </div>
            </>
          ) : (
            <p className="hint">{t('inspector.selectConversation')}</p>
          )}
        </section>

        <section className="inspector__section">
          <p className="inspector__label">{t('inspector.spendByConversation')}</p>
          <UsageChart points={points} formatCost={formatCost} />
        </section>

        <section className="inspector__section">
          <p className="inspector__label">{t('inspector.session')}</p>
          <div className="inspector__kv">
            <span className="inspector__k">{t('usage.cost')}</span>
            <span className="inspector__v">{formatCost(state.usage.cost)}</span>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.tokensIn')}</span>
            <span className="inspector__v">{formatTokens(state.usage.tokensIn)}</span>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.tokensOut')}</span>
            <span className="inspector__v">{formatTokens(state.usage.tokensOut)}</span>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.agents')}</span>
            <span className="inspector__v">{selectActiveAgentCount(state)}</span>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.providers')}</span>
            <span className="inspector__v">{state.providers.length}</span>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.boundModels')}</span>
            <span className="inspector__v">{Object.keys(state.bindings).length}</span>
          </div>
        </section>

        <section className="inspector__section">
          <p className="inspector__label">{t('inspector.security')}</p>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.remote')}</span>
            <Badge tone={state.remoteEnabled ? 'active' : 'muted'}>
              {state.remoteEnabled ? t('inspector.on') : t('inspector.off')}
            </Badge>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.devices')}</span>
            <span className="inspector__v">{state.devices.length}</span>
          </div>
          <div className="inspector__kv">
            <span className="inspector__k">{t('inspector.auditRows')}</span>
            <span className="inspector__v">{state.audit.length}</span>
          </div>
          <p className="hint">{t('inspector.securityNote')}</p>
        </section>

        {state.error && (
          <section className="inspector__section">
            <p className="inspector__label">{t('inspector.lastError')}</p>
            <p className="hint hint--danger">{state.error}</p>
          </section>
        )}

        <p className="hint mono">{new Date(now).toLocaleTimeString()}</p>
      </div>
    </aside>
  );
}
