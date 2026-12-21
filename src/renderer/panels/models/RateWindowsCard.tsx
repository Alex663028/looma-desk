import React from 'react';
import type { RateWindow } from '../../../contracts/domain.ts';
import { Card } from '../../components/primitives.tsx';
import { t } from '../../view-model/i18n.ts';
import { formatUntil } from '../../view-model/format.ts';
import type { ProviderRow } from './model-types.ts';

export interface RateWindowsCardProps {
  providers: ProviderRow[];
  /** providers currently inside their own "not before" window, soonest first */
  rateWindows: RateWindow[];
  /** the host's clock when the list was read; 0 before the first read */
  rateWindowsAt: number;
}

export function RateWindowsCard({
  providers,
  rateWindows,
  rateWindowsAt,
}: RateWindowsCardProps): React.ReactElement | null {
  // Windows were measured at `rateWindowsAt`. Rendering against that same instant keeps
  // a row from reading "in -2s" between a refresh and the next re-render.
  const now = rateWindowsAt > 0 ? rateWindowsAt : Date.now();
  // A window is the provider telling us a time. Showing it is what turns "why did
  // that turn come back from the other model" into a fact instead of a guess.
  if (rateWindows.length === 0) return null;
  return (
    <Card title={t('models.cooling.title')} meta={<span>{rateWindows.length}</span>}>
      <p className="hint">{t('models.cooling.hint')}</p>
      <ul className="rows">
        {rateWindows.map((w) => (
          <li className="row" key={`${w.providerId}::${w.model}`}>
            <div className="row__main">
              <span className="row__name">
                {providers.find((p) => p.id === w.providerId)?.label ?? w.providerId}
                {' · '}
                {w.model || t('models.cooling.allModels')}
              </span>
              <span className="row__meta">
                {t('models.cooling.until', { time: formatUntil(w.until, now) })}
                {' · '}
                {t('models.cooling.source', { header: w.source })}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
