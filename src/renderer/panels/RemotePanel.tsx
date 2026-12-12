import React from 'react';
import type { AuditRecord, TrustedDevice, Identifier } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner } from '../components/primitives.tsx';
import { buildRemoteConsole, labelCapability } from '../view-model/remote-view.ts';
import { formatRelativeTime } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

export function RemotePanel({
  enabled,
  devices,
  audit,
  now,
  onRevoke,
  onGrant,
  pairing,
  error,
  onStartRemote,
  onStartPairing,
}: {
  enabled: boolean;
  devices: TrustedDevice[];
  audit: AuditRecord[];
  now: number;
  onRevoke: (deviceId: Identifier) => void;
  /** Lets this device send for a bounded time; the only way to leave read-only. */
  onGrant?: (deviceId: Identifier) => void;
  /** QR SVG plus the short code, when a pairing window is open */
  pairing?: { svg: string | null; code: string | null; url?: string; fingerprint?: string } | null;
  error?: string | null;
  onStartRemote?: () => void;
  onStartPairing?: () => void;
}): React.ReactElement {
  const model = buildRemoteConsole({
    enabled,
    devices,
    audit,
    now,
    formatRelative: formatRelativeTime,
  });

  return (
    <div className="panel">
      {error && <ErrorBanner message={error} />}
      <Card
        title={t('remote.title')}
        meta={
          <Badge tone={model.enabled ? 'active' : 'muted'}>
            {model.enabled ? t('remote.on') : t('remote.off')}
          </Badge>
        }
      >
        <p className="lede">{model.headline}</p>
        {model.warning && <p className="hint hint--danger">{model.warning}</p>}
        <p className="hint">{t('remote.explain')}</p>
        <div className="toolbar">
          {!model.enabled && onStartRemote && (
            <Button variant="primary" onClick={onStartRemote}>{t('remote.enable')}</Button>
          )}
          {model.enabled && onStartPairing && (
            <Button variant="primary" onClick={onStartPairing}>{t('remote.showCode')}</Button>
          )}
        </div>
      </Card>

      {pairing && (pairing.svg || pairing.code) && (
        <Card
          title={t('remote.pairTitle')}
          meta={pairing.code ? <span className="mono">{pairing.code}</span> : undefined}
        >
          {pairing.svg ? (
            // A data-URL image rather than inline SVG: the renderer never injects
            // markup, and an image cannot execute script even if the payload were
            // ever attacker-influenced. The SVG is generated locally from our own
            // QR payload, and `img-src data:` is allowed by both content policies.
            <div className="qr">
              <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.svg)}`}
                alt={t('remote.pairTitle')}
                width={240}
                height={240}
              />
            </div>
          ) : null}
          <p className="hint">
            {t('remote.pairHint', { url: pairing.url ?? '' })}
          </p>
          {pairing.fingerprint && (
            <p className="hint">
              {t('remote.fingerprintHint')}{' '}
              <span className="mono">{pairing.fingerprint}</span>
            </p>
          )}
        </Card>
      )}

      <Card title={t('remote.devices')} meta={<span>{model.deviceCount}</span>}>
        {model.devices.length === 0 ? (
          <EmptyState title={t('remote.devicesEmpty.title')} hint={t('remote.devicesEmpty.hint')} />
        ) : (
          <ul className="rows">
            {model.devices.map((d) => (
              <li className="row" key={d.id}>
                <div className="row__main">
                  <span className="row__name">
                    {d.label} {d.risky && <Badge tone="danger">{t('remote.elevated')}</Badge>}
                  </span>
                  <span className="row__sub">{d.grants.join(' · ') || t('remote.readOnly')}</span>
                  <span className="row__meta">
                    {t('remote.paired', { when: d.pairedLabel })} · {t('remote.seen', { when: d.lastSeenLabel })}
                  </span>
                </div>
                <div className="row__side">
                  {d.revoked
                    ? <Badge tone="muted">{t('remote.revoked')}</Badge>
                    : (
                      <>
                        {onGrant && !d.grants.includes('group.send') && (
                          <Button variant="primary" onClick={() => onGrant(d.id)}>
                            {t('remote.grantSend')}
                          </Button>
                        )}
                        <Button variant="danger" onClick={() => onRevoke(d.id)}>{t('remote.revoke')}</Button>
                      </>
                    )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={t('remote.activity')} meta={<span>{t('remote.eventCount', { n: model.audit.length })}</span>}>
        {model.audit.length === 0 ? (
          <EmptyState title={t('remote.activityEmpty.title')} hint={t('remote.activityEmpty.hint')} />
        ) : (
          <ul className="rows rows--dense">
            {model.audit.slice(0, 50).map((a) => (
              <li className="row" key={a.id}>
                <div className="row__main">
                  <span className="row__name">
                    {a.deviceLabel} · {a.capabilityLabel}
                  </span>
                  <span className="row__meta">
                    {a.detail} · {t('remote.target', { target: a.target })}
                  </span>
                </div>
                <div className="row__side">
                  <Badge tone={a.outcome === 'allowed' ? 'active' : 'danger'}>
                    {t(a.outcome === 'allowed' ? 'remote.outcome.allowed' : 'remote.outcome.denied')}
                  </Badge>
                  <span className="row__meta">{a.atLabel}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export { labelCapability };
