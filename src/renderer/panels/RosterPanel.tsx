import React from 'react';
import type { Agent, AgentWorktree, Identifier, PluginBinding, PluginRecord } from '../../contracts/domain.ts';
import type { WorktreePeek } from '../state/app-store.ts';
import { filterActiveAgents } from '../state/selectors.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, Toolbar } from '../components/primitives.tsx';
import { formatAgentState, toneForAgentState, formatRelativeTime } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

export function RosterPanel({
  agents,
  now,
  busy,
  activeAgentIds,
  worktrees,
  worktreeBusy,
  worktreeError,
  changes,
  plugins,
  pluginBindings,
  pluginBusy,
  pluginError,
  onInstallPlugin,
  onSetPluginEnabled,
  onRemovePlugin,
  onBindPlugin,
  onCreate,
  onCreateWorktree,
  onRemoveWorktree,
}: {
  agents: Agent[];
  now: number;
  busy: boolean;
  /** agents mid-way through an adapter call, from the host's live view */
  activeAgentIds: Identifier[];
  /** per-agent git worktrees, as the host persisted them */
  worktrees: AgentWorktree[];
  worktreeBusy: boolean;
  worktreeError: string | null;
  /** read-only inspection of one worktree, plus the calls that drive it */
  changes: {
    peek: WorktreePeek | null;
    busy: boolean;
    error: string | null;
    onOpen: (worktreeId: Identifier) => void;
    onOpenFile: (worktreeId: Identifier, file: string, staged: boolean) => void;
    onClose: () => void;
  };
  /** installed adapter plugins and the agents they answer for */
  plugins: PluginRecord[];
  pluginBindings: PluginBinding[];
  pluginBusy: boolean;
  pluginError: string | null;
  onInstallPlugin: (document: string) => void;
  onSetPluginEnabled: (pluginId: Identifier, enabled: boolean) => void;
  onRemovePlugin: (pluginId: Identifier) => void;
  onBindPlugin: (agentId: Identifier, pluginId: Identifier | null) => void;
  onCreate: (displayName: string, persona: string) => void;
  onCreateWorktree: (agentId: Identifier, repoPath: string) => void;
  onRemoveWorktree: (worktreeId: Identifier) => void;
}): React.ReactElement {
  const [name, setName] = React.useState('');
  const [persona, setPersona] = React.useState('');
  const [worktreeAgent, setWorktreeAgent] = React.useState('');
  const [repoPath, setRepoPath] = React.useState('');
  const [manifest, setManifest] = React.useState('');
  const active = filterActiveAgents(agents);

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    onCreate(name.trim(), persona.trim());
    setName('');
    setPersona('');
  }

  function submitWorktree(e: React.FormEvent): void {
    e.preventDefault();
    if (!worktreeAgent || !repoPath.trim()) return;
    onCreateWorktree(worktreeAgent, repoPath.trim());
    setRepoPath('');
  }

  function agentName(id: Identifier): string {
    return agents.find((a) => a.id === id)?.displayName ?? id;
  }

  function boundPlugin(agentId: Identifier): Identifier | null {
    return pluginBindings.find((b) => b.agentId === agentId)?.pluginId ?? null;
  }

  /**
   * The routes this agent may be sent to.
   *
   * The plugin it is already bound to is always listed, even when it is disabled: a
   * select whose value is missing from its options renders blank, and the person would
   * read "no route" where the host still holds one.
   */
  function routeOptions(agentId: Identifier): PluginRecord[] {
    const bound = boundPlugin(agentId);
    return plugins.filter((p) => p.enabled || p.pluginId === bound);
  }

  function submitPlugin(e: React.FormEvent): void {
    e.preventDefault();
    if (!manifest.trim()) return;
    onInstallPlugin(manifest);
    setManifest('');
  }

  return (
    <div className="panel">
      <Card title={t('agents.title')} meta={<span>{t('agents.activeCount', { n: active.length })}</span>}>
        {active.length === 0 ? (
          <EmptyState title={t('agents.empty.title')} hint={t('agents.empty.hint')} />
        ) : (
          <ul className="rows">
            {active.map((a) => (
              <li className="row" key={a.id}>
                <div className="row__main">
                  <span className="row__name">{a.displayName}</span>
                  <span className="row__sub">{a.persona || t('agents.noPersona')}</span>
                </div>
                <div className="row__side">
                  {/* Which adapter answers for this agent. Empty means the agent keeps
                      its model binding (or the offline stand-in), so this select never
                      has to invent a "default plugin". */}
                  <select
                    className="input input--compact"
                    aria-label={t('agents.route')}
                    value={boundPlugin(a.id) ?? ''}
                    disabled={pluginBusy || plugins.length === 0}
                    onChange={(e) => onBindPlugin(a.id, e.target.value || null)}
                  >
                    <option value="">{t('agents.routeDefault')}</option>
                    {routeOptions(a.id).map((p) => (
                      <option key={p.pluginId} value={p.pluginId}>
                        {p.enabled ? p.name : `${p.name} (${t('plugins.disabled')})`}
                      </option>
                    ))}
                  </select>
                  {/* Two badges on purpose: "working" is live work, not a
                      configured state, and hiding the configured state would
                      make a paused agent look like it had just been resumed. */}
                  {activeAgentIds.includes(a.id) && <Badge tone="active">{t('agents.working')}</Badge>}
                  <Badge tone={toneForAgentState(a.state)}>{formatAgentState(a.state)}</Badge>
                  <span className="row__meta">{formatRelativeTime(a.updatedAt, now)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={t('agents.add.title')}>
        <form onSubmit={submit} className="form">
          <Field label={t('agents.name')}>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('agents.namePlaceholder')}
              required
            />
          </Field>
          <Field label={t('agents.persona')} hint={t('agents.personaHint')}>
            <textarea
              className="input input--area"
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              placeholder={t('agents.personaPlaceholder')}
              rows={3}
            />
          </Field>
          <Toolbar>
            <Button variant="primary" type="submit" disabled={busy || name.trim().length === 0}>
              {busy ? t('common.creating') : t('agents.create')}
            </Button>
          </Toolbar>
        </form>
      </Card>

      <Card
        title={t('worktrees.title')}
        meta={<span>{t('worktrees.count', { n: worktrees.length })}</span>}
      >
        <form onSubmit={submitWorktree} className="form">
          <Field label={t('worktrees.agent')}>
            <select
              className="input"
              value={worktreeAgent}
              onChange={(e) => setWorktreeAgent(e.target.value)}
              required
            >
              <option value="">{t('worktrees.pickAgent')}</option>
              {active.map((a) => (
                <option key={a.id} value={a.id}>{a.displayName}</option>
              ))}
            </select>
          </Field>
          <Field label={t('worktrees.repo')} hint={t('worktrees.repoHint')}>
            <input
              className="input"
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="C:\\path\\to\\repo"
              required
            />
          </Field>
          <Toolbar>
            <Button
              variant="primary"
              type="submit"
              disabled={worktreeBusy || !worktreeAgent || repoPath.trim().length === 0}
            >
              {worktreeBusy ? t('worktrees.creating') : t('worktrees.create')}
            </Button>
          </Toolbar>
        </form>
        {worktreeError && <ErrorBanner message={worktreeError} />}
        {worktrees.length === 0 ? (
          <EmptyState title={t('worktrees.empty.title')} hint={t('worktrees.empty.hint')} />
        ) : (
          <ul className="rows">
            {worktrees.map((w) => (
              <React.Fragment key={w.id}>
                <li className="row">
                  <div className="row__main">
                    <span className="row__name">{agentName(w.agentId)}</span>
                    <span className="row__sub" title={w.path}>{w.path}</span>
                  </div>
                  <div className="row__side">
                    <span className="row__meta">{t('worktrees.base')}: {w.baseRef}</span>
                    <Button
                      variant="ghost"
                      onClick={() => changes.onOpen(w.id)}
                      disabled={changes.busy}
                      title={t('worktrees.inspectHint')}
                    >
                      {t('worktrees.inspect')}
                    </Button>
                    <Button
                      variant="danger"
                      onClick={() => onRemoveWorktree(w.id)}
                      disabled={worktreeBusy}
                    >
                      {t('worktrees.remove')}
                    </Button>
                  </div>
                </li>
                {changes.peek?.worktreeId === w.id && (
                  <li className="row row--peek">
                    <WorktreeChanges
                      peek={changes.peek}
                      busy={changes.busy}
                      error={changes.error}
                      onOpenFile={(file, staged) => changes.onOpenFile(w.id, file, staged)}
                      onClose={changes.onClose}
                    />
                  </li>
                )}
              </React.Fragment>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title={t('plugins.title')}
        meta={<span>{t('plugins.count', { n: plugins.length })}</span>}
      >
        <p className="hint">{t('plugins.hint')}</p>
        <form onSubmit={submitPlugin} className="form">
          <Field label={t('plugins.document')} hint={t('plugins.documentHint')}>
            <textarea
              className="input input--area input--code"
              value={manifest}
              onChange={(e) => setManifest(e.target.value)}
              placeholder={t('plugins.documentPlaceholder')}
              rows={5}
              spellCheck={false}
            />
          </Field>
          <Toolbar>
            <Button
              variant="primary"
              type="submit"
              disabled={pluginBusy || manifest.trim().length === 0}
            >
              {pluginBusy ? t('plugins.installing') : t('plugins.install')}
            </Button>
          </Toolbar>
        </form>
        {pluginError && <ErrorBanner message={pluginError} />}
        {plugins.length === 0 ? (
          <EmptyState title={t('plugins.empty.title')} hint={t('plugins.empty.hint')} />
        ) : (
          <ul className="rows">
            {plugins.map((p) => (
              <li className="row" key={p.pluginId}>
                <div className="row__main">
                  <span className="row__name">{p.name}</span>
                  {/* The executable is part of what the person trusted when they
                      installed it, so it stays visible instead of living in settings. */}
                  <span className="row__sub mono" title={`${p.command} ${p.args.join(' ')}`.trim()}>
                    {p.pluginId} · v{p.version} · {p.command}
                  </span>
                </div>
                <div className="row__side">
                  <Badge tone={p.enabled ? 'active' : 'attention'}>
                    {p.enabled ? t('plugins.enabled') : t('plugins.disabled')}
                  </Badge>
                  <span className="row__meta">{t('plugins.timeout', { n: p.timeoutMs })}</span>
                  <Button
                    variant="ghost"
                    disabled={pluginBusy}
                    onClick={() => onSetPluginEnabled(p.pluginId, !p.enabled)}
                  >
                    {p.enabled ? t('plugins.disable') : t('plugins.enable')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={pluginBusy}
                    title={t('plugins.removeHint')}
                    onClick={() => onRemovePlugin(p.pluginId)}
                  >
                    {t('plugins.remove')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

/**
 * What an agent actually changed.
 *
 * A worktree that cannot be inspected is a black box, and a black box is what makes
 * an isolation primitive feel like a place work disappears into. The list is read from
 * the host on demand and shows both halves of a change separately, because a patch
 * that is staged and a patch that is not are different answers to "what will be
 * committed".
 */
function WorktreeChanges({
  peek,
  busy,
  error,
  onOpenFile,
  onClose,
}: {
  peek: WorktreePeek;
  busy: boolean;
  error: string | null;
  onOpenFile: (file: string, staged: boolean) => void;
  onClose: () => void;
}): React.ReactElement {
  const { status, selected, diff } = peek;
  return (
    <div className="peek">
      <div className="peek__head">
        <span className="row__meta">{t('worktrees.head')}: {status.head ?? t('common.none')}</span>
        <span className="row__meta">{t('worktrees.files', { n: status.files.length })}</span>
        <Button variant="ghost" onClick={onClose}>{t('common.close')}</Button>
      </div>
      {error && <ErrorBanner message={error} />}
      {status.clean ? (
        <EmptyState title={t('worktrees.clean.title')} hint={t('worktrees.clean.hint')} />
      ) : (
        <ul className="rows">
          {status.files.map((file) => (
            <li className="row" key={file.path}>
              <div className="row__main">
                <span className="row__sub" title={file.path}>{file.path}</span>
              </div>
              <div className="row__side">
                {file.untracked && <Badge tone="attention">{t('worktrees.untracked')}</Badge>}
                {file.staged && <Badge tone="active">{t('worktrees.staged')}</Badge>}
                {file.unstaged && <Badge>{t('worktrees.unstaged')}</Badge>}
                <span className="row__meta">
                  {file.additions === null ? '—' : `+${file.additions}`}
                  {' '}
                  {file.deletions === null ? '' : `\u2212${file.deletions}`}
                </span>
                {/* A file can be both staged and unstaged; each half is its own patch. */}
                <Button variant="ghost" disabled={busy} onClick={() => onOpenFile(file.path, true)}>
                  {t('worktrees.showStaged')}
                </Button>
                <Button variant="ghost" disabled={busy} onClick={() => onOpenFile(file.path, false)}>
                  {t('worktrees.showUnstaged')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {status.truncated && <p className="hint">{t('worktrees.truncated', { n: status.files.length })}</p>}
      {selected && diff && (
        <div className="peek__diff">
          <div className="peek__head">
            <span className="row__meta">
              {selected.file} · {selected.staged ? t('worktrees.staged') : t('worktrees.unstaged')}
            </span>
            {diff.truncated && <Badge tone="attention">{t('worktrees.diffTruncated')}</Badge>}
          </div>
          <pre className="diff">{diff.diff.trim() || t('worktrees.diffEmpty')}</pre>
        </div>
      )}
    </div>
  );
}
