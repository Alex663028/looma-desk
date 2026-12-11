// Chart geometry as pure data. The component only draws what this returns, so the
// scaling, rounding and edge cases are testable without a browser or an SVG.

export interface SeriesPoint {
  label: string;
  value: number;
}

export interface Bar {
  label: string;
  value: number;
  /** fraction of the plot width, 0..1 */
  width: number;
  /** fraction of the plot width where the bar starts */
  offset: number;
  /** fraction of the plot height, 0..1 */
  height: number;
  /** true when the value is above the mean, used for emphasis */
  strong: boolean;
}

export interface ChartLayout {
  bars: Bar[];
  max: number;
  mean: number;
  total: number;
  /** true when there is nothing meaningful to draw */
  empty: boolean;
}

/**
 * Layout for a horizontal-ish bar chart of costs by conversation.
 * Guards every degenerate case: no points, all zeros, a single point, negatives.
 */
export function layoutChart(points: SeriesPoint[]): ChartLayout {
  const clean = points.map((p) => ({
    label: p.label,
    // A negative or non-finite cost is not a thing; treat it as zero rather than
    // producing a bar that points backwards.
    value: Number.isFinite(p.value) && p.value > 0 ? p.value : 0,
  }));

  if (clean.length === 0) {
    return { bars: [], max: 0, mean: 0, total: 0, empty: true };
  }

  const total = clean.reduce((sum, p) => sum + p.value, 0);
  const max = Math.max(...clean.map((p) => p.value));
  const mean = total / clean.length;

  if (max === 0) {
    // Everything is zero: draw flat tracks so the list still reads as a chart.
    return {
      bars: clean.map((p, i) => ({
        label: p.label, value: 0, width: 1, offset: 0, height: 0, strong: false,
      })),
      max: 0,
      mean: 0,
      total: 0,
      empty: false,
    };
  }

  const bars = clean.map((p) => ({
    label: p.label,
    value: p.value,
    width: 1,
    offset: 0,
    // A non-zero value always shows a visible sliver, so tiny costs are not invisible.
    height: p.value === 0 ? 0 : Math.max(0.04, p.value / max),
    strong: p.value > mean,
  }));

  return { bars, max, mean, total, empty: false };
}

/** Compact axis ticks for the value scale, at most `count` of them. */
export function axisTicks(max: number, count = 3): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0];
  const ticks: number[] = [];
  for (let i = 0; i <= count; i += 1) ticks.push((max * i) / count);
  return ticks;
}

/** Spread for a sparkline: the y for each point inside a 0..height box. */
export function sparklinePath(values: number[], width: number, height: number): string {
  if (values.length === 0) return '';
  if (values.length === 1) {
    // A single sample has no slope; draw it flat through the middle.
    const y = (height / 2).toFixed(2);
    return `M0.00 ${y} L${width.toFixed(2)} ${y}`;
  }
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  return values
    .map((v, i) => {
      const x = i * step;
      // Invert y because SVG grows downward.
      const y = height - ((v - min) / span) * height;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(' ');
}

export function formatShare(value: number, total: number): string {
  if (total <= 0 || value <= 0) return '0%';
  const pct = (value / total) * 100;
  if (pct >= 10) return `${Math.round(pct)}%`;
  return `${pct.toFixed(1)}%`;
}
