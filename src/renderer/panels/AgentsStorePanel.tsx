import React from 'react';
import type { AppState } from '../state/app-store.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner } from '../components/primitives.tsx';
import type { ToolchainStatus } from '../../contracts/ipc.ts';

export type { CatalogEntry } from '../view-model/catalog-view.ts';
import type { CatalogEntry, CatalogActionOutcome, CatalogPlan } from '../view-model/catalog-view.ts';
import { t } from '../view-model/i18n.ts';

/**
 * The agent store.
 *
 * Nothing here installs on its own. Pressing a button first asks the host for the
 * exact command, shows it, and only then offers to run it — because "install an
 * agent" means running an installer, and a wrong package name is a real supply-chain
 * risk.
 */
export function AgentsStorePanel(props: {
  entries: CatalogEntry[];
  busy: boolean;
  /** the package whose install/update/remove is running */
  busyId: string | null;
  /** the outcome of the last action, shown so a click never looks ignored */
  result: CatalogActionOutcome | null;
  /** the private runtime, when one is configured */
  runtime: AppState['runtime'];
  runtimeBusy: boolean;
  /** Runtime and catalog reads fail independently and must not share an error label. */
  runtimeError: string | null;
  /** Toolchain reads/writes have a third, separate error channel. */
  toolchainError: string | null;
  /** where node/npm were found when PATH does not reach them */
  toolchain: ToolchainStatus | null;
  /** the toolchain card's directory input, so an edit never silently drops saved dirs */
  dirsInput: string;
  toolchainBusy: boolean;
  /** an error from reading the catalog itself */
  error: string | null;
  onRefresh: () => void;
  onPlan: (id: string) => Promise<CatalogPlan>;
  onInstall: (id: string) => void;
  onUpdate: (id: string) => void;
  onRemove: (id: string) => void;
  onInstallRuntime: () => void;
  onSetToolchainDirs: (dirs: string[]) => void;
  /** writes the directory input back to the store */
  onSetDirsInput: (value: string) => void;
}): React.ReactElement {
  const {
    entries, busy, busyId, result, error, runtimeError, toolchainError, onRefresh, onPlan, onInstall, onUpdate, onRemove,
    runtime, runtimeBusy, onInstallRuntime,
    toolchain, dirsInput, toolchainBusy, onSetToolchainDirs, onSetDirsInput,
  } = props;
  // The input is owned by the store so an edit never silently drops the saved
  // directories: what is typed is what gets saved, nothing else.
  const [confirming, setConfirming] = React.useState<{
    id: string;
    name: string;
    command: string;
    action: 'install' | 'update' | 'remove';
  } | null>(null);
  const [planError, setPlanError] = React.useState<string | null>(null);

  // `unreadable` is an installed binary whose version could not be read; leaving it
  // out of the count said "not installed" next to a row that offers Uninstall.
  const installed = entries.filter(
    (e) => e.state === 'installed' || e.state === 'outdated' || e.state === 'unreadable',
  );
  const outdated = entries.filter((e) => e.state === 'outdated');

  async function ask(id: string, name: string, action: 'install' | 'update' | 'remove'): Promise<void> {
    setPlanError(null);
    try {
      const plan = await onPlan(id);
      // An update is the install command re-run; it mutates the global tree the same
      // way, so it gets the same confirmation as a first install.
      const command = action === 'remove' ? plan.uninstall : plan.install;
      if (!command) {
        setPlanError(action === 'remove'
          ? t('store.manualUninstall', { name })
          : t('store.manualInstall', { name }));
        return;
      }
      setConfirming({ id, name, command, action });
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : String(e));
    }
  }

  function confirm(): void {
    if (!confirming) return;
    if (confirming.action === 'install') onInstall(confirming.id);
    else if (confirming.action === 'update') onUpdate(confirming.id);
    else onRemove(confirming.id);
    setConfirming(null);
  }

  const confirmTitle = confirming
    ? t(confirming.action === 'remove'
      ? 'store.confirmUninstall'
      : confirming.action === 'update' ? 'store.confirmUpdate' : 'store.confirmInstall')
    : '';
  const confirmAction = confirming
    ? t(confirming.action === 'remove'
      ? 'store.aboutToUninstall'
      : confirming.action === 'update' ? 'store.aboutToUpdate' : 'store.aboutToInstall')
    : '';

  return (
    <div className="panel">
      <Card
        title={t('store.title')}
        meta={
          <div className="toolbar">
            <span>{t('store.installedCount', { n: installed.length })}</span>
            {outdated.length > 0 && <Badge tone="attention">{t('store.updatesCount', { n: outdated.length })}</Badge>}
            <Button variant="ghost" disabled={busy} onClick={onRefresh}>{t('store.refresh')}</Button>
          </div>
        }
      >
        <p className="hint">{t('store.installHint')}</p>
        <p className="hint">{t('store.cliHint')}</p>
        {(planError ?? error) && <p className="hint hint--danger">{planError ?? error}</p>}
      </Card>

      {runtimeError && (
        <ErrorBanner message={t('store.runtimeError', { message: runtimeError })} />
      )}

      {(runtime || runtimeBusy || !runtimeError) && (
        <Card
          title={t('store.runtimeTitle')}
          meta={
            runtime ? (
              <Badge tone={runtime.kind === 'downloaded' ? 'active' : 'attention'}>
                {t(runtime.kind === 'downloaded' ? 'store.runtimeReady' : 'store.runtimeMissing')}
              </Badge>
            ) : undefined
          }
        >
          <p className="hint">{t('store.runtimeHint')}</p>
          {!runtime ? (
            <p className="hint">{t('app.loading')}</p>
          ) : (
            <>
              <div className="inspector__kv">
                <span className="inspector__k">{t('store.status')}</span>
                <span className="inspector__v">{runtime.detail}</span>
              </div>
              {runtime.version && (
                <div className="inspector__kv">
                  <span className="inspector__k">{t('store.version')}</span>
                  <span className="inspector__v">{runtime.version}</span>
                </div>
              )}
              {runtime.path && (
                <div className="inspector__kv">
                  <span className="inspector__k">{t('store.location')}</span>
                  <span className="inspector__v mono">{runtime.path}</span>
                </div>
              )}
              <div className="toolbar">
                <Button
                  variant="primary"
                  disabled={runtimeBusy || runtime.kind === 'downloaded'}
                  onClick={onInstallRuntime}
                >
                  {runtimeBusy
                    ? t('store.downloading')
                    : runtime.kind === 'downloaded'
                      ? t('store.installed')
                      : runtime.latestLts
                        ? t('store.downloadRuntimeVersion', { version: runtime.latestLts })
                        : t('store.downloadRuntime')}
                </Button>
              </div>
              <p className="hint">{t('store.runtimeDownloadHint')}</p>
            </>
          )}
        </Card>
      )}

      <Card title={t('store.toolchainTitle')}>
        <p className="hint">{t('store.toolchainHint')}</p>
        {toolchainError && (
          <ErrorBanner message={t('store.toolchainError', { message: toolchainError })} />
        )}
        <div className="inspector__kv">
          <span className="inspector__k">Node</span>
          <span className="inspector__v mono">{toolchain?.node ?? t('store.notFound')}</span>
        </div>
        <div className="inspector__kv">
          <span className="inspector__k">{t('store.version')}</span>
          <span className="inspector__v">{toolchain?.nodeVersion ?? '—'}</span>
        </div>
        <div className="inspector__kv">
          <span className="inspector__k">{toolchain?.managerLabel ?? 'npm'}</span>
          <span className="inspector__v mono">{toolchain?.npm ?? t('store.notFound')}</span>
        </div>
        <div className="inspector__kv">
          <span className="inspector__k">{t('store.version')}</span>
          <span className="inspector__v">{toolchain?.npmVersion ?? '—'}</span>
        </div>
        {toolchain?.reason && <p className="hint hint--danger">{toolchain.reason}</p>}
        <div className="toolbar">
          <input
            className="input"
            value={dirsInput}
            placeholder={t('store.toolchainPlaceholder')}
            onChange={(e) => onSetDirsInput?.(e.target.value)}
            disabled={toolchainBusy}
          />
          <Button
            variant="primary"
            disabled={toolchainBusy}
            onClick={() => {
              const dirs = dirsInput
                .split(/[;,]/)
                .map((dir) => dir.trim())
                .filter((dir) => dir.length > 0);
              // An empty input clears the saved list, so the app goes back to
              // searching PATH only; passing [] through is what makes that work.
              void onSetToolchainDirs(dirs);
            }}
          >
            {toolchainBusy
              ? t('store.checking')
              : dirsInput.trim() ? t('store.saveAndCheck') : t('store.clearAndCheck')}
          </Button>
        </div>
        {toolchain?.dirs.length ? (
          <p className="hint">{t('store.remembered', { dirs: toolchain.dirs.join('；') })}</p>
        ) : null}
      </Card>

      {confirming && (
        <Card title={confirmTitle}>
          <p className="lede">
            {confirmAction}
            {t('store.commandNotice', { name: confirming.name })}
          </p>
          <pre className="md__code"><code>{confirming.command}</code></pre>
          <p className="hint">{t('store.commandWarning')}</p>
          <div className="toolbar">
            <Button variant="primary" onClick={confirm}>{t('store.confirmExecute')}</Button>
            <Button variant="ghost" onClick={() => setConfirming(null)}>{t('common.cancel')}</Button>
          </div>
        </Card>
      )}

      {result && (
        <Card
          title={t(result.ok ? 'store.done' : 'store.failed')}
          meta={<Badge tone={result.ok ? 'active' : 'danger'}>{t(result.ok ? 'store.success' : 'store.failure')}</Badge>}
        >
          <p className={result.ok ? 'lede' : 'hint hint--danger'}>{result.detail}</p>
          {result.command && <p className="hint mono">{t('store.executed', { command: result.command })}</p>}
          {!result.ok && <p className="hint">{t('store.failureHint')}</p>}
        </Card>
      )}

      {entries.length === 0 ? (
        <Card title={t('store.catalog')}>
          <EmptyState title={t('store.noAgents')} hint={t('store.noAgentsHint')} />
        </Card>
      ) : (
        <Card title={t('store.installable')}>
          <ul className="rows">
            {entries.map((e) => (
              <li className="row" key={e.id}>
                <div className="row__main">
                  <span className="row__name">
                    {e.name}{' '}
                    <Badge tone={stateTone(e.state)}>{stateLabel(e)}</Badge>{' '}
                    {!e.verified && <Badge tone="attention">{t('store.unverified')}</Badge>}
                  </span>
                  <span className="row__sub">{e.description}</span>
                  <span className="row__meta">
                    {e.publisher} · <span className="mono">{e.binary}</span> · {e.license}
                    {e.minimumNodeVersion ? ` · ${t('store.nodeFloor', { version: e.minimumNodeVersion })}` : ''}
                    {e.installedVersion ? ` · ${t('store.installedVersion', { version: e.installedVersion })}` : ''}
                    {e.latestVersion ? ` · ${t('store.latestVersion', { version: e.latestVersion })}` : ''}
                  </span>
                  {e.detail && <span className="hint">{e.detail}</span>}
                  {e.warning && <span className="hint hint--danger">{e.warning}</span>}
                </div>
                <div className="row__side">
                  {busyId === e.id ? (
                    <Badge tone="attention">{t('store.processing')}</Badge>
                  ) : (
                    <>
                      {/*
                        An npm entry that is already present always offers "update to
                        latest": re-running the official global install is exactly how
                        it moves to the newest release, and the store must be able to
                        update every agent, not only rows the version check flagged.
                      */}
                      {e.kind === 'npm' && (e.state === 'outdated' || e.state === 'installed' || e.state === 'unreadable') && (
                        <Button
                          variant={e.state === 'outdated' ? 'primary' : 'secondary'}
                          disabled={busy}
                          title={t('store.updateToLatestHint')}
                          onClick={() => { void ask(e.id, e.name, 'update'); }}
                        >
                          {e.state === 'outdated' ? t('store.update') : t('store.updateToLatest')}
                        </Button>
                      )}
                      {(e.state === 'installed' || e.state === 'outdated' || e.state === 'unreadable') ? (
                        <Button variant="danger" disabled={busy} onClick={() => { void ask(e.id, e.name, 'remove'); }}>
                          {t('store.uninstall')}
                        </Button>
                      ) : (
                        <Button
                          variant="primary"
                          disabled={busy || e.kind !== 'npm'}
                          onClick={() => { void ask(e.id, e.name, 'install'); }}
                        >
                          {t('store.install')}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title={t('store.notes')}>
        <ul className="rows">
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('store.installWhere')}</span>
              <span className="row__meta">{t('store.installWhereDetail')}</span>
            </div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('store.unverifiedWhy')}</span>
              <span className="row__meta">{t('store.unverifiedWhyDetail')}</span>
            </div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('store.license')}</span>
              <span className="row__meta">{t('store.licenseDetail')}</span>
            </div>
          </li>
        </ul>
      </Card>
    </div>
  );
}

function stateTone(state: string): 'active' | 'attention' | 'muted' | 'danger' {
  switch (state) {
    case 'installed': return 'active';
    case 'outdated': return 'attention';
    case 'unreadable': return 'danger';
    default: return 'muted';
  }
}

function stateLabel(entry: CatalogEntry): string {
  switch (entry.state) {
    case 'installed': return t('store.state.installed');
    case 'outdated': return t('store.state.outdated');
    case 'unreadable': return t('store.state.unreadable');
    case 'manual': return t('store.state.manual');
    default: return t('store.state.not-installed');
  }
}
