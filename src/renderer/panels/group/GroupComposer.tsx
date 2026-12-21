import React from 'react';
import type { Group } from '../../../contracts/domain.ts';
import { Badge, Button } from '../../components/primitives.tsx';
import { formatCost, formatTokens } from '../../view-model/format.ts';
import { canSend, type ComposerState } from '../../view-model/composer.ts';
import type { ComposerAffordances } from '../../view-model/message-actions.ts';
import type { BudgetFields, GroupBudgetStatus } from '../../view-model/budget.ts';
import { t } from '../../view-model/i18n.ts';

export interface GroupComposerProps {
  group: Group | null;
  composer: ComposerState;
  affordances: ComposerAffordances;
  budgetStatus: GroupBudgetStatus;
  budgetBlocked: boolean;
  budgetOpen: boolean;
  budgetDraft: BudgetFields;
  budgetError: string | null;
  budgetSaving: boolean;
  busy: boolean;
  onTextChange: (text: string) => void;
  onSend: () => void;
  onOpenBudget: () => void;
  onSaveBudget: () => void;
  onCloseBudget: () => void;
  onBudgetDraftChange: React.Dispatch<React.SetStateAction<BudgetFields>>;
}

export function GroupComposer({
  group,
  composer,
  affordances,
  budgetStatus,
  budgetBlocked,
  budgetOpen,
  budgetDraft,
  budgetError,
  budgetSaving,
  busy,
  onTextChange,
  onSend,
  onOpenBudget,
  onSaveBudget,
  onCloseBudget,
  onBudgetDraftChange,
}: GroupComposerProps): React.ReactElement {
  return (
    <div className="composer">
      <div className="composer__meta">
        <span className="mono">{t('common.model')}: {affordances.modelLabel}</span>
        {affordances.tokensLeft !== null && (
          <span className="mono">
            {t('common.budget')}: {formatTokens(affordances.tokensLeft)} {t('common.left')}
          </span>
        )}
        <span className="mono">
          {t('groups.usageSummary', {
            tokens: formatTokens(budgetStatus.tokensUsed),
            cost: formatCost(budgetStatus.costUsed),
          })}
        </span>
        {budgetStatus.costUsed > 0
          && group?.budget.maxCost !== null
          && group?.budget.maxCost !== undefined && (
          <span className="mono">
            {t('groups.costRemaining', {
              cost: formatCost(Math.max(0, group.budget.maxCost - budgetStatus.costUsed)),
            })}
          </span>
        )}
        {budgetStatus.restoredHardStop && (
          <Badge tone="danger">{t('groups.restoredHardStop')}</Badge>
        )}
        {budgetStatus.tokensExhausted && <span className="hint hint--danger">{t('groups.tokensExhausted')}</span>}
        {budgetStatus.costExhausted && <span className="hint hint--danger">{t('groups.costExhausted')}</span>}
        {affordances.budgetWarningKey && (
          <span className="hint hint--danger">
            {t(affordances.budgetWarningKey, { n: affordances.tokensLeft ?? 0 })}
          </span>
        )}
        {group && budgetBlocked && (
          <Button variant="secondary" onClick={onOpenBudget} disabled={budgetSaving}>
            {t('groups.budgetRaise')}
          </Button>
        )}
      </div>
      <textarea
        className="input input--area"
        value={composer.text}
        placeholder={group ? t('groups.composerPlaceholder') : t('groups.composerDisabled')}
        rows={3}
        disabled={!group || !affordances.canSend}
        onChange={(e) => onTextChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            onSend();
          }
        }}
      />
      {budgetOpen && group && (
        <form
          className="form form--inline"
          onSubmit={(e) => { e.preventDefault(); onSaveBudget(); }}
        >
          <label className="field">
            <span>{t('groups.budgetTokensLabel')}</span>
            <input
              className="input"
              inputMode="numeric"
              value={budgetDraft.tokens}
              placeholder={t('groups.budgetUnlimited')}
              onChange={(e) => onBudgetDraftChange((d) => ({ ...d, tokens: e.target.value }))}
            />
          </label>
          <label className="field">
            <span>{t('groups.budgetCostLabel')}</span>
            <input
              className="input"
              inputMode="decimal"
              value={budgetDraft.cost}
              placeholder={t('groups.budgetUnlimited')}
              onChange={(e) => onBudgetDraftChange((d) => ({ ...d, cost: e.target.value }))}
            />
          </label>
          <label className="field">
            <span>{t('groups.budgetTurnsLabel')}</span>
            <input
              className="input"
              inputMode="numeric"
              value={budgetDraft.turns}
              placeholder={t('groups.budgetUnlimited')}
              onChange={(e) => onBudgetDraftChange((d) => ({ ...d, turns: e.target.value }))}
            />
          </label>
          <label className="field">
            <span>{t('groups.budgetTimeoutLabel')}</span>
            <input
              className="input"
              inputMode="numeric"
              value={budgetDraft.timeout}
              placeholder={t('groups.budgetUnlimited')}
              onChange={(e) => onBudgetDraftChange((d) => ({ ...d, timeout: e.target.value }))}
            />
          </label>
          <Button variant="primary" type="submit" disabled={budgetSaving}>
            {t('groups.budgetSave')}
          </Button>
          <Button
            variant="secondary"
            type="button"
            disabled={budgetSaving}
            onClick={onCloseBudget}
          >
            {t('groups.budgetCancel')}
          </Button>
          {budgetError && <p className="hint hint--danger">{budgetError}</p>}
        </form>
      )}
      <div className="composer__side">
        <Button
          variant="primary"
          disabled={!group || !canSend(composer) || busy || !affordances.canSend}
          onClick={onSend}
        >
          {composer.status === 'sending' ? t('common.sending') : t('common.send')}
        </Button>
        {composer.status === 'failed' && (
          <p className="hint hint--danger">
            {t('common.no')}: {composer.error}. {t('groups.noMessagesHint')}
          </p>
        )}
        {affordances.blockedReasonKey && (
          <p className="hint hint--danger">{t(affordances.blockedReasonKey, { n: affordances.tokensLeft ?? 0 })}</p>
        )}
      </div>
    </div>
  );
}
