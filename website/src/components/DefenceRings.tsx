import { useReveal } from '../hooks/useReveal';

// inner → outer: each layer works without the ones outside it
const RINGS = [
  { r: 82, label: 'HARDWARE OVERCURRENT', color: '#E31E24' },
  { r: 118, label: 'MCU RULES', color: '#F97316' },
  { r: 154, label: 'ML', color: '#F2A900' },
  { r: 190, label: 'AGENTS', color: '#5B8DEF' },
];

export default function DefenceRings() {
  const [ref, visible] = useReveal<HTMLDivElement>(0.3);
  return (
    <div ref={ref} className="mx-auto w-full max-w-[420px]">
      <svg viewBox="0 0 400 400" className="h-auto w-full" role="img" aria-label="Defence in depth: hardware overcurrent, then MCU rules, then ML, then agents">
        <defs>
          {RINGS.map(ring => (
            <path key={ring.r} id={`ring-${ring.r}`} d={`M ${200 - ring.r + 14} 200 A ${ring.r - 14} ${ring.r - 14} 0 0 1 ${200 + ring.r - 14} 200`} />
          ))}
        </defs>
        {[...RINGS].reverse().map((ring, i) => (
          <g
            key={ring.r}
            style={{
              transformOrigin: '200px 200px',
              transformBox: 'view-box',
              transform: visible ? 'scale(1)' : 'scale(1.25)',
              opacity: visible ? 1 : 0,
              transition: `transform 900ms var(--ease) ${i * 160}ms, opacity 900ms var(--ease) ${i * 160}ms`,
            }}
          >
            <circle cx={200} cy={200} r={ring.r} fill={ring.color} fillOpacity={0.1} stroke={ring.color} strokeWidth={2} />
            <text fontSize={ring.r < 100 ? 10 : 11} fontWeight={700} letterSpacing={ring.r < 100 ? 1 : 2} fill={ring.color} fontFamily="JetBrains Mono, monospace">
              <textPath href={`#ring-${ring.r}`} startOffset="50%" textAnchor="middle">
                {ring.label}
              </textPath>
            </text>
          </g>
        ))}
        <circle cx={200} cy={200} r={26} fill="#0E0E10" />
        <text x={200} y={205} textAnchor="middle" fill="#F6F4EF" fontSize={14} fontFamily="Anton, sans-serif" letterSpacing={1}>
          MOTOR
        </text>
      </svg>
    </div>
  );
}
