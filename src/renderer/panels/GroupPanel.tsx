import React from 'react';
import type { Agent, Group, GroupBudget, Message, Identifier, UsageEntry } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState } from '../components/primitives.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { agentNameMap, summarizeGroup } from '../view-model/thread.ts';
import { formatCost, formatTokens, formatRelativeTime, formatStopReason } from '../view-model/format.ts';
import {
  EMPTY_COMPOSER, canSend, beginSend, sendSucceeded, sendFailed, updateText,
  makeEventId, type ComposerState,
} from '../view-model/composer.ts';
import {
  actionsFor, groupTurns, latestAgentMessageId, composerAffordances,
  triggerMessageFor, pressWithConfirm, NO_CONFIRM, type ConfirmGate,
} from '../view-model/message-actions.ts';
import { t } from '../view-model/i18n.ts';
import {
  budgetFieldsFor, groupBudgetStatus, parseBudgetFields, raiseFields,
  type BudgetFields, type BudgetUpdateResult,
} from '../view-model/budget.ts';
import type { RoundOutcome } from '../state/app-store.ts';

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
  onSelect,
  onRunRound,
  onStopRound,
  onRetryRound,
  onUpdateBudget,
  onCreate,
  onUpdateGroup,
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
}): React.ReactElement {
  // Drafts are per conversation too: switching groups while typing must not move
  // the unfinished message into another transcript.
  const [composerByGroup, setComposerByGroup] = React.useState<Record<Identifier, ComposerState>>({});
  const [title, setTitle] = React.useState('');
  const [picked, setPicked] = React.useState<Identifier[]>([]);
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
  const [policyKind, setPolicyKind] = React.useState<Group['turnPolicy']['kind']>('round-robin');
  const [hostAgentId, setHostAgentId] = React.useState('');
  const [maxTurns, setMaxTurns] = React.useState('6');
  const [maxRelayDepth, setMaxRelayDepth] = React.useState('3');
  const [contextWindow, setContextWindow] = React.useState<Group['contextWindow']>('all');
  const [recentLimit, setRecentLimit] = React.useState('20');
  const [settingsError, setSettingsError] = React.useState<string | null>(null);
  const [settingsSaving, setSettingsSaving] = React.useState(false);

  const group = groups.find((g) => g.id === selectedGroupId) ?? null;
  const composer = group ? composerByGroup[group.id] ?? EMPTY_COMPOSER : EMPTY_COMPOSER;
  const names = agentNameMap(agents);
  const messages = group ? messagesByGroup[group.id] ?? [] : [];
  const latestAgentId = latestAgentMessageId(messages);
  const turns = groupTurns(messages);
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
    return bound.length === 1 ? bound[0]!.displayName : t('groups.memberCount', { n: bound.length });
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

  const visible = filter.trim()
    ? messages.filter((m) => m.body.toLowerCase().includes(filter.trim().toLowerCase()))
    : messages;
  const visibleTurnStarts = new Set(turns.map((t) => t.start));
  // A map avoids a linear scan per message, which made rendering quadratic.
  const indexById = React.useMemo(() => {
    const map = new Map<Identifier, number>();
    messages.forEach((m, i) => map.set(m.id, i));
    return map;
  }, [messages]);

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

  function openSettings(): void {
    if (!group) return;
    setPolicyKind(group.turnPolicy.kind);
    setHostAgentId(group.turnPolicy.hostAgentId ?? '');
    setMaxTurns(String(group.turnPolicy.maxTurnsPerRound));
    setMaxRelayDepth(String(group.turnPolicy.maxRelayDepth));
    setContextWindow(group.contextWindow);
    setRecentLimit(String(group.recentLimit));
    setSettingsError(null);
    setSettingsOpenFor(group.id);
  }

  async function saveSettings(): Promise<void> {
    if (!group) return;
    const turns = Number(maxTurns);
    const depth = Number(maxRelayDepth);
    const recent = Number(recentLimit);
    if (!Number.isInteger(turns) || turns < 1 || !Number.isInteger(depth) || depth < 0 || !Number.isInteger(recent) || recent < 1) {
      setSettingsError(t('groups.settingsFail'));
      return;
    }
    setSettingsError(null);
    setSettingsSaving(true);
    try {
      await onUpdateGroup(group.id, {
        turnPolicy: {
          kind: policyKind,
          hostAgentId: policyKind === 'host' ? (hostAgentId || group.members[0]?.agentId || null) : null,
          maxTurnsPerRound: turns,
          maxRelayDepth: depth,
        },
        contextWindow,
        recentLimit: recent,
      });
      setSettingsOpenFor(null);
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e));
    } finally {
      setSettingsSaving(false);
    }
  }

  function togglePick(id: Identifier): void {
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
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
    <div className="panel panel--split">
      <div className="panel__list">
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

        <Card title={t('groups.new')}>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              onCreate(title.trim(), picked);
              setTitle('');
              setPicked([]);
            }}
          >
            <input
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('groups.titlePlaceholder')}
              required
            />
            <div className="chips">
              {agents.filter((a) => a.state !== 'archived').map((a) => (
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
            <Button variant="primary" type="submit" disabled={busy || title.trim().length === 0 || picked.length < 2}>
              {t('groups.create', { n: picked.length })}
            </Button>
          </form>
        </Card>
      </div>

      <div className="panel__detail">
        <Card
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
                  onClick={() => {
                    if (settingsOpenFor === group.id) setSettingsOpenFor(null);
                    else openSettings();
                  }}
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
            <form
              className="form form--inline"
              onSubmit={(e) => { e.preventDefault(); void saveSettings(); }}
            >
              <label className="field">
                <span>{t('groups.turnPolicy')}</span>
                <select
                  className="input input--compact"
                  value={policyKind}
                  onChange={(e) => setPolicyKind(e.target.value as Group['turnPolicy']['kind'])}
                >
                  <option value="round-robin">{t('groups.policy.round-robin')}</option>
                  <option value="mention">{t('groups.policy.mention')}</option>
                  <option value="host">{t('groups.policy.host')}</option>
                  <option value="relay">{t('groups.policy.relay')}</option>
                </select>
              </label>
              {policyKind === 'host' && (
                <label className="field">
                  <span>{t('groups.policyHost')}</span>
                  <select
                    className="input input--compact"
                    value={hostAgentId}
                    onChange={(e) => setHostAgentId(e.target.value)}
                  >
                    <option value="">{t('groups.hostDefault')}</option>
                    {group.members.map((member) => (
                      <option key={member.agentId} value={member.agentId}>{names[member.agentId] ?? member.agentId}</option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field">
                <span>{t('groups.maxTurnsPerRound')}</span>
                <input className="input input--compact" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} inputMode="numeric" />
              </label>
              <label className="field">
                <span>{t('groups.maxRelayDepth')}</span>
                <input className="input input--compact" value={maxRelayDepth} onChange={(e) => setMaxRelayDepth(e.target.value)} inputMode="numeric" />
              </label>
              <label className="field">
                <span>{t('groups.contextWindow')}</span>
                <select
                  className="input input--compact"
                  value={contextWindow}
                  onChange={(e) => setContextWindow(e.target.value as Group['contextWindow'])}
                >
                  <option value="all">{t('groups.context.all')}</option>
                  <option value="recent">{t('groups.context.recent')}</option>
                  <option value="mentions-only">{t('groups.context.mentions-only')}</option>
                </select>
              </label>
              {contextWindow === 'recent' && (
                <label className="field">
                  <span>{t('groups.recentLimit')}</span>
                  <input className="input input--compact" value={recentLimit} onChange={(e) => setRecentLimit(e.target.value)} inputMode="numeric" />
                </label>
              )}
              <Button variant="primary" type="submit" disabled={settingsSaving}>
                {t('groups.settingsSave')}
              </Button>
              <Button type="button" onClick={() => setSettingsOpenFor(null)}>
                {t('groups.budgetCancel')}
              </Button>
              {settingsError && <p className="hint hint--danger">{settingsError}</p>}
            </form>
          )}
          {visible.length === 0 ? (
            <EmptyState
              title={filter ? t('groups.noMatch') : t('groups.noMessages')}
              hint={filter ? t('groups.noMatchHint') : t('groups.noMessagesHint')}
            />
          ) : (
            <ol className="timeline">
              {visible.map((m) => {
                const originalIndex = indexById.get(m.id) ?? -1;
                const startsTurn = visibleTurnStarts.has(originalIndex);
                const isLatestAgent = m.id === latestAgentId;
                const actions = actionsFor(m, {
                  running: busy,
                  canWrite: true,
                  isLatestAgent,
                  canRetry: affordances.canSend,
                });
                const stopKey = group ? `stop:${group.id}` : '';
                const author = m.author.kind === 'human'
                  ? t('groups.you')
                  : m.author.kind === 'agent'
                    ? names[m.author.agentId] ?? 'Agent'
                    : t('groups.system');
                return (
                  <li
                    key={m.id}
                    className={`msg msg--${m.author.kind} msg--${m.kind}${startsTurn ? ' msg--turn-start' : ''}`}
                  >
                    <div className="msg__head">
                      <span className="msg__author">{author}</span>
                      <span className="msg__time">{formatRelativeTime(m.createdAt, now)}</span>
                      {m.usage && (
                        <span className="msg__usage">
                          {formatTokens(m.usage.tokensIn)}→{formatTokens(m.usage.tokensOut)} · {formatCost(m.usage.cost)}
                        </span>
                      )}
                      {m.inert && <Badge tone="attention">{t('remote.readOnly')}</Badge>}
                      {m.kind === 'tool-call' && <Badge tone="muted">{t('thread.tool')}</Badge>}
                      <span className="msg__actions">
                        {actions.map((a) => (
                          <button
                            key={a.action}
                            type="button"
                            className="msg__action"
                            title={a.hint}
                            disabled={a.action === 'retry' && (retrying || budgetBlocked)}
                            onClick={() => {
                              if (a.action === 'copy') void copyMessage(m);
                              if (a.action === 'quote') quote(m);
                              if (a.action === 'retry') void retry(m);
                              if (a.action === 'stop') void stop();
                            }}
                          >
                            {a.action === 'copy' && copied === m.id
                              ? t('common.copied')
                              : a.action === 'stop' && confirmGate.key === stopKey
                                ? t('groups.stopConfirm')
                                : actionLabel(a.action)}
                          </button>
                        ))}
                      </span>
                    </div>
                    <div className="msg__body">
                      {m.kind === 'tool-call' || m.kind === 'tool-result'
                        ? <pre className="msg__toolpre">{m.body}</pre>
                        : <Markdown source={m.body} />}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
              {live && (
                <div className="msg msg--agent msg--text msg--live" aria-live="polite">
                  <div className="msg__head">
                    <span className="msg__author">{names[live.agentId] ?? 'Agent'}</span>
                    <Badge tone="active">{t('groups.streaming')}</Badge>
                  </div>
                  <div className="msg__body">
                    <Markdown source={live.text} />
                  </div>
                </div>
              )}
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
              <Button variant="secondary" onClick={() => openBudget(true)} disabled={budgetSaving}>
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
            onChange={(e) => {
              const text = e.target.value;
              if (group) setComposerFor(group.id, (current) => updateText(current, text));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {budgetOpen && group && (
            <form
              className="form form--inline"
              onSubmit={(e) => { e.preventDefault(); void saveBudget(); }}
            >
              <label className="field">
                <span>{t('groups.budgetTokensLabel')}</span>
                <input
                  className="input"
                  inputMode="numeric"
                  value={budgetDraft.tokens}
                  placeholder={t('groups.budgetUnlimited')}
                  onChange={(e) => setBudgetDraft((d) => ({ ...d, tokens: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>{t('groups.budgetCostLabel')}</span>
                <input
                  className="input"
                  inputMode="decimal"
                  value={budgetDraft.cost}
                  placeholder={t('groups.budgetUnlimited')}
                  onChange={(e) => setBudgetDraft((d) => ({ ...d, cost: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>{t('groups.budgetTurnsLabel')}</span>
                <input
                  className="input"
                  inputMode="numeric"
                  value={budgetDraft.turns}
                  placeholder={t('groups.budgetUnlimited')}
                  onChange={(e) => setBudgetDraft((d) => ({ ...d, turns: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>{t('groups.budgetTimeoutLabel')}</span>
                <input
                  className="input"
                  inputMode="numeric"
                  value={budgetDraft.timeout}
                  placeholder={t('groups.budgetUnlimited')}
                  onChange={(e) => setBudgetDraft((d) => ({ ...d, timeout: e.target.value }))}
                />
              </label>
              <Button variant="primary" type="submit" disabled={budgetSaving}>
                {t('groups.budgetSave')}
              </Button>
              <Button
                variant="secondary"
                type="button"
                disabled={budgetSaving}
                onClick={() => { setBudgetOpenFor(null); setBudgetError(null); }}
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
              onClick={() => { void send(); }}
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
      </div>
    </div>
  );
}

/** Message actions are internal identifiers; the interface shows translated verbs. */
function actionLabel(action: string): string {
  switch (action) {
    case 'copy': return t('common.copy');
    case 'quote': return t('common.quote');
    case 'retry': return t('common.retry');
    case 'stop': return t('common.stop');
    default: return action;
  }
}
