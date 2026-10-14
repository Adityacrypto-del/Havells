const A0 = 150; // degrees, SVG convention (0 = +x, clockwise)
const A1 = 390;
const CX = 70;
const CY = 66;
const R = 52;

const polar = (deg: number, r = R) => {
  const a = (deg * Math.PI) / 180;
  return [CX + r * Math.cos(a), CY + r * Math.sin(a)] as const;
};
const [SX, SY] = polar(A0);
const [EX, EY] = polar(A1);
const ARC = `M${SX.toFixed(2)} ${SY.toFixed(2)} A${R} ${R} 0 1 1 ${EX.toFixed(2)} ${EY.toFixed(2)}`;

export interface GaugeMark {
  value: number;
  color: string;
}

/** Hand-drawn 240° arc gauge. */
export default function Gauge({
  label,
  value,
  min,
  max,
  unit,
  decimals = 0,
  color,
  marks = [],
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  decimals?: number;
  color: string;
  marks?: GaugeMark[];
}) {
  const frac = Math.min(1, Math.max(0, (value - min) / (max - min)));
  const text = value.toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Number(value.toFixed(decimals))}
      aria-valuetext={`${text} ${unit}`}
      className="flex flex-col items-center rounded-2xl border border-white/10 bg-white/[0.03] px-2 pb-3 pt-2"
    >
      <svg viewBox="0 0 140 112" className="w-full max-w-[170px]" aria-hidden>
        <path d={ARC} pathLength={100} fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth={10} strokeLinecap="round" />
        <path
          d={ARC}
          pathLength={100}
          fill="none"
          stroke={color}
          strokeWidth={10}
          strokeLinecap="round"
          strokeDasharray={`${(frac * 100).toFixed(2)} 100`}
          style={{ transition: 'stroke 300ms var(--ease)' }}
        />
        {marks.map(m => {
          const f = Math.min(1, Math.max(0, (m.value - min) / (max - min)));
          const deg = A0 + f * (A1 - A0);
          const [x1, y1] = polar(deg, R - 9);
          const [x2, y2] = polar(deg, R + 9);
          return <line key={m.value} x1={x1} y1={y1} x2={x2} y2={y2} stroke={m.color} strokeWidth={2.5} />;
        })}
        <text x={CX} y={CY + 6} textAnchor="middle" fill="#F6F4EF" fontSize={22} fontWeight={500} fontFamily="JetBrains Mono, monospace">
          {text}
        </text>
        <text x={CX} y={CY + 24} textAnchor="middle" fill="#F6F4EF" fillOpacity={0.6} fontSize={10} fontFamily="JetBrains Mono, monospace">
          {unit}
        </text>
      </svg>
      <span className="-mt-3 text-[11px] font-semibold uppercase tracking-[0.14em] opacity-75">{label}</span>
    </div>
  );
}
