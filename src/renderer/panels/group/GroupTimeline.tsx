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

  return (
    <>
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
              canRetry,
            });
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
  );
}
