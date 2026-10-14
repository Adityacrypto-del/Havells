export type ArtKind = 'mixer' | 'sensors' | 'shield' | 'graph';

/**
 * Inline line-art for each hero stage. viewBox 0 0 300 500 (aspect 0.6:1) with the
 * drawing kept in the lower ~60% so the scaled-up center item never crops it.
 * Strokes use currentColor; `panel` fills, `bg` is used for cut-outs.
 */
export default function StageArt({ kind, panel, bg }: { kind: ArtKind; panel: string; bg: string }) {
  return (
    <svg viewBox="0 0 300 500" className="h-full w-full" preserveAspectRatio="xMidYMax meet" aria-hidden>
      <g fill="none" stroke="currentColor" strokeWidth={4} strokeLinejoin="round" strokeLinecap="round">
        {kind === 'mixer' && <Mixer panel={panel} />}
        {kind === 'sensors' && <Sensors panel={panel} />}
        {kind === 'shield' && <Shield panel={panel} bg={bg} />}
        {kind === 'graph' && <Graph panel={panel} />}
      </g>
    </svg>
  );
}

function Mixer({ panel }: { panel: string }) {
  const ticks = [-120, -60, 0, 60, 120].map(a => {
    const r = (a - 90) * (Math.PI / 180);
    return { x: 150 + Math.cos(r) * 31, y: 436 + Math.sin(r) * 31 };
  });
  return (
    <>
      {/* motion arcs */}
      <path d="M62 262 Q46 296 62 330" opacity={0.55} />
      <path d="M44 248 Q22 296 44 344" opacity={0.3} />
      {/* jar */}
      <path d="M94 234 L206 234 L193 362 L107 362 Z" fill={panel} fillOpacity={0.55} />
      <path d="M203 258 Q246 264 242 302 Q238 338 196 340" />
      <path d="M103 298 Q126 288 150 298 T198 298" strokeDasharray="6 9" opacity={0.85} />
      <path d="M150 352 L150 334 M124 340 L176 330" />
      {/* lid */}
      <rect x={86} y={214} width={128} height={20} rx={7} fill={panel} />
      <rect x={133} y={197} width={34} height={17} rx={5} fill={panel} />
      {/* coupler */}
      <rect x={114} y={362} width={72} height={14} rx={4} fill={panel} />
      {/* base */}
      <path d="M84 490 L216 490 Q228 490 226 478 L212 392 Q210 376 194 376 L106 376 Q90 376 88 392 L74 478 Q72 490 84 490 Z" fill={panel} />
      <circle cx={150} cy={436} r={22} />
      <path d="M150 436 L150 419" />
      {ticks.map((t, i) => (
        <circle key={i} cx={t.x} cy={t.y} r={1.8} fill="currentColor" stroke="none" />
      ))}
      <text x={150} y={398} textAnchor="middle" fontSize={11} fontWeight={700} letterSpacing={3} fill="currentColor" stroke="none" fontFamily="Inter, sans-serif">
        BLDC
      </text>
      <path d="M94 496 L114 496 M186 496 L206 496" strokeWidth={6} />
    </>
  );
}

function Sensors({ panel }: { panel: string }) {
  const wave = Array.from({ length: 61 }, (_, i) => {
    const x = 30 + i * 4;
    const y = 250 + Math.sin(i * 0.42) * 26 * (0.55 + 0.45 * Math.sin(i * 0.09));
    return `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ');
  const pins = [0, 1, 2, 3];
  return (
    <>
      <path d={wave} />
      <path d="M150 300 L150 330" strokeDasharray="4 7" />
      {/* chip */}
      <rect x={100} y={330} width={100} height={100} rx={12} fill={panel} />
      <rect x={126} y={356} width={48} height={48} rx={5} />
      {pins.map(i => (
        <g key={i}>
          <path d={`M${116 + i * 22} 330 L${116 + i * 22} 316`} />
          <path d={`M${116 + i * 22} 430 L${116 + i * 22} 444`} />
          <path d={`M100 ${346 + i * 22} L86 ${346 + i * 22}`} />
          <path d={`M200 ${346 + i * 22} L214 ${346 + i * 22}`} />
        </g>
      ))}
      {/* thermometer */}
      <rect x={238} y={312} width={20} height={112} rx={10} fill={panel} />
      <circle cx={248} cy={440} r={18} fill="currentColor" />
      <path d="M248 428 L248 352" strokeWidth={6} />
      {/* accelerometer axes */}
      <g transform="translate(46 470)">
        <path d="M0 0 L40 0 M34 -6 L40 0 L34 6" />
        <path d="M0 0 L0 -40 M-6 -34 L0 -40 L6 -34" />
        <path d="M0 0 L-22 18" />
      </g>
      <text x={150} y={385} textAnchor="middle" fontSize={13} fontWeight={700} fill="currentColor" stroke="none" fontFamily="'JetBrains Mono', monospace">
        OK
      </text>
    </>
  );
}

function Shield({ panel, bg }: { panel: string; bg: string }) {
  return (
    <>
      <path d="M150 202 L254 244 L254 330 Q254 430 150 488 Q46 430 46 330 L46 244 Z" fill={panel} />
      <path d="M150 226 L232 259 L232 330 Q232 414 150 462 Q68 414 68 330 L68 259 Z" opacity={0.45} />
      <path d="M170 250 L110 356 L148 356 L128 446 L196 326 L156 326 L184 250 Z" fill={bg} />
    </>
  );
}

function Graph({ panel }: { panel: string }) {
  const n = {
    a: [70, 252], b: [160, 222], c: [242, 268], d: [108, 342],
    e: [206, 356], f: [150, 444], g: [58, 432], h: [250, 446],
  } as const;
  const edges: [keyof typeof n, keyof typeof n][] = [
    ['a', 'b'], ['b', 'c'], ['b', 'd'], ['b', 'e'], ['c', 'e'], ['e', 'f'], ['d', 'g'], ['e', 'h'],
  ];
  const hot: [keyof typeof n, keyof typeof n][] = [['a', 'd'], ['d', 'f']];
  return (
    <>
      {edges.map(([p, q], i) => (
        <path key={i} d={`M${n[p][0]} ${n[p][1]} L${n[q][0]} ${n[q][1]}`} opacity={0.5} strokeWidth={3} />
      ))}
      {hot.map(([p, q], i) => (
        <path key={`h${i}`} d={`M${n[p][0]} ${n[p][1]} L${n[q][0]} ${n[q][1]}`} strokeWidth={6} />
      ))}
      {(Object.keys(n) as (keyof typeof n)[]).map(k => (
        <circle key={k} cx={n[k][0]} cy={n[k][1]} r={k === 'f' ? 20 : 12} fill={k === 'f' ? 'currentColor' : panel} />
      ))}
      <circle cx={150} cy={444} r={30} opacity={0.4} strokeDasharray="4 6" />
    </>
  );
}
