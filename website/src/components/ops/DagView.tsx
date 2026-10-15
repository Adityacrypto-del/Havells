import { useId, useMemo } from 'react';

export interface DagNode {
  id: string;
  label: string;
  sub?: string;
  color: string;
  dashed?: boolean;
  dim?: boolean;
  pulse?: boolean;
}
export interface DagEdge {
  from: string;
  to: string;
  active?: boolean;
  color?: string;
}

const W = 156;
const H = 46;
const COL = 64;
const ROW = 14;
const PAD = 8;

/** Longest-path layering, left to right; rows ordered by the mean row of each node's parents. */
function layout(nodes: DagNode[], edges: DagEdge[]) {
  const ids = new Set(nodes.map(n => n.id));
  const es = edges.filter(e => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  const parents = new Map(nodes.map(n => [n.id, es.filter(e => e.to === n.id).map(e => e.from)]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const d = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (visiting.has(id)) return 0; // defensive: cycles are not expected
    visiting.add(id);
    const v = Math.max(-1, ...parents.get(id)!.map(d)) + 1;
    visiting.delete(id);
    depth.set(id, v);
    return v;
  };
  nodes.forEach(n => d(n.id));
  const cols: string[][] = [];
  for (const n of nodes) (cols[depth.get(n.id)!] ??= []).push(n.id);
  const row = new Map<string, number>();
  cols.forEach((c, ci) => {
    if (ci > 0) {
      const bary = (id: string) => {
        const ps = parents.get(id)!.filter(p => row.has(p));
        return ps.length ? ps.reduce((a, p) => a + row.get(p)!, 0) / ps.length : 1e9;
      };
      c.sort((a, b) => bary(a) - bary(b));
    }
    c.forEach((id, i) => row.set(id, i));
  });
  const maxRows = Math.max(1, ...cols.map(c => c?.length ?? 0));
  const pos = new Map<string, { x: number; y: number }>();
  cols.forEach((c, ci) => {
    const offset = ((maxRows - c.length) * (H + ROW)) / 2;
    c.forEach((id, i) => pos.set(id, { x: PAD + ci * (W + COL), y: PAD + offset + i * (H + ROW) }));
  });
  return { pos, edges: es, width: PAD * 2 + cols.length * W + (cols.length - 1) * COL, height: PAD * 2 + maxRows * H + (maxRows - 1) * ROW };
}

export default function DagView({
  nodes,
  edges,
  selected,
  onSelect,
  label,
}: {
  nodes: DagNode[];
  edges: DagEdge[];
  selected?: string | null;
  onSelect?: (id: string) => void;
  label: string;
}) {
  const L = useMemo(() => layout(nodes, edges), [nodes, edges]);
  const marker = `arrow${useId().replace(/:/g, '')}`;
  if (!nodes.length) return null;
  return (
    <div className="overflow-x-auto rounded-2xl border border-white/10 bg-black/30 p-2">
      <svg role="img" aria-label={label} width={L.width} height={L.height} viewBox={`0 0 ${L.width} ${L.height}`} className="block">
        <defs>
          <marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="rgba(246,244,239,0.7)" />
          </marker>
        </defs>
        {L.edges.map(e => {
          const a = L.pos.get(e.from)!;
          const b = L.pos.get(e.to)!;
          const x1 = a.x + W;
          const y1 = a.y + H / 2;
          const x2 = b.x - 2;
          const y2 = b.y + H / 2;
          const mx = (x1 + x2) / 2;
          return (
            <path
              key={`${e.from}>${e.to}`}
              d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`}
              fill="none"
              stroke={e.color ?? (e.active ? '#F6F4EF' : 'rgba(246,244,239,0.22)')}
              strokeWidth={e.active ? 1.8 : 1.2}
              strokeDasharray={e.active === false ? '4 4' : undefined}
              markerEnd={`url(#${marker})`}
            />
          );
        })}
        {nodes.map(n => {
          const p = L.pos.get(n.id)!;
          const sel = selected === n.id;
          return (
            <g
              key={n.id}
              transform={`translate(${p.x},${p.y})`}
              onClick={onSelect ? () => onSelect(n.id) : undefined}
              onKeyDown={onSelect ? e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onSelect(n.id)) : undefined}
              tabIndex={onSelect ? 0 : undefined}
              role={onSelect ? 'button' : undefined}
              aria-pressed={onSelect ? sel : undefined}
              aria-label={onSelect ? `${n.label}${n.sub ? `, ${n.sub}` : ''}` : undefined}
              className={onSelect ? 'cursor-pointer outline-none' : undefined}
              opacity={n.dim ? 0.45 : 1}
            >
              {n.pulse && <rect x={-3} y={-3} width={W + 6} height={H + 6} rx={13} fill="none" stroke={n.color} strokeWidth={2} className="node-glow" />}
              <rect
                width={W}
                height={H}
                rx={10}
                fill={sel ? '#26262B' : '#17171A'}
                stroke={sel ? '#F6F4EF' : n.color}
                strokeWidth={sel ? 2 : 1.4}
                strokeDasharray={n.dashed ? '4 3' : undefined}
              />
              <rect x={0} y={0} width={5} height={H} rx={2} fill={n.color} />
              <text x={14} y={19} fill="#F6F4EF" fontSize={12} fontWeight={600}>
                {n.label.length > 21 ? `${n.label.slice(0, 20)}…` : n.label}
              </text>
              {n.sub && (
                <text x={14} y={35} fill="rgba(246,244,239,0.6)" fontSize={10.5} fontFamily="ui-monospace, monospace">
                  {n.sub.length > 24 ? `${n.sub.slice(0, 23)}…` : n.sub}
                </text>
              )}
              <title>{`${n.label}${n.sub ? ` · ${n.sub}` : ''}`}</title>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
