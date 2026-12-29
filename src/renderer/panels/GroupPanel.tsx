import React from 'react';
import type { Agent, Group, GroupBudget, Message, Identifier, UsageEntry } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState } from '../components/primitives.tsx';
import { agentNameMap, summarizeGroup } from '../view-model/thread.ts';
import { formatCost, formatStopReason } from '../view-model/format.ts';
import {
  EMPTY_COMPOSER, beginSend, sendSucceeded, sendFailed, updateText,
  makeEventId, type ComposerState,
} from '../view-model/composer.ts';
import {
  composerAffordances, triggerMessageFor, pressWithConfirm, NO_CONFIRM, type ConfirmGate,
} from '../view-model/message-actions.ts';
import { t } from '../view-model/i18n.ts';
import {
  budgetFieldsFor, groupBudgetStatus, parseBudgetFields, raiseFields,
  type BudgetFields, type BudgetUpdateResult,
} from '../view-model/budget.ts';
import type { RoundOutcome } from '../state/app-store.ts';
import { GroupListCard } from './group/GroupListCard.tsx';
import { GroupSettingsForm } from './group/GroupSettingsForm.tsx';
import { GroupTimeline } from './group/GroupTimeline.tsx';
import { GroupComposer } from './group/GroupComposer.tsx';
import { browserStorage } from '../view-model/browser-storage.ts';

const ZERO_USAGE: UsageEntry = { tokensIn: 0, tokensOut: 0, cost: 0 };

