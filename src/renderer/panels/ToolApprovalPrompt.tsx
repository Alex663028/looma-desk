// The destructive-tool approval prompt.
//
// A model asked to run a tool that can destroy, and the call is waiting on the
// person. The prompt names the agent, the server and tool, and shows the exact
// arguments, because approving blind is not approving. Deny is the safe
// default visually and by timeout: no answer refuses the call.
//
// A truncated preview cannot be approved until the full arguments are
// expanded (arguments past the display cap can only be denied), builtin
// shell/file writes never offer session approval, and every queued request
// shows its own countdown so none expires silently behind the first.
import React, { useEffect, useState } from 'react';
import type { Agent, ToolApprovalView } from '../../contracts/domain.ts';
import { Button } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';

function secondsLeft(expiresAt: number, nowMs: number): number {
  return Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
}

export function ToolApprovalPrompt({
  approvals,
  agents,
  onDecide,
}: {
  approvals: ToolApprovalView[];
  agents: Agent[];
  onDecide: (id: string, decision: 'once' | 'session' | 'deny') => void;
}): React.ReactElement | null {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  useEffect(() => {
    if (approvals.length === 0) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [approvals.length]);
  const current = approvals[0];
  if (!current) return null;
  const agentName = agents.find((a) => a.id === current.agentId)?.displayName ?? current.agentId;
  const expanded = expandedId === current.id;
  const unreviewable = current.argsTruncated && current.argsFull === undefined;
  const approveBlocked = unreviewable || (current.argsTruncated && !expanded);
  return (
    <div className="banner banner--danger" role="alertdialog" aria-label={t('mcp.approvalTitle')}>
      <span>
        <strong>{t('mcp.approvalTitle')}</strong>
        {' · '}
        {t('mcp.approvalBody', { agent: agentName, tool: `${current.serverId}/${current.tool}` })}
        {approvals.length > 1 ? ` · ${t('mcp.approvalMore', { n: approvals.length - 1 })}` : ''}
        {' · '}
        <span aria-live="polite">
          {t('mcp.approvalExpiresIn', { n: secondsLeft(current.expiresAt, nowMs) })}
        </span>
      </span>
      <pre className="msg__toolpre">{expanded && current.argsFull ? current.argsFull : current.argsPreview}</pre>
      {current.argsTruncated ? <span>{t('mcp.approvalTruncated')}</span> : null}
      {unreviewable ? <span>{t('mcp.approvalTooLong')}</span> : null}
      {approvals.length > 1 ? (
        <span>
          {approvals.slice(1).map((a) => (
            <span key={a.id}>
              {`${a.serverId}/${a.tool} · ${t('mcp.approvalExpiresIn', { n: secondsLeft(a.expiresAt, nowMs) })}`}
              {' '}
            </span>
          ))}
        </span>
      ) : null}
      <span>
        <Button variant="danger" onClick={() => onDecide(current.id, 'deny')}>
          {t('mcp.approvalDeny')}
        </Button>
        {' '}
        {current.argsTruncated && current.argsFull !== undefined ? (
          <>
            <Button variant="ghost" onClick={() => setExpandedId(expanded ? null : current.id)}>
              {expanded ? t('mcp.approvalCollapse') : t('mcp.approvalExpand')}
            </Button>
            {' '}
          </>
        ) : null}
        <Button variant="ghost" disabled={approveBlocked} onClick={() => onDecide(current.id, 'once')}>
          {t('mcp.approvalOnce')}
        </Button>
        {current.sessionAllowed ? (
          <>
            {' '}
            <Button variant="ghost" onClick={() => onDecide(current.id, 'session')}>
              {t('mcp.approvalSession')}
            </Button>
          </>
        ) : null}
      </span>
    </div>
  );
}
