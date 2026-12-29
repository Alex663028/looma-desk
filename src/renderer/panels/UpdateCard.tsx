import React from 'react';
import type { UpdateStatusView } from '../../contracts/ipc.ts';
import { Badge, Button, Card } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';

// About / Update: the whole in-client update flow in one card.
//
// The host owns the state machine; this card only renders it and forwards the
// person's clicks. Download and install are separate buttons on purpose — the
// installer is unsigned, so nothing runs without an explicit press, and the
// SmartScreen warning is stated before that press, not after it.
export function UpdateCard({
  update,
  onCheck,
  onDownload,
  onInstall,
  onSetAutoCheck,
}: {
  update: UpdateStatusView | null;
  onCheck: () => void;
  onDownload: () => void;
  onInstall: () => void;
  onSetAutoCheck: (enabled: boolean) => void;
}): React.ReactElement {
  const phase = update?.phase ?? 'idle';
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'verifying';
  const latest = update?.latest ?? null;
  const progress = update?.progress ?? null;
  const percent = progress && progress.total > 0
    ? Math.min(100, Math.floor((progress.downloaded / progress.total) * 100))
    : 0;

  return (
    <Card
      title={t('update.title')}
      meta={update ? <span className="mono">{update.currentVersion}</span> : undefined}
    >
      <ul className="rows">
        <li className="row">
          <div className="row__main">
            <span className="row__name">{t('update.currentVersion')}</span>
            <span className="row__meta">
              {update?.checkedAt
                ? t('update.checkedAt', { time: new Date(update.checkedAt).toLocaleString() })
                : t('update.autoCheckHint')}
            </span>
          </div>
          <div className="row__side">
            <span className="mono">{update?.currentVersion ?? '—'}</span>
          </div>
        </li>
        <li className="row">
          <div className="row__main">
            <span className="row__name">{t('update.autoCheck')}</span>
            <span className="row__meta">{t('update.autoCheckHint')}</span>
          </div>
          <div className="row__side">
            <input
              type="checkbox"
              aria-label={t('update.autoCheck')}
              disabled={!update}
              checked={update?.autoCheck ?? true}
              onChange={(e) => onSetAutoCheck(e.target.checked)}
            />
          </div>
        </li>
      </ul>

      {phase === 'up-to-date' && <p className="hint">{t('update.upToDate')}</p>}
      {phase === 'checking' && <p className="hint">{t('update.checking')}</p>}
      {latest && phase !== 'up-to-date' && (
        <div>
          <p className="hint">
            <Badge tone="attention">{t('update.available', { version: latest.version })}</Badge>
            {latest.assetSize !== null && (
              <span> {t('update.assetSize', { size: formatSize(latest.assetSize) })}</span>
            )}
          </p>
          {latest.notes && <p className="hint update-notes">{latest.notes}</p>}
        </div>
      )}
      {phase === 'downloading' && (
        <div>
          <p className="hint">{t('update.downloading', { percent })}</p>
          <progress className="update-progress" value={percent} max={100} />
        </div>
      )}
      {phase === 'verifying' && <p className="hint">{t('update.verifying')}</p>}
      {/* The checksum file's own authentication, stated before the download
          press when it is the weaker same-origin kind, and after
          verification when the signature checked out. */}
      {latest && update?.checksumTrust === 'unsigned' && phase !== 'up-to-date' && (
        <p className="hint hint--attention">{t('update.checksumUnsigned')}</p>
      )}
      {update?.checksumTrust === 'signed' && (phase === 'ready' || phase === 'installing') && (
        <p className="hint">{t('update.checksumSigned')}</p>
      )}
      {phase === 'ready' && <p className="hint">{t('update.ready')}</p>}
      {phase === 'installing' && <p className="hint">{t('update.installing')}</p>}
      {(phase === 'ready' || phase === 'installing') && (
        <p className="hint hint--attention">{t('update.unsignedHint')}</p>
      )}
      {phase === 'error' && update?.error && (
        <p className="hint hint--danger">{t('update.error', { message: update.error })}</p>
      )}
      {phase === 'error' && update?.errorKind && update.errorKind !== 'other' && (
        <p className="hint">{t(`update.errorKind.${update.errorKind}`)}</p>
      )}

      <div className="toolbar">
        {/* Not disabled while status is still loading (update === null):
            a greyed button that swallows clicks reads as broken; pressing
            it runs the check and the answer populates the card. */}
        <Button disabled={busy} onClick={onCheck}>
          {phase === 'checking' ? t('update.checking') : t('update.check')}
        </Button>
        {(phase === 'available' || (phase === 'error' && latest)) && (
          <Button variant="primary" disabled={busy} onClick={onDownload}>
            {t('update.download')}
          </Button>
        )}
        {(phase === 'ready' || phase === 'installing') && (
          <Button variant="primary" onClick={onInstall}>
            {t('update.install')}
          </Button>
        )}
        {phase === 'error' && update?.releasePageUrl && (
          <a
            className="btn btn--secondary"
            href={update.releasePageUrl}
            target="_blank"
            rel="noreferrer noopener"
          >
            {t('update.manualDownload')}
          </a>
        )}
      </div>
    </Card>
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
