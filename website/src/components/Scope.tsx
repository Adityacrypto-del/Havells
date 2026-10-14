export interface Trace {
  label: string;
  color: string;
  /** samples normalised to roughly -1..1 */
  data: number[];
}

const W = 600;
const BAND = 70;

/** Rolling oscilloscope, one band per trace. */
export default function Scope({ traces, frozen }: { traces: Trace[]; frozen: boolean }) {
  const h = BAND * traces.length;
  return (
    <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-[#0A0F0B]">
      <svg viewBox={`0 0 ${W} ${h}`} preserveAspectRatio="none" className="block h-[150px] w-full" aria-hidden>
        {/* grid */}
        {Array.from({ length: 13 }, (_, i) => (
          <line key={`v${i}`} x1={(i * W) / 12} y1={0} x2={(i * W) / 12} y2={h} stroke="rgba(34,197,94,0.08)" />
        ))}
        {traces.map((t, b) => {
          const mid = b * BAND + BAND / 2;
          const n = t.data.length;
          const pts = t.data
            .map((v, i) => `${((i / Math.max(1, n - 1)) * W).toFixed(1)},${(mid - Math.max(-1.2, Math.min(1.2, v)) * (BAND / 2 - 6)).toFixed(1)}`)
            .join(' ');
          return (
            <g key={t.label}>
              <line x1={0} y1={mid} x2={W} y2={mid} stroke="rgba(255,255,255,0.12)" strokeDasharray="3 5" />
              {b > 0 && <line x1={0} y1={b * BAND} x2={W} y2={b * BAND} stroke="rgba(255,255,255,0.15)" />}
              <polyline points={pts} fill="none" stroke={t.color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            </g>
          );
        })}
      </svg>
      <div className="pointer-events-none absolute left-3 top-2 flex flex-col gap-[52px] font-mono text-[10px] uppercase tracking-wider">
        {traces.map(t => (
          <span key={t.label} style={{ color: t.color }}>
            {t.label}
          </span>
        ))}
      </div>
      {frozen && <span className="absolute right-3 top-2 font-mono text-[10px] uppercase tracking-wider text-[#FF6B70]">Motor cut · trace frozen</span>}
    </div>
  );
}
