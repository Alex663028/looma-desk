import React from 'react';
import type { AppState } from '../state/app-store.ts';
import { selectActiveAgentCount } from '../state/selectors.ts';
import { Badge, Button, Card, EmptyState } from '../components/primitives.tsx';
import { formatCost, formatTokens } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';
import { describeCredentialStorage } from '../view-model/credential-view.ts';
import { archiveUrl, describeExport, type ExportView } from '../view-model/export-view.ts';
import type { Toast } from '../view-model/toasts.ts';
import { errorMessage } from '../view-model/action-feedback.ts';
import { copyDiagnostics, diagnosticsLocale } from '../view-model/diagnostics.ts';
import { detectPlatform } from '../view-model/command-palette.ts';
import { TriggersCard, type CreateTriggerInput as TriggerInput, type CreateTriggerResult } from './TriggersCard.tsx';
import { UpdateCard } from './UpdateCard.tsx';

// Settings gathers the facts an operator needs in one place: what is configured,
// what protects it, and where the data lives.
export function SettingsPanel({
  state,
  now,
  onNotify,
  onExport,
  onCreateTrigger,
  onSetTriggerEnabled,
  onRemoveTrigger,
  onRunTrigger,
  onCheckUpdate,
  onDownloadUpdate,
  onInstallUpdate,
  onSetAutoCheck,
}: {
  state: AppState;
  now: number;
  onNotify: (tone: Toast['tone'], message: string) => void;
  onExport: () => Promise<ExportView>;
  onCreateTrigger: (input: TriggerInput) => Promise<CreateTriggerResult>;
  onSetTriggerEnabled: (triggerId: string, enabled: boolean) => Promise<void>;
  onRemoveTrigger: (triggerId: string) => Promise<void>;
  onRunTrigger: (triggerId: string) => Promise<void>;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onSetAutoCheck: (enabled: boolean) => void;
}): React.ReactElement {
  const [exporting, setExporting] = React.useState(false);
  const [copying, setCopying] = React.useState(false);
  const [lastExport, setLastExport] = React.useState<ExportView | null>(null);
  const bound = Object.keys(state.bindings).length;
  const agents = selectActiveAgentCount(state);
  const providers = state.providers.length;
  const models = state.models.length;
  const devices = state.devices.length;
  // Reported by the host, never assumed: see credential-view.ts.
  const keyStorage = describeCredentialStorage(state.credentials);

  async function runExport(): Promise<void> {
    if (exporting) return;
    setExporting(true);
    try {
      const view = await onExport();
      setLastExport(view);
      if (view.ok && !view.path && view.document) {
        // The host had nowhere to write it; offer the file rather than losing it.
        download(view.document, view.filename);
      }
    } finally {
      setExporting(false);
    }
  }

  async function runCopyDiagnostics(): Promise<void> {
    if (copying) return;
    setCopying(true);
    try {
      if (!navigator.clipboard?.writeText) {
        onNotify('error', t('settings.diagnosticsUnavailable'));
        return;
      }
      // Build from an allow-list: never serialise AppState, pairing data or host paths.
      await copyDiagnostics({
        ready: state.ready,
        locale: diagnosticsLocale(),
        platform: detectPlatform(navigator.userAgent),
        counts: {
          agents,
          groups: state.groups.length,
          messages: Object.values(state.messagesByGroup).reduce((sum, messages) => sum + messages.length, 0),
          memories: state.memories.length,
          skills: state.skills.length,
          providers,
          models,
          devices,
          auditRecords: state.audit.length,
        },
        remoteEnabled: state.remoteEnabled,
        credentialStorage: keyStorage.storage,
        errors: {
          last: state.error,
          remote: state.remoteError,
          catalog: state.catalogError,
          runtime: state.runtimeError,
          toolchain: state.toolchainError,
        },
      }, navigator.clipboard);
      onNotify('success', t('settings.diagnosticsCopied'));
    } catch (e) {
      onNotify('error', t('settings.diagnosticsCopyFailed', { reason: errorMessage(e) }));
    } finally {
      setCopying(false);
    }
  }

  const checks: { label: string; ok: boolean; detail: string }[] = [
    {
      label: t('settings.checkModel'),
      ok: models > 0,
      detail: models > 0
        ? t('settings.checkModelOk', { models, providers })
        : t('settings.checkModelMissing'),
    },
    {
      label: t('settings.checkBinding'),
      ok: bound > 0 || agents === 0,
      detail: t('settings.checkBindingOk', { bound, agents }),
    },
    {
      label: t('settings.checkRemote'),
      ok: !state.remoteEnabled || devices > 0,
      detail: state.remoteEnabled
        ? (devices > 0 ? t('settings.checkRemoteOn', { n: devices }) : t('settings.checkRemoteOnNone'))
        : t('settings.checkRemoteOff'),
    },
    {
      label: t('settings.checkSpend'),
      ok: true,
      detail: t('settings.checkSpendDetail', {
        cost: formatCost(state.usage.cost),
        tokens: formatTokens(state.usage.tokensIn + state.usage.tokensOut),
      }),
    },
  ];

  return (
    <div className="panel">
      <Card
        title={t('settings.setupCheck')}
        meta={<span>{checks.filter((c) => c.ok).length}/{checks.length}</span>}
      >
        <ul className="rows">
          {checks.map((c) => (
            <li className="row" key={c.label}>
              <div className="row__main">
                <span className="row__name">{c.label}</span>
                <span className="row__meta">{c.detail}</span>
              </div>
              <div className="row__side">
                <Badge tone={c.ok ? 'active' : 'attention'}>
                  {c.ok ? t('settings.ok') : t('settings.needsAttention')}
                </Badge>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card title={t('settings.preferences')}>
        <ul className="rows">
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.commandPalette')}</span>
              <span className="row__meta">{t('settings.commandPaletteHint')}</span>
            </div>
            <div className="row__side"><span className="mono">Ctrl/⌘ + K</span></div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.switchPane')}</span>
              <span className="row__meta">{t('settings.switchPaneHint')}</span>
            </div>
            <div className="row__side"><span className="mono">Ctrl/⌘ + 1…8</span></div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.openSettings')}</span>
              <span className="row__meta">{t('settings.openSettingsHint')}</span>
            </div>
            <div className="row__side"><span className="mono">Ctrl/⌘ + ,</span></div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.collapseSidebar')}</span>
              <span className="row__meta">{t('settings.collapseSidebarHint')}</span>
            </div>
            <div className="row__side"><span className="mono">Ctrl/⌘ + B</span></div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.sendMessage')}</span>
              <span className="row__meta">{t('settings.sendMessageHint')}</span>
            </div>
            <div className="row__side"><span className="mono">Enter</span></div>
          </li>
        </ul>
      </Card>

      <Card title={t('settings.security')}>
        <ul className="rows">
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.apiKeys')}</span>
              <span className="row__meta">{keyStorage.detail}</span>
            </div>
            <div className="row__side">
              <Badge tone={keyStorage.storage === 'persistent' ? 'active' : keyStorage.storage === 'session' ? 'muted' : 'attention'}>
                {keyStorage.badge}
              </Badge>
            </div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.transport')}</span>
              <span className="row__meta">{t('settings.transportDetail')}</span>
            </div>
            <div className="row__side"><Badge tone="active">TLS</Badge></div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.deviceIdentity')}</span>
              <span className="row__meta">{t('settings.deviceIdentityDetail')}</span>
            </div>
            <div className="row__side"><Badge tone="active">{t('settings.signed')}</Badge></div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">{t('settings.storage')}</span>
              <span className="row__meta">{t('settings.storageDetail')}</span>
            </div>
            <div className="row__side"><Badge tone="muted">{t('settings.localOnly')}</Badge></div>
          </li>
        </ul>
      </Card>

      <UpdateCard
        update={state.update}
        onCheck={onCheckUpdate}
        onDownload={onDownloadUpdate}
        onInstall={onInstallUpdate}
        onSetAutoCheck={onSetAutoCheck}
      />

      <TriggersCard
        groups={state.groups}
        triggers={state.triggers}
        busy={state.triggerBusy}
        error={state.triggerError}
        now={now}
        onCreate={onCreateTrigger}
        onSetEnabled={onSetTriggerEnabled}
        onRemove={onRemoveTrigger}
        onRun={onRunTrigger}
      />

      <Card title={t('settings.diagnostics')}>
        <p className="hint">{t('settings.diagnosticsNote')}</p>
        {state.error ? (
          <p className="hint hint--danger">{t('settings.lastError', { message: state.error })}</p>
        ) : (
          <EmptyState title={t('settings.noErrors')} hint={t('settings.noErrorsHint')} />
        )}
        <div className="toolbar">
          <Button disabled={copying} onClick={() => { void runCopyDiagnostics(); }}>
            {copying ? t('common.saving') : t('settings.copyDiagnostics')}
          </Button>
        </div>
      </Card>

      <Card title={t('settings.exportData')}>
        <p className="hint">{t('settings.exportHint')}</p>
        <div className="toolbar">
          <Button variant="primary" disabled={exporting} onClick={() => { void runExport(); }}>
            {exporting ? t('settings.exportBusy') : t('settings.exportData')}
          </Button>
          {lastExport?.ok && !lastExport.path && lastExport.document && (
            <Button onClick={() => download(lastExport.document!, lastExport.filename)}>
              {t('settings.exportDownload')}
            </Button>
          )}
        </div>
        {lastExport && (
          <div className="inspector__kv">
            <span className="inspector__k">{t('settings.exportData')}</span>
            <span className="inspector__v">{describeExport(lastExport)}</span>
          </div>
        )}
        {lastExport?.ok && lastExport.redactions.length > 0 && (
          <p className="hint">
            {t('settings.exportRedactions', { list: lastExport.redactions.join('；') })}
          </p>
        )}
      </Card>
    </div>
  );
}

/**
 * Offers the archive as a download.
 *
 * Only reached when the host could not write a file. The object URL is revoked a
 * second later, so a slow browser has time to open it and the document is not pinned
 * in memory for the life of the page.
 */
function download(document: string, filename: string): void {
  try {
    const url = archiveUrl(document);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.click();
    // Revoking in the same tick can cancel the download before the browser has
    // opened the blob URL; a short delay leaves the save intact and still frees it.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  } catch {
    // A blocked download must not break the panel; the person can still export again.
  }
}
