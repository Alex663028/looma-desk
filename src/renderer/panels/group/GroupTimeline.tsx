import React from 'react';
import type { Group, Identifier, Message } from '../../../contracts/domain.ts';
import { Badge, EmptyState } from '../../components/primitives.tsx';
import { Markdown } from '../../components/Markdown.tsx';
import { formatCost, formatTokens, formatRelativeTime } from '../../view-model/format.ts';
import { actionsFor, groupTurns, latestAgentMessageId, type ConfirmGate } from '../../view-model/message-actions.ts';
import { t } from '../../view-model/i18n.ts';

export interface GroupTimelineProps {
  group: Group;
  messages: Message[];
  filter: string;
  names: Record<Identifier, string>;
  now: number;
  busy: boolean;
  canRetry: boolean;
  retrying: boolean;
  budgetBlocked: boolean;
  copied: Identifier | null;
  confirmGate: ConfirmGate;
  live: { agentId: Identifier; text: string } | null;
  /** names of members mid-turn in this conversation */
  workingNames: string[];
  /** tool calls waiting for human approval right now */
  pendingApprovals: number;
  onSuggest: (text: string) => void;
  onCopy: (m: Message) => void;
  onQuote: (m: Message) => void;
  onRetry: (m: Message) => void;
  onStop: () => void;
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

export function GroupTimeline({
  group,
  messages,
  filter,
  names,
  now,
  busy,
  canRetry,
  retrying,
  budgetBlocked,
  copied,
  confirmGate,
  live,
  workingNames,
  pendingApprovals,
  onSuggest,
  onCopy,
  onQuote,
  onRetry,
  onStop,
}: GroupTimelineProps): React.ReactElement {
  const latestAgentId = latestAgentMessageId(messages);
  const turns = groupTurns(messages);
  const visible = filter.trim()
    ? messages.filter((m) => m.body.toLowerCase().includes(filter.trim().toLowerCase()))
    : messages;
  const visibleTurnStarts = new Set(turns.map((turn) => turn.start));
  // A map avoids a linear scan per message, which made rendering quadratic.
  const indexById = React.useMemo(() => {
    const map = new Map<Identifier, number>();
    messages.forEach((m, i) => map.set(m.id, i));
    return map;
  }, [messages]);
  const stopKey = `stop:${group.id}`;

  // Stick-to-bottom: follow streaming output only while the reader is already
  // near the bottom. Scrolling up to re-read must never be fought by the stream.
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const [atBottom, setAtBottom] = React.useState(true);
  const [unseen, setUnseen] = React.useState(false);
  const scroller = (): HTMLElement | null => {
    let el: HTMLElement | null = wrapRef.current;
    while (el) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) return el;
      el = el.parentElement;
    }
    return document.scrollingElement as HTMLElement | null;
  };
  const scrollToBottom = React.useCallback((smooth = true) => {
    const el = scroller();
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    setUnseen(false);
  }, []);
  React.useEffect(() => {
    const el = scroller();
    if (!el) return undefined;
    const onScroll = (): void => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
      setAtBottom(near);
      if (near) setUnseen(false);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [group.id]);
  const lastMessageId = messages[messages.length - 1]?.id;
  React.useEffect(() => { scrollToBottom(false); }, [group.id, scrollToBottom]);
  React.useEffect(() => {
    if (atBottom) scrollToBottom(false);
    else if (lastMessageId) setUnseen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastMessageId, live?.text]);

  return (
    <div className="timeline-wrap" ref={wrapRef}>
      {pendingApprovals > 0 && (
        <p className="hint hint--attention timeline__approval" role="status">
          {t('groups.approvalWaiting', { n: pendingApprovals })}
        </p>
      )}
      {visible.length === 0 ? (
        <>
          <EmptyState
            title={filter ? t('groups.noMatch') : t('groups.noMessages')}
            hint={filter ? t('groups.noMatchHint') : t('groups.noMessagesHint')}
          />
          {!filter && (
            <div className="suggest-row">
              {[t('groups.suggest1'), t('groups.suggest2'), t('groups.suggest3')].map((text) => (
                <button key={text} type="button" className="suggest-chip" onClick={() => onSuggest(text)}>
                  {text}
                </button>
              ))}
            </div>
          )}
        </>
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
              canRetry,
            });
            const prev = originalIndex > 0 ? messages[originalIndex - 1] : undefined;
            const sameAuthor = prev !== undefined
              && prev.author.kind === m.author.kind
              && (m.author.kind !== 'agent'
                || (prev.author.kind === 'agent' && prev.author.agentId === m.author.agentId))
              && m.kind === 'text' && prev.kind === 'text'
              && m.createdAt - prev.createdAt < 5 * 60 * 1000;
            const author = m.author.kind === 'human'
              ? t('groups.you')
              : m.author.kind === 'agent'
                ? names[m.author.agentId] ?? 'Agent'
                : t('groups.system');
            return (
              <li
                key={m.id}
                className={`msg msg--${m.author.kind} msg--${m.kind}${startsTurn ? ' msg--turn-start' : ''}${sameAuthor ? ' msg--continued' : ''}`}
              >
                <div className="msg__head">
                  {!sameAuthor && (
                    <span className={`msg__avatar msg__avatar--${m.author.kind}`} aria-hidden="true">
                      {author.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  {!sameAuthor && <span className="msg__author">{author}</span>}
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
                          if (a.action === 'copy') onCopy(m);
                          if (a.action === 'quote') onQuote(m);
                          if (a.action === 'retry') onRetry(m);
                          if (a.action === 'stop') onStop();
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
                    ? (m.body.length > 320 || m.body.split('\n').length > 8
                      ? (
                        <details className="msg__tool">
                          <summary>
                            {t('groups.toolExpand')} · {m.body.split('\n')[0]!.slice(0, 90)}
                          </summary>
                          <pre className="msg__toolpre">{m.body}</pre>
                        </details>
                      )
                      : <pre className="msg__toolpre">{m.body}</pre>)
                    : <Markdown source={m.body} />}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {busy && !live && workingNames.length > 0 && (
        <div className="msg msg--agent msg--live typing" aria-live="polite">
          <span className="msg__avatar msg__avatar--agent" aria-hidden="true">
            {workingNames[0]!.slice(0, 1).toUpperCase()}
          </span>
          <span>{t('groups.typing', { names: workingNames.join(', ') })}</span>
          <span className="typing__dots" aria-hidden="true"><i /><i /><i /></span>
        </div>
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
      {!atBottom && (
        <button type="button" className="back-to-bottom" onClick={() => scrollToBottom()}>
          {unseen ? t('groups.newMessages') : t('groups.backToBottom')} ↓
        </button>
      )}
    </div>
  );
}
