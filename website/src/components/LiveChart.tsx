import { memo } from 'react';

export interface ChartSeries {
  label: string;
  color: string;
  /** [time ms, value | null]; null breaks the line (missing sample) */
  points: [number, number | null][];
  dashed?: boolean;
}

const W = 640;
const H = 150;
const PAD = 6;

function fmt(v: number) {
  const a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : v.toFixed(3);
}

/**
 * Rolling time-series chart for live data: shared time axis (last `spanS` seconds up to `endMs`),
 * auto-scaled y range (optionally anchored at zero), gaps for missing samples, optional threshold line.
 * Same visual language as TrendChart / Scope.
 */
function LiveChart({ title, unit, series, endMs, spanS, zeroBased = false, threshold, empty }: {
  title: string;
  unit: string;
  series: ChartSeries[];
  endMs: number;
  spanS: number;
  zeroBased?: boolean;
  threshold?: { value: number; label: string } | null;
  empty?: string;
}) {
  const t0 = endMs - spanS * 1000;
  const vals: number[] = [];
  for (const s of series) for (const [t, v] of s.points) if (v !== null && Number.isFinite(v) && t >= t0) vals.push(v);
  if (threshold && Number.isFinite(threshold.value)) vals.push(threshold.value);
  let lo = vals.length ? Math.min(...vals) : 0;
  let hi = vals.length ? Math.max(...vals) : 1;
  if (zeroBased) lo = Math.min(0, lo);
  if (hi - lo < 1e-9) {
    hi += Math.abs(hi) * 0.05 + 1e-3;
    lo -= zeroBased ? 0 : Math.abs(lo) * 0.05 + 1e-3;
  }
  const padY = (hi - lo) * 0.08;
  hi += padY;
  if (!zeroBased) lo -= padY;
  const x = (t: number) => PAD + ((t - t0) / (spanS * 1000)) * (W - 2 * PAD);
  const y = (v: number) => H - PAD - ((v - lo) / (hi - lo)) * (H - 2 * PAD);

  const paths = series.map(s => {
    const segs: string[] = [];
    let cur: string[] = [];
    for (const [t, v] of s.points) {
      if (t < t0) continue;
      if (v === null || !Number.isFinite(v)) {
        if (cur.length > 1) segs.push(cur.join(' '));
        cur = [];
        continue;
      }
      cur.push(`${x(t).toFixed(1)},${y(v).toFixed(1)}`);
    }
    if (cur.length > 1) segs.push(cur.join(' '));
    return segs;
  });
  const hasData = vals.length > (threshold ? 1 : 0);

  return (
    <figure className="rounded-2xl border border-white/10 bg-[#0A0F0B] p-3">
      <figcaption className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.14em] opacity-80">{title}</span>
        <span className="font-mono text-[10px] opacity-50">
          {hasData ? `${fmt(lo)} – ${fmt(hi)} ${unit}` : ''} · last {spanS} s
        </span>
      </figcaption>
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-[130px] w-full" role="img" aria-label={`${title} over the last ${spanS} seconds`}>
          {[0.25, 0.5, 0.75].map(g => (
            <line key={g} x1={0} x2={W} y1={H * g} y2={H * g} stroke="rgba(255,255,255,0.07)" />
          ))}
          {threshold && Number.isFinite(threshold.value) && (
            <line x1={0} x2={W} y1={y(threshold.value)} y2={y(threshold.value)} stroke="#FF5A5F" strokeWidth={1.2} strokeDasharray="5 5" vectorEffect="non-scaling-stroke" />
          )}
          {series.map((s, i) =>
            paths[i].map((pts, j) => (
              <polyline key={`${s.label}-${j}`} points={pts} fill="none" stroke={s.color} strokeWidth={1.6} strokeDasharray={s.dashed ? '4 4' : undefined} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            )),
          )}
        </svg>
        {!hasData && <p className="absolute inset-0 grid place-items-center text-xs opacity-50">{empty ?? 'Waiting for data…'}</p>}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] uppercase tracking-wider">
        {series.map(s => {
          const last = [...s.points].reverse().find(p => p[1] !== null && Number.isFinite(p[1]));
          return (
            <span key={s.label} style={{ color: s.color }}>
              {s.label} {last ? `${fmt(last[1] as number)}` : '—'}
            </span>
          );
        })}
        {threshold && <span className="text-[#FF8A8E]">┄ {threshold.label}</span>}
      </div>
    </figure>
  );
}

export default memo(LiveChart);
