import { GRAPH_EDGES, GRAPH_LABELS, type GraphNode } from '../data/project';
import type { Diagnosis } from '../sim/engine';

const NW = 136;
const NH = 46;
const COL = [8, 162, 316, 470, 624];
// layered left→right: roots | first effects | current | temperature | stop.
// Rows are chosen so no edge passes behind an unrelated node.
const POS: Record<GraphNode, [number, number]> = {
  VENT: [COL[0], 18],
  OVL: [COL[0], 100],
  BRG: [COL[0], 200],
  SUPP: [COL[0], 280],
  IMB: [COL[0], 346],
  VIB: [COL[1], 160],
  FRI: [COL[1], 222],
  RPMD: [COL[1], 284],
  VIB1: [COL[1], 346],
  CUR: [COL[2], 110],
  TEMP: [COL[3], 40],
  SHUT: [COL[4], 80],
};

function wrap(label: string, max = 20): string[] {
  const words = label.split(' ');
  const lines: string[] = [''];
  for (const w of words) {
    const cur = lines[lines.length - 1];
    if ((cur + ' ' + w).trim().length > max && cur) lines.push(w);
    else lines[lines.length - 1] = (cur + ' ' + w).trim();
  }
  return lines.slice(0, 2);
}

export default function RootCauseGraph({ diag, tripped }: { diag: Diagnosis; tripped: boolean }) {
  const observed = new Set<GraphNode>(diag.observed);
  if (tripped) observed.add('SHUT');
  const top = diag.top?.root;
  const confident = !diag.uncertain;

  return (
    <div className="scroll-x rounded-2xl border border-white/10 bg-white/[0.02] p-2">
      <svg viewBox="0 0 768 418" className="h-auto w-full min-w-[560px]" role="img" aria-label="Root-cause knowledge graph">
        <defs>
          <marker id="rc-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" fill="rgba(246,244,239,0.45)" />
          </marker>
          <marker id="rc-arrow-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" fill="#FF5A5F" />
          </marker>
        </defs>

        {GRAPH_EDGES.map(([a, b]) => {
          const [ax, ay] = POS[a];
          const [bx, by] = POS[b];
          const x1 = ax + NW;
          const y1 = ay + NH / 2;
          const x2 = bx;
          const y2 = by + NH / 2;
          const mx = (x1 + x2) / 2;
          const d = `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2 - 2} ${y2}`;
          const hot = diag.path.has(`${a}>${b}`) || (tripped && b === 'SHUT' && observed.has(a));
          return (
            <path
              key={`${a}>${b}`}
              d={d}
              fill="none"
              stroke={hot ? '#FF5A5F' : 'rgba(246,244,239,0.28)'}
              strokeWidth={hot ? 2.5 : 1.4}
              markerEnd={`url(#${hot ? 'rc-arrow-hot' : 'rc-arrow'})`}
              className={hot ? 'trace-back' : undefined}
              style={{ transition: 'stroke 400ms var(--ease)' }}
            />
          );
        })}

        {(Object.keys(POS) as GraphNode[]).map(k => {
          const [x, y] = POS[k];
          const isObs = observed.has(k);
          const isTop = k === top;
          const onPath = diag.pathNodes.has(k);
          const stroke = isTop ? (confident ? '#FF5A5F' : '#F2A900') : isObs ? '#F2A900' : onPath ? '#FF5A5F' : 'rgba(246,244,239,0.25)';
          const fill = isTop ? (confident ? 'rgba(227,30,36,0.28)' : 'rgba(242,169,0,0.2)') : isObs ? 'rgba(242,169,0,0.16)' : '#141417';
          const lines = wrap(GRAPH_LABELS[k]);
          return (
            <g key={k}>
              {(isObs || isTop) && (
                <rect x={x - 5} y={y - 5} width={NW + 10} height={NH + 10} rx={14} fill="none" stroke={stroke} strokeWidth={6} className="node-glow" opacity={0.5} />
              )}
              <rect x={x} y={y} width={NW} height={NH} rx={10} fill={fill} stroke={stroke} strokeWidth={isTop ? 2.5 : 1.4} style={{ transition: 'fill 400ms var(--ease), stroke 400ms var(--ease)' }} />
              {lines.map((ln, i) => (
                <text
                  key={i}
                  x={x + NW / 2}
                  y={y + NH / 2 + (i - (lines.length - 1) / 2) * 14 + 4}
                  textAnchor="middle"
                  fill="#F6F4EF"
                  fillOpacity={isObs || isTop || onPath ? 1 : 0.6}
                  fontSize={11.5}
                  fontWeight={isTop ? 700 : 500}
                  fontFamily="Inter, sans-serif"
                >
                  {ln}
                </text>
              ))}
            </g>
          );
        })}

        <text x={8} y={414} fill="rgba(246,244,239,0.45)" fontSize={10} fontFamily="JetBrains Mono, monospace">
          ROOT CAUSES ──────────────▶ SYMPTOMS ──────────────▶ OUTCOME
        </text>
      </svg>
    </div>
  );
}
