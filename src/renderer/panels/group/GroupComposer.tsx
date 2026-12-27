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
  /** member display names, for @mention completion */
  memberNames: string[];
  stopArmed: boolean;
  onTextChange: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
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
  memberNames,
  stopArmed,
  onTextChange,
  onSend,
  onStop,
  onOpenBudget,
  onSaveBudget,
  onCloseBudget,
  onBudgetDraftChange,
}: GroupComposerProps): React.ReactElement {
  const areaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const [mention, setMention] = React.useState<{ start: number; query: string; index: number } | null>(null);

  // Auto-grow with content (capped), like every coding-tool composer; a fixed
  // three-row box hides long prompts exactly when they matter.
  React.useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [composer.text, group?.id]);

  // Focus the composer when switching conversations so typing just works.
  React.useEffect(() => {
    if (group) areaRef.current?.focus();
  }, [group?.id]);

  const mentionMatches = mention
    ? memberNames.filter((n) => n.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 6)
    : [];

  function refreshMention(text: string, caret: number): void {
    const before = text.slice(0, caret);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (match && memberNames.length > 0) {
      setMention({ start: caret - match[1]!.length - 1, query: match[1]!, index: 0 });
    } else {
      setMention(null);
    }
  }

  function pickMention(name: string): void {
    if (!mention) return;
    const caret = areaRef.current?.selectionStart ?? composer.text.length;
    const next = `${composer.text.slice(0, mention.start)}@${name} ${composer.text.slice(caret)}`;
    onTextChange(next);
    setMention(null);
    requestAnimationFrame(() => {
      const el = areaRef.current;
      if (!el) return;
      el.focus();
      const pos = mention.start + name.length + 2;
      el.setSelectionRange(pos, pos);
    });
  }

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
      <div className="composer__box">
        {mention && mentionMatches.length > 0 && (
          <div className="mention-pop" role="listbox" aria-label={t('groups.mentionHint')}>
            {mentionMatches.map((name, i) => (
              <button
                key={name}
                type="button"
                role="option"
                aria-selected={i === mention.index}
                className={`mention-pop__item${i === mention.index ? ' mention-pop__item--active' : ''}`}
                onMouseDown={(e) => { e.preventDefault(); pickMention(name); }}
              >
                <span className="msg__avatar" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
                @{name}
              </button>
            ))}
          </div>
        )}
        <textarea
          id="looma-composer"
          ref={areaRef}
          className="input input--area composer__area"
          value={composer.text}
          placeholder={group ? t('groups.composerPlaceholder') : t('groups.composerDisabled')}
          rows={2}
          disabled={!group || !affordances.canSend}
          onChange={(e) => {
            onTextChange(e.target.value);
            refreshMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onKeyDown={(e) => {
            // IME composition (Chinese/Japanese/Korean input) uses Enter to
            // confirm a candidate; sending then would fire half-typed text.
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (mention && mentionMatches.length > 0) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                setMention({
                  ...mention,
                  index: (mention.index + delta + mentionMatches.length) % mentionMatches.length,
                });
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pickMention(mentionMatches[mention.index]!);
                return;
              }
              if (e.key === 'Escape') { setMention(null); return; }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onSend();
            } else if (e.key === 'Escape' && busy) {
              onStop();
            }
          }}
        />
        <div className="composer__bar">
          <span className="composer__hint">{t('groups.composerHint')}</span>
          {composer.text.length > 0 && (
            <span className="composer__count">{t('groups.chars', { n: composer.text.length })}</span>
          )}
          {busy ? (
            <button
              type="button"
              className={`composer__send composer__send--stop${stopArmed ? ' composer__send--armed' : ''}`}
              onClick={onStop}
              aria-label={stopArmed ? t('groups.stopConfirm') : t('common.stop')}
              title={stopArmed ? t('groups.stopConfirm') : t('common.stop')}
            >
              ■
            </button>
          ) : (
            <button
              type="button"
              className="composer__send"
              disabled={!group || !canSend(composer) || !affordances.canSend}
              onClick={onSend}
              aria-label={t('common.send')}
              title={t('common.send')}
            >
              {composer.status === 'sending' ? '…' : '↑'}
            </button>
          )}
        </div>
      </div>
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