export function GroupPanel({
  agents,
  groups,
  messagesByGroup,
  usageByGroup,
  hardStops,
  lastRoundByGroup,
  selectedGroupId,
  now,
  busy,
  activeAgentIds,
  live,
  pendingApprovals,
  onSelect,
  onRunRound,
  onStopRound,
  onRetryRound,
  onUpdateBudget,
  onCreate,
  onUpdateGroup,
  hideList = false,
}: {
  agents: Agent[];
  groups: Group[];
  messagesByGroup: Record<Identifier, Message[]>;
  usageByGroup: Record<Identifier, UsageEntry>;
  hardStops: Identifier[];
  lastRoundByGroup: Record<Identifier, RoundOutcome>;
  selectedGroupId: Identifier | null;
  now: number;
  busy: boolean;
  /** agents mid-way through an adapter call, from the host's live view */
  activeAgentIds: Identifier[];
  /** answer text being streamed for the selected conversation, if any */
  live: { agentId: Identifier; text: string } | null;
  pendingApprovals: number;
  onSelect: (id: Identifier) => void;
  onRunRound: (groupId: Identifier, eventId: string, body: string) => Promise<RoundOutcome>;
  /** cancels the round that is running; resolves once the host accepted the request */
  onStopRound: (groupId: Identifier) => Promise<void>;
  /** re-asks the question behind a reply, with a fresh idempotency key */
  onRetryRound: (groupId: Identifier, body: string) => Promise<RoundOutcome>;
  /** changes a conversation's caps; returns the current caps and hard-stop state */
  onUpdateBudget: (groupId: Identifier, patch: Partial<GroupBudget>) => Promise<BudgetUpdateResult>;
  onCreate: (title: string, agentIds: Identifier[]) => void;
  onUpdateGroup: (groupId: Identifier, patch: {
    turnPolicy?: Partial<Group['turnPolicy']>;
    contextWindow?: Group['contextWindow'];
    recentLimit?: number;
  }) => Promise<void>;
  /** the app shell hosts the conversation list in its sidebar */
  hideList?: boolean;
}): React.ReactElement {
  // Drafts are per conversation too: switching groups while typing must not move
  // the unfinished message into another transcript.
  const [composerByGroup, setComposerByGroup] = React.useState<Record<Identifier, ComposerState>>(() => {
    // Drafts survive a reload too, not just a group switch.
    try {
      const raw = browserStorage()?.getItem('looma-drafts');
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Record<string, string>;
      return Object.fromEntries(Object.entries(parsed)
        .filter(([, text]) => typeof text === 'string' && text.length > 0)
        .map(([id, text]) => [id, { ...EMPTY_COMPOSER, text }]));
    } catch { return {}; }
  });
  React.useEffect(() => {
    try {
      const drafts = Object.fromEntries(Object.entries(composerByGroup)
        .filter(([, c]) => c.text.length > 0).map(([id, c]) => [id, c.text]));
      browserStorage()?.setItem('looma-drafts', JSON.stringify(drafts));
    } catch { /* storage is best-effort */ }
  }, [composerByGroup]);

  // '/' focuses the composer from anywhere in the pane (unless already typing).
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (target?.isContentEditable) return;
      e.preventDefault();
      document.getElementById('looma-composer')?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [copied, setCopied] = React.useState<Identifier | null>(null);
  const [filter, setFilter] = React.useState('');
  // One armed control at a time: stopping is agreed by pressing twice, so a stray
  // click on a message cannot cancel work the person did not mean to cancel.
  const [confirmGate, setConfirmGate] = React.useState<ConfirmGate>(NO_CONFIRM);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [retrying, setRetrying] = React.useState(false);
  // Budget editing lives here, next to the warning that asks for it. The chip used
  // to say "Raise it to continue" with nothing anywhere in the interface to press.
  const [budgetOpenFor, setBudgetOpenFor] = React.useState<Identifier | null>(null);
  const [budgetDraft, setBudgetDraft] = React.useState<BudgetFields>({ tokens: '', cost: '', turns: '', timeout: '' });
  const [budgetError, setBudgetError] = React.useState<string | null>(null);
  const [budgetSaving, setBudgetSaving] = React.useState(false);
  const [settingsOpenFor, setSettingsOpenFor] = React.useState<Identifier | null>(null);
  const [settingsSaving, setSettingsSaving] = React.useState(false);

  const group = groups.find((g) => g.id === selectedGroupId) ?? null;
  const composer = group ? composerByGroup[group.id] ?? EMPTY_COMPOSER : EMPTY_COMPOSER;
  const names = agentNameMap(agents);
  const messages = group ? messagesByGroup[group.id] ?? [] : [];
  // Who in this conversation is mid-turn right now. Filtering by membership keeps
  // work in another conversation out of this card's label.
  const workingNames = (group?.members ?? [])
    .map((m) => m.agentId)
    .filter((id) => activeAgentIds.includes(id))
    .map((id) => names[id] ?? 'Agent');

  // The bound model for the agents in this conversation, surfaced in the composer.
  const modelLabel = (() => {
    if (!group) return null;
    const bound = group.members
      .map((m) => agents.find((a) => a.id === m.agentId))
      .filter((a): a is Agent => !!a);
    if (bound.length === 0) return null;
    const models = [...new Set(bound.map((a) => a.model.model.trim()).filter(Boolean))];
    if (models.length === 0) return t('models.unbound');
    return models.length === 1 ? models[0]! : t('groups.memberCount', { n: bound.length });
  })();

  const groupUsage = group ? usageByGroup[group.id] ?? ZERO_USAGE : ZERO_USAGE;
  const budgetStatus = groupBudgetStatus({
    budget: group?.budget,
    usage: groupUsage,
    hardStopped: group ? hardStops.includes(group.id) : false,
  });
  const lastRound = group ? lastRoundByGroup[group.id] ?? null : null;
  const budgetBlocked = budgetStatus.budgetStopped || lastRound?.reason === 'budget';
  const budgetOpen = group !== null && budgetOpenFor === group.id;

  const affordances = composerAffordances({
    modelLabel,
    canWrite: true,
    tokensLeft: budgetStatus.tokensLeft,
    budgetStopped: budgetBlocked,
    agents: group?.members.length ?? 0,
  });

  function setComposerFor(groupId: Identifier, update: (current: ComposerState) => ComposerState): void {
    setComposerByGroup((all) => ({
      ...all,
      [groupId]: update(all[groupId] ?? EMPTY_COMPOSER),
    }));
  }

  async function send(): Promise<void> {
    if (!group || !affordances.canSend || busy) return;
    const sending = beginSend(composer, makeEventId);
    if (sending.eventId === null) return;
    const sendingGroupId = group.id;
    setComposerFor(sendingGroupId, () => sending);
    try {
      await onRunRound(sendingGroupId, sending.eventId, sending.text);
      setComposerFor(sendingGroupId, () => sendSucceeded(sending));
    } catch (e) {
      setComposerFor(sendingGroupId, () => sendFailed(sending, e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * Opens the editor prefilled with a suggested raise.
   *
   * `raise` doubles the caps that caused the stop; plain editing shows the stored
   * values. A blank field means "no limit", which is how the interface already
   * spells an absent cap.
   */
  function openBudget(raise: boolean): void {
    if (!group) return;
    setBudgetDraft(raise ? raiseFields(group.budget) : budgetFieldsFor(group.budget));
    setBudgetError(null);
    setBudgetOpenFor(group.id);
  }

  async function saveBudget(): Promise<void> {
    if (!group) return;
    const parsed = parseBudgetFields(budgetDraft);
    if (!parsed.ok) {
      setBudgetError(t('groups.budgetInvalid'));
      return;
    }
    setBudgetError(null);
    setBudgetSaving(true);
    try {
      const savingGroupId = group.id;
      const result = await onUpdateBudget(savingGroupId, parsed.patch);
      // The host re-checks the new caps against spend already on the ledger; when it
      // still refuses, say so here instead of closing on a control that did nothing.
      if (result.blocked) setBudgetError(t('groups.budgetStillStopped'));
      else setBudgetOpenFor((openFor) => openFor === savingGroupId ? null : openFor);
    } catch (e) {
      setBudgetError(e instanceof Error ? e.message : String(e));
    } finally {
      setBudgetSaving(false);
    }
  }

  function toggleSettings(): void {
    if (!group) return;
    if (settingsOpenFor === group.id) {
      setSettingsOpenFor(null);
      return;
    }
    setSettingsOpenFor(group.id);
  }

  async function copyMessage(m: Message): Promise<void> {
    try {
      await navigator.clipboard.writeText(m.body);
      setCopied(m.id);
      setTimeout(() => setCopied((c) => (c === m.id ? null : c)), 1500);
    } catch {
      setCopied(null);
    }
  }

  function quote(m: Message): void {
    const quoted = m.body.split('\n').map((line) => `> ${line}`).join('\n');
    if (group) setComposerFor(group.id, (c) => updateText(c, `${quoted}\n\n`));
  }

  /** Stops the running round, asking for a second press first. */
  async function stop(): Promise<void> {
    if (!group) return;
    const key = `stop:${group.id}`;
    const pressed = pressWithConfirm(confirmGate, key, Date.now());
    setConfirmGate(pressed.gate);
    if (!pressed.fire) return;
    setActionError(null);
    try {
      await onStopRound(group.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Re-asks the question that produced this reply.
   *
   * Resubmitted through the same path as the composer so the new round is
   * indistinguishable from one the person typed: same budget checks, same stop
   * control, same persisted history.
   */
  async function retry(m: Message): Promise<void> {
    if (!group || !affordances.canSend || busy) return;
    const trigger = triggerMessageFor(messages, m.id);
    if (!trigger) {
      // A reply with no question before it cannot be re-asked; say so rather than
      // doing nothing, which is the bug this whole change exists to fix.
      setActionError(t('groups.retryNoTrigger'));
      return;
    }
    setActionError(null);
    setRetrying(true);
    try {
      await onRetryRound(group.id, trigger.body);
    } catch (e) {
      // The draft in the composer is untouched: a retry of an old message must not
      // erase what the person is currently writing.
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className={`panel panel--split panel--conversation${hideList ? ' panel--conversation-solo' : ''}`}>
      {!hideList && (
      <div className="panel__list">
        <GroupListCard
          agents={agents}
          groups={groups}
          messagesByGroup={messagesByGroup}
          usageByGroup={usageByGroup}
          hardStops={hardStops}
          selectedGroupId={selectedGroupId}
          now={now}
          busy={busy}
          onSelect={onSelect}
          onCreate={onCreate}
        />
      </div>
      )}

      <div className="panel__detail panel__detail--conversation">
        <Card
          className="card--conversation"
          title={group ? group.title : t('groups.pickFirst')}
          meta={
            group ? (
              <div className="toolbar">
                <input
                  className="input input--search"
                  value={filter}
                  placeholder={t('groups.filterPlaceholder')}
                  onChange={(e) => setFilter(e.target.value)}
                />
                <span>{summarizeGroup(group, messages, formatCost).budgetLabel}</span>
                {workingNames.length > 0 && (
                  <Badge tone="active">{t('groups.working', { names: workingNames.join(', ') })}</Badge>
                )}
                <Button variant="secondary" onClick={() => openBudget(false)} disabled={budgetSaving}>
                  {t('groups.budgetEdit')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={settingsSaving}
                  onClick={toggleSettings}
                >
                  {t('groups.settings')}
                </Button>
                {/* Offered only while a round is actually running: outside that
                    window the host's flag would be cleared at the next round start,
                    so the control would appear to do nothing. */}
                {busy && (
                  <Button variant="danger" onClick={() => { void stop(); }}>
                    {confirmGate.key === `stop:${group.id}` ? t('groups.stopConfirm') : t('groups.stopRound')}
                  </Button>
                )}
              </div>
            ) : undefined
          }
        >
          {group === null ? (
            <EmptyState title={t('groups.pickFirst')} hint={t('groups.pickHint')} />
          ) : (
            <>
              {settingsOpenFor === group.id && (
                <GroupSettingsForm
                  group={group}
                  names={names}
                  onUpdateGroup={onUpdateGroup}
                  onClose={() => setSettingsOpenFor(null)}
                  onSavingChange={setSettingsSaving}
                />
              )}
              <GroupTimeline
                group={group}
                messages={messages}
                filter={filter}
                names={names}
                now={now}
                busy={busy}
                canRetry={affordances.canSend}
                retrying={retrying}
                budgetBlocked={budgetBlocked}
                copied={copied}
                confirmGate={confirmGate}
                live={live}
                workingNames={workingNames}
                pendingApprovals={pendingApprovals}
                onSuggest={(text) => {
                  setComposerFor(group.id, (c) => updateText(c, text));
                  document.getElementById('looma-composer')?.focus();
                }}
                onCopy={(m) => { void copyMessage(m); }}
                onQuote={quote}
                onRetry={(m) => { void retry(m); }}
                onStop={() => { void stop(); }}
              />
            </>
          )}
          {actionError && <p className="hint hint--danger">{actionError}</p>}
          {/* Shown once the stop control is armed, so the second press is informed. */}
          {busy && group && confirmGate.key === `stop:${group.id}` && (
            <p className="hint">{t('groups.stoppedHint')}</p>
          )}
          {lastRound && (
            <p className="hint">
              {t('groups.lastRound')} {formatStopReason(lastRound.reason)}
              {lastRound.detail && <span className="hint hint--danger"> · {lastRound.detail}</span>}
            </p>
          )}
          {/* A fallback answered, so the round worked — but on another endpoint.
              Saying so is the difference between a silent substitution and a
              deliberate one the person can act on. */}
          {lastRound && lastRound.failovers > 0 && lastRound.servedBy && (
            <p className="hint hint--attention">{t('groups.failover', { model: lastRound.servedBy.model })}</p>
          )}
        </Card>

        <GroupComposer
          group={group}
          composer={composer}
          affordances={affordances}
          budgetStatus={budgetStatus}
          budgetBlocked={budgetBlocked}
          budgetOpen={budgetOpen}
          budgetDraft={budgetDraft}
          budgetError={budgetError}
          budgetSaving={budgetSaving}
          busy={busy}
          memberNames={(group?.members ?? []).map((m) => names[m.agentId] ?? 'Agent')}
          stopArmed={group !== null && confirmGate.key === `stop:${group.id}`}
          onStop={() => { void stop(); }}
          onTextChange={(text) => {
            if (group) setComposerFor(group.id, (current) => updateText(current, text));
          }}
          onSend={() => { void send(); }}
          onOpenBudget={() => openBudget(true)}
          onSaveBudget={() => { void saveBudget(); }}
          onCloseBudget={() => { setBudgetOpenFor(null); setBudgetError(null); }}
          onBudgetDraftChange={setBudgetDraft}
        />
      </div>
    </div>
  );
}
