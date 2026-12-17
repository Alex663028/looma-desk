import React from 'react';
import { layoutChart, formatShare, axisTicks, type SeriesPoint } from '../view-model/chart.ts';
import { t } from '../view-model/i18n.ts';

// Cost by conversation. Bars are scaled to the largest value so the shape is
// readable at any magnitude; the value and share are printed so exact numbers do
// not depend on reading a pixel.
export function UsageChart({
  points,
  formatCost,
}: {
  points: SeriesPoint[];
  formatCost: (n: number) => string;
}): React.ReactElement {
  const layout = layoutChart(points);

  if (layout.empty) {
    return <p className="hint">{t('chart.empty')}</p>;
  }

  const ticks = axisTicks(layout.max);

  return (
    <div className="chart">
      <svg
        className="chart__svg"
        viewBox="0 0 100 34"
        preserveAspectRatio="none"
        role="img"
        aria-label={t('chart.aria', { n: points.length })}
      >
        {ticks.map((t, i) => {
          const x = layout.max === 0 ? 0 : (t / layout.max) * 100;
          return (
            <line
              key={i}
              className="chart__axis"
              x1={x}
              y1={0}
              x2={x}
              y2={30}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
        {layout.bars.map((bar, i) => (
          <rect
            key={i}
            className={`chart__bar${bar.strong ? '' : ' chart__bar--muted'}`}
            x={0}
            y={i * 6 + 1}
            width={Math.max(0.4, bar.height * 100)}
            height={4}
            rx={1}
          />
        ))}
      </svg>

      <ul className="rows">
        {layout.bars.map((bar, i) => (
          <li className="row" key={i}>
            <div className="row__main">
              <span className="row__name">{bar.label}</span>
              <div className="bar">
                <div className="bar__fill" style={{ width: `${Math.max(1, bar.height * 100)}%` }} />
              </div>
            </div>
            <div className="row__side">
              <span className="row__meta">{formatShare(bar.value, layout.total)}</span>
              <span className="row__meta">{formatCost(bar.value)}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
