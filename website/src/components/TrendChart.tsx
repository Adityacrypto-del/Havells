import type { Packet } from '../lib/api';

interface Series {
  label: string;
  color: string;
  get: (p: Packet) => number | undefined;
  max: number;
  unit: string;
}

const SERIES: Series[] = [
  { label: 'RPM', color: '#F6F4EF', get: p => p.f.rpm_mean, max: 24000, unit: 'rpm' },
  { label: 'Current RMS', color: '#5EEAD4', get: p => p.f.i_rms_mean_a, max: 6, unit: 'A' },
  { label: 'Winding temp', color: '#F97316', get: p => p.f.winding_temp_c, max: 130, unit: '°C' },
  { label: 'Vibration RMS', color: '#F5C542', get: p => p.f.vib_overall_rms_g, max: 1.5, unit: 'g' },
];

const W = 640;
const H = 170;
const PAD = 6;

/** Feature trends for the windows streamed so far. Shaded = simulator truth says a fault is active. */
export default function TrendChart({ packets, total }: { packets: Packet[]; total: number }) {
  const n = Math.max(total, packets.length, 2);
  const x = (i: number) => PAD + (i / (n - 1)) * (W - 2 * PAD);
  const y = (v: number, max: number) => H - PAD - Math.min(1, Math.max(0, v / max)) * (H - 2 * PAD);
  const firstTrip = packets.findIndex(p => p.edge.tripped);

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0A0F0B] p-3">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-[170px] w-full" role="img" aria-label="Feature trends for the streamed windows">
        {packets.map((p, i) =>
          p.truth ? <rect key={`t${i}`} x={x(i) - (W / n) / 2} y={0} width={W / n} height={H} fill="#E31E24" opacity={0.1} /> : null,
        )}
        {[0.25, 0.5, 0.75].map(g => (
          <line key={g} x1={0} x2={W} y1={H * g} y2={H * g} stroke="rgba(255,255,255,0.07)" />
        ))}
        {firstTrip >= 0 && <line x1={x(firstTrip)} x2={x(firstTrip)} y1={0} y2={H} stroke="#FF5A5F" strokeWidth={2} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />}
        {SERIES.map(s => {
          const pts = packets
            .map((p, i) => {
              const v = s.get(p);
              return v === undefined ? null : `${x(i).toFixed(1)},${y(v, s.max).toFixed(1)}`;
            })
            .filter(Boolean)
            .join(' ');
          return <polyline key={s.label} points={pts} fill="none" stroke={s.color} strokeWidth={1.8} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />;
        })}
      </svg>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] uppercase tracking-wider">
        {SERIES.map(s => {
          const last = packets.length ? s.get(packets[packets.length - 1]) : undefined;
          return (
            <span key={s.label} style={{ color: s.color }}>
              {s.label} {last !== undefined ? `${last.toFixed(s.max > 100 ? 0 : 2)} ${s.unit}` : ''} <span className="opacity-50">(0–{s.max})</span>
            </span>
          );
        })}
        <span className="text-[#FF8A8E]">▮ shaded: labelled fault · ┆ controller trip</span>
      </div>
    </div>
  );
}
