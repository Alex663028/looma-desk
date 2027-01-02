// The destructive-tool approval prompt.
//
// A model asked to run a tool that can destroy, and the call is waiting on the
// person. Every queued request is its own card — name, risk flags, exact
// arguments, countdown, and its own deny/approve buttons — because a queue
// where only the head can be decided hides the dangerous one behind it and
// manufactures approval fatigue. Deny is the safe default visually and by
// timeout: no answer refuses the call. "Deny all" clears a flood in one press.
//
// A truncated preview cannot be approved until the full arguments are
// expanded (arguments past the display cap can only be denied), builtin
// shell/file writes never offer session approval, and session approval now
// covers only the exact arguments shown, a bounded number of times.
// openWorld calls (shell_exec above all) say so in plain language: approving
// one is approving full user privileges, not a workspace-confined action.
import React, { useEffect, useState } from 'react';
import type { Agent, ToolApprovalView } from '../../contracts/domain.ts';
import { Button } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';

function secondsLeft(expiresAt: number, nowMs: number): number {
  return Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
}

function ApprovalCard({
  approval,
  agentName,
  nowMs,
  expanded,
  onToggleExpand,
  onDecide,
}: {
  approval: ToolApprovalView;
  agentName: string;
  nowMs: number;
  expanded: boolean;
  onToggleExpand: () => void;
  onDecide: (id: string, decision: 'once' | 'session' | 'deny') => void;
}): React.ReactElement {
  const unreviewable = approval.argsTruncated && approval.argsFull === undefined;
  const approveBlocked = unreviewable || (approval.argsTruncated && !expanded);
  return (
    <div>
      <span>
        {t('mcp.approvalBody', { agent: agentName, tool: `${approval.serverId}/${approval.tool}` })}
        {' · '}
        <span aria-live="polite">
          {t('mcp.approvalExpiresIn', { n: secondsLeft(approval.expiresAt, nowMs) })}
        </span>
      </span>
      {approval.destructive ? <span>{` · ${t('mcp.approvalDestructive')}`}</span> : null}
      {approval.openWorld ? (
        <span>
          <br />
          <strong>{t('mcp.approvalOpenWorld')}</strong>
        </span>
      ) : null}
      <pre className="msg__toolpre">{expanded && approval.argsFull ? approval.argsFull : approval.argsPreview}</pre>
      {approval.argsTruncated ? <span>{t('mcp.approvalTruncated')}</span> : null}
      {unreviewable ? <span>{t('mcp.approvalTooLong')}</span> : null}
      <span>
        <Button variant="danger" onClick={() => onDecide(approval.id, 'deny')}>
          {t('mcp.approvalDeny')}
        </Button>
        {' '}
        {approval.argsTruncated && approval.argsFull !== undefined ? (
          <>
            <Button variant="ghost" onClick={onToggleExpand}>
              {expanded ? t('mcp.approvalCollapse') : t('mcp.approvalExpand')}
            </Button>
            {' '}
          </>
        ) : null}
        <Button variant="ghost" disabled={approveBlocked} onClick={() => onDecide(approval.id, 'once')}>
          {t('mcp.approvalOnce')}
        </Button>
        {approval.sessionAllowed ? (
          <>
            {' '}
            <Button variant="ghost" disabled={approveBlocked} onClick={() => onDecide(approval.id, 'session')}>
              {t('mcp.approvalSession')}
            </Button>
          </>
        ) : null}
      </span>
    </div>
  );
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
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (approvals.length === 0) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [approvals.length]);
  if (approvals.length === 0) return null;
  const toggle = (id: string): void => setExpandedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <div className="banner banner--danger" role="alertdialog" aria-label={t('mcp.approvalTitle')}>
      <span>
        <strong>{t('mcp.approvalTitle')}</strong>
        {approvals.length > 1 ? ` · ${t('mcp.approvalMore', { n: approvals.length - 1 })}` : ''}
        {approvals.length > 1 ? (
          <>
            {' '}
            <Button variant="danger" onClick={() => approvals.forEach((a) => onDecide(a.id, 'deny'))}>
              {t('mcp.approvalDenyAll')}
            </Button>
          </>
        ) : null}
      </span>
      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          agentName={agents.find((a) => a.id === approval.agentId)?.displayName ?? approval.agentId}
          nowMs={nowMs}
          expanded={expandedIds.has(approval.id)}
          onToggleExpand={() => toggle(approval.id)}
          onDecide={onDecide}
        />
      ))}
    </div>
  );
}
