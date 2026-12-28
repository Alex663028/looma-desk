import React from 'react';
import type { Agent, Identifier, McpProbeResult, McpServerView, McpToolInfo, ToolCallAuditRecord, ToolSet } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, Toolbar } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';
import { agentHasServerGrant, withServerGrant } from '../view-model/mcp-access.ts';
import { NodeWizard } from './NodeWizard.tsx';

export interface McpCallOutcome {
  serverId: Identifier;
  tool: string;
  text: string;
  isError: boolean;
}

/** Host (and port) of an endpoint URL for display; the full URL stays in the title. */
function hostOf(url: string | null): string {
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function parseArgs(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to the caller's message
  }
  return null;
}

export function McpPanel({
  servers,
  agents,
  audit,
  busy,
  error,
  tools,
  callResult,
  onInstall,
  onSetEnabled,
  onSetSandbox,
  onRemove,
  onLoadTools,
  onProbe,
  onCall,
  onSetAgentTools,
}: {
  servers: McpServerView[];
  agents: Agent[];
  audit: ToolCallAuditRecord[];
  busy: boolean;
  error: string | null;
  tools: Record<Identifier, McpToolInfo[]>;
  callResult: McpCallOutcome | null;
  onInstall: (document: string) => Promise<boolean>;
  onSetEnabled: (serverId: Identifier, enabled: boolean) => void;
  onSetSandbox: (serverId: Identifier, sandboxed: boolean) => void;
  onRemove: (serverId: Identifier) => void;
  onLoadTools: (serverId: Identifier) => Promise<boolean>;
  onProbe: (document: string) => Promise<McpProbeResult>;
  onCall: (serverId: Identifier, tool: string, args: Record<string, unknown>) => void;
  onSetAgentTools: (agentId: Identifier, tools: ToolSet) => void;
}): React.ReactElement {
  const [transport, setTransport] = React.useState<'stdio' | 'http'>('stdio');
  const [document, setDocument] = React.useState('');
  const [httpId, setHttpId] = React.useState('');
  const [httpName, setHttpName] = React.useState('');
  const [httpUrl, setHttpUrl] = React.useState('');
  const [httpHeaders, setHttpHeaders] = React.useState('');
  const [httpTrusted, setHttpTrusted] = React.useState('');
  const [installError, setInstallError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [callServerId, setCallServerId] = React.useState('');
  const [callTool, setCallTool] = React.useState('');
  const [callArgs, setCallArgs] = React.useState('{}');
  const [callError, setCallError] = React.useState<string | null>(null);
  const [calling, setCalling] = React.useState(false);
  // Last manual reachability check per http server; no polling, the person
  // refreshes. Cached tools also count as online (they were just listed).
  const [reachability, setReachability] = React.useState<Record<Identifier, boolean>>({});

  const enabled = servers.filter((s) => s.enabled);

  // Keep the call target valid as servers are added, disabled or removed.
  React.useEffect(() => {
    if (enabled.some((s) => s.serverId === callServerId)) return;
    setCallServerId(enabled[0]?.serverId ?? '');
  }, [servers, callServerId]);

  React.useEffect(() => {
    setCallTool('');
    setCallArgs('{}');
    setCallError(null);
  }, [callServerId]);

  const serverTools = callServerId ? tools[callServerId] : undefined;
  React.useEffect(() => {
    if (!serverTools) return;
    if (serverTools.length === 0) setCallTool('');
    else if (!serverTools.some((tool) => tool.name === callTool)) setCallTool(serverTools[0]!.name);
  }, [serverTools, callServerId, callTool]);

  async function submitInstall(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (submitting) return;
    let value = document.trim();
    if (transport === 'http') {
      const headers = parseArgs(httpHeaders);
      if (headers === null || Object.values(headers).some((v) => typeof v !== 'string')) {
        setInstallError(t('mcp.httpHeadersInvalid'));
        return;
      }
      const trustedReadOnlyTools = httpTrusted.split(',').map((name) => name.trim()).filter(Boolean);
      value = JSON.stringify({
        id: httpId.trim(),
        ...(httpName.trim() ? { name: httpName.trim() } : {}),
        transport: 'http',
        url: httpUrl.trim(),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(trustedReadOnlyTools.length > 0 ? { trustedReadOnlyTools } : {}),
      });
    }
    if (!value) return;
    setInstallError(null);
    setSubmitting(true);
    try {
      const ok = await onInstall(value);
      if (ok) {
        setDocument('');
        setHttpId('');
        setHttpName('');
        setHttpUrl('');
        setHttpHeaders('');
        setHttpTrusted('');
      }
    } finally {
      setSubmitting(false);
    }
  }

  const installReady = transport === 'http'
    ? httpId.trim().length > 0 && httpUrl.trim().length > 0
    : document.trim().length > 0;

  function submitCall(e: React.FormEvent): void {
    e.preventDefault();
    const tool = callTool.trim();
    if (!callServerId || !tool || calling) return;
    const args = parseArgs(callArgs);
    if (args === null) {
      setCallError(t('mcp.argsInvalid'));
      return;
    }
    setCallError(null);
    setCalling(true);
    // The store owns the call result; clear the local busy flag once the host answers.
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      setCalling(false);
    };
    void Promise.resolve(onCall(callServerId, tool, args)).finally(done);
  }

  return (
    <div className="panel">
      {error && <ErrorBanner message={error} />}
      <NodeWizard busy={busy} onInstall={onInstall} onProbe={onProbe} />
      <Card title={t('mcp.title')} meta={<span>{t('mcp.count', { n: servers.length })}</span>}>
        <p className="hint">{t('mcp.hint')}</p>
        <form onSubmit={(e) => { void submitInstall(e); }} className="form">
          <Field label={t('mcp.transport')}>
            <select
              className="input"
              value={transport}
              onChange={(e) => setTransport(e.target.value === 'http' ? 'http' : 'stdio')}
            >
              <option value="stdio">{t('mcp.transport.stdio')}</option>
              <option value="http">{t('mcp.transport.http')}</option>
            </select>
          </Field>
          {transport === 'stdio' ? (
            <Field label={t('mcp.document')} hint={t('mcp.documentHint')}>
              <textarea
                className="input input--area input--code"
                value={document}
                onChange={(e) => setDocument(e.target.value)}
                placeholder={t('mcp.documentPlaceholder')}
                rows={6}
                spellCheck={false}
              />
            </Field>
          ) : (
            <>
              <Field label={t('mcp.httpId')} hint={t('mcp.httpIdHint')}>
                <input className="input mono" value={httpId} onChange={(e) => setHttpId(e.target.value)} spellCheck={false} />
              </Field>
              <Field label={t('mcp.httpName')}>
                <input className="input" value={httpName} onChange={(e) => setHttpName(e.target.value)} />
              </Field>
              <Field label={t('mcp.httpUrl')} hint={t('mcp.httpUrlHint')}>
                <input
                  className="input mono"
                  value={httpUrl}
                  onChange={(e) => setHttpUrl(e.target.value)}
                  placeholder="http://192.168.1.10:8765/mcp"
                  spellCheck={false}
                />
              </Field>
              <Field label={t('mcp.httpHeaders')} hint={t('mcp.httpHeadersHint')}>
                <textarea
                  className="input input--area input--code"
                  value={httpHeaders}
                  onChange={(e) => setHttpHeaders(e.target.value)}
                  placeholder='{"Authorization":"Bearer …"}'
                  rows={2}
                  spellCheck={false}
                />
              </Field>
              <Field label={t('mcp.trustedReadOnly')} hint={t('mcp.trustedReadOnlyHint')}>
                <input
                  className="input mono"
                  value={httpTrusted}
                  onChange={(e) => setHttpTrusted(e.target.value)}
                  placeholder="get_post, run_status"
                  spellCheck={false}
                />
              </Field>
            </>
          )}
          {installError && <p className="hint hint--danger" role="alert">{installError}</p>}
          <Toolbar>
            <Button
              variant="primary"
              type="submit"
              disabled={busy || submitting || !installReady}
            >
              {busy || submitting ? t('mcp.installing') : t('mcp.install')}
            </Button>
          </Toolbar>
        </form>
      </Card>

      <Card title={t('mcp.servers')}>
        {servers.length === 0 ? (
          <EmptyState title={t('mcp.empty.title')} hint={t('mcp.empty.hint')} />
        ) : (
          <ul className="rows">
            {servers.map((server) => {
              const envKeys = server.envKeys;
              const cached = tools[server.serverId];
              return (
                <React.Fragment key={server.serverId}>
                  <li className="row">
                    <div className="row__main">
                      <span className="row__name">{server.name}</span>
                      <span
                        className="row__sub mono"
                        title={server.transport === 'http'
                          ? (server.url ?? '')
                          : `${server.command} ${server.args.join(' ')}`.trim()}
                      >
                        {server.serverId} · {t(`mcp.transport.${server.transport}`)}
                        {' · '}
                        {server.transport === 'http' ? hostOf(server.url) : server.command}
                      </span>
                      <span className="row__meta">
                        {t('mcp.timeout', { n: server.timeoutMs })}
                        {envKeys.length > 0 ? ` · ${t('mcp.envCount', { n: envKeys.length })}` : ''}
                        {server.headerKeys.length > 0 ? ` · ${t('mcp.headerCount', { n: server.headerKeys.length })}` : ''}
                        {(server.trustedReadOnlyTools?.length ?? 0) > 0
                          ? ` · ${t('mcp.trustedCount', { n: server.trustedReadOnlyTools.length })}`
                          : ''}
                        {server.commandSha256 ? ` · sha256:${server.commandSha256.slice(0, 12)}…` : ''}
                      </span>
                      {server.transport === 'http' ? (
                        <span className="row__meta">{t('mcp.sandboxHttp')}</span>
                      ) : (
                        <label className="row__meta" title={t('mcp.sandboxHint')}>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={server.sandboxed}
                            onChange={(e) => onSetSandbox(server.serverId, e.target.checked)}
                          />
                          {' '}
                          {t('mcp.sandbox')}
                        </label>
                      )}
                    </div>
                    <div className="row__side">
                      <Badge tone={server.enabled ? 'active' : 'attention'}>
                        {server.enabled ? t('mcp.enabled') : t('mcp.disabled')}
                      </Badge>
                      {server.transport === 'http' && (() => {
                        const known = reachability[server.serverId];
                        const online = known ?? (cached !== undefined ? true : undefined);
                        return (
                          <Badge tone={online === undefined ? 'attention' : online ? 'active' : 'danger'}>
                            {online === undefined
                              ? t('mcp.node.unknown')
                              : online ? t('mcp.node.online') : t('mcp.node.offline')}
                          </Badge>
                        );
                      })()}
                      <Button
                        variant="ghost"
                        disabled={busy || !server.enabled}
                        onClick={() => {
                          void onLoadTools(server.serverId).then((ok) => {
                            if (server.transport === 'http') {
                              setReachability((prev) => ({ ...prev, [server.serverId]: ok }));
                            }
                          });
                        }}
                      >
                        {server.transport === 'http' ? t('mcp.node.refresh') : t('mcp.tools')}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => onSetEnabled(server.serverId, !server.enabled)}
                      >
                        {server.enabled ? t('mcp.disable') : t('mcp.enable')}
                      </Button>
                      <Button
                        variant="danger"
                        disabled={busy}
                        onClick={() => onRemove(server.serverId)}
                      >
                        {t('mcp.remove')}
                      </Button>
                    </div>
                  </li>
                  {cached && (
                    <li className="row row--peek">
                      {cached.length === 0 ? (
                        <p className="hint">{t('mcp.toolsEmpty')}</p>
                      ) : (
                        <ul className="rows">
                          {cached.map((tool) => (
                            <li className="row" key={tool.name}>
                              <div className="row__main">
                                <span className="row__name mono">{tool.name}</span>
                                <span className="row__sub">{tool.description}</span>
                                {tool.inputSchema && (
                                  <span className="row__meta mono">{JSON.stringify(tool.inputSchema)}</span>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  )}
                  <li className="row row--peek">
                    <div className="row__main">
                      <span className="row__name">{t('mcp.agentAccess')}</span>
                      <span className="row__sub">{t('mcp.agentAccessHint')}</span>
                      {agents.length === 0 ? (
                        <span className="row__meta">{t('mcp.noAgents')}</span>
                      ) : (
                        agents.map((agent) => (
                          <label key={agent.id} className="row__meta">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={agentHasServerGrant(agent, server.serverId)}
                              onChange={(e) => onSetAgentTools(
                                agent.id,
                                withServerGrant(agent, server.serverId, e.target.checked),
                              )}
                            />
                            {' '}
                            {agent.displayName}
                          </label>
                        ))
                      )}
                    </div>
                  </li>
                </React.Fragment>
              );
            })}
          </ul>
        )}
      </Card>

      <Card title={t('mcp.call')}>
        {enabled.length === 0 ? (
          <p className="hint">{t('mcp.noEnabled')}</p>
        ) : (
          <form onSubmit={submitCall} className="form">
            <Field label={t('mcp.callServer')}>
              <select
                className="input"
                value={callServerId}
                onChange={(e) => setCallServerId(e.target.value)}
              >
                {enabled.map((s) => (
                  <option key={s.serverId} value={s.serverId}>{s.name}</option>
                ))}
              </select>
            </Field>
            <Field label={t('mcp.callTool')} hint={t('mcp.callToolHint')}>
              {serverTools && serverTools.length > 0 ? (
                <select
                  className="input"
                  value={callTool}
                  onChange={(e) => setCallTool(e.target.value)}
                >
                  {serverTools.map((tool) => (
                    <option key={tool.name} value={tool.name}>{tool.name}</option>
                  ))}
                </select>
              ) : (
                <input
                  className="input mono"
                  value={callTool}
                  onChange={(e) => setCallTool(e.target.value)}
                  placeholder={t('mcp.callToolPlaceholder')}
                />
              )}
            </Field>
            <Field label={t('mcp.callArgs')} hint={t('mcp.callArgsHint')}>
              <textarea
                className="input input--area input--code"
                value={callArgs}
                onChange={(e) => setCallArgs(e.target.value)}
                rows={3}
                spellCheck={false}
              />
            </Field>
            {callError && <p className="hint hint--danger" role="alert">{callError}</p>}
            <Toolbar>
              <Button
                variant="primary"
                type="submit"
                disabled={busy || calling || !callServerId || callTool.trim().length === 0}
              >
                {busy || calling ? t('mcp.calling') : t('mcp.callRun')}
              </Button>
            </Toolbar>
          </form>
        )}
        {callResult && (
          <>
            <div className={`banner ${callResult.isError ? 'banner--danger' : 'banner--info'}`} role="status">
              <span>
                {callResult.isError ? t('mcp.callError') : t('mcp.callOk')}
                {' · '}
                <span className="mono">{callResult.tool}</span>
              </span>
            </div>
            <pre className="msg__toolpre">{callResult.text}</pre>
          </>
        )}
      </Card>

      <Card title={t('mcp.audit')}>
        <p className="hint">{t('mcp.auditHint')}</p>
        {audit.length === 0 ? (
          <EmptyState title={t('mcp.auditEmpty')} hint="" />
        ) : (
          <ul className="rows">
            {audit.slice(0, 20).map((row) => (
              <li className="row" key={row.id}>
                <div className="row__main">
                  <span className="row__name mono">{row.serverId}/{row.tool}</span>
                  <span className="row__meta">
                    {new Date(row.at).toLocaleString()}
                    {' · '}
                    {row.actor === 'local'
                      ? t('mcp.auditLocal')
                      : agents.find((a) => a.id === row.actor)?.displayName ?? row.actor}
                    {' · '}
                    {row.durationMs} ms
                  </span>
                </div>
                <div className="row__side">
                  <Badge tone={row.outcome === 'ok' ? 'active' : 'attention'}>
                    {t(`mcp.auditOutcome.${row.outcome}`)}
                  </Badge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
