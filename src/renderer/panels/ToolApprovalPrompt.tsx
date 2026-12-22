// The destructive-tool approval prompt.
//
// A model asked to run a tool that can destroy, and the call is waiting on the
// person. The prompt names the agent, the server and tool, and shows the exact
// arguments, because approving blind is not approving. Deny is the safe
// default visually and by timeout: no answer refuses the call.
import React from 'react';
import type { Agent, ToolApprovalView } from '../../contracts/domain.ts';
import { Button } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';

export function ToolApprovalPrompt({
  approvals,
  agents,
  onDecide,
}: {
  approvals: ToolApprovalView[];
  agents: Agent[];
  onDecide: (id: string, decision: 'once' | 'session' | 'deny') => void;
}): React.ReactElement | null {
  const current = approvals[0];
  if (!current) return null;
  const agentName = agents.find((a) => a.id === current.agentId)?.displayName ?? current.agentId;
  return (
    <div className="banner banner--danger" role="alertdialog" aria-label={t('mcp.approvalTitle')}>
      <span>
        <strong>{t('mcp.approvalTitle')}</strong>
        {' · '}
        {t('mcp.approvalBody', { agent: agentName, tool: `${current.serverId}/${current.tool}` })}
        {approvals.length > 1 ? ` · ${t('mcp.approvalMore', { n: approvals.length - 1 })}` : ''}
      </span>
      <pre className="msg__toolpre">{current.argsPreview}</pre>
      {current.argsTruncated ? <span>{t('mcp.approvalTruncated')}</span> : null}
      <span>
        <Button variant="danger" onClick={() => onDecide(current.id, 'deny')}>
          {t('mcp.approvalDeny')}
        </Button>
        {' '}
        <Button variant="ghost" onClick={() => onDecide(current.id, 'once')}>
          {t('mcp.approvalOnce')}
        </Button>
        {' '}
        <Button variant="ghost" onClick={() => onDecide(current.id, 'session')}>
          {t('mcp.approvalSession')}
        </Button>
      </span>
    </div>
  );
}
