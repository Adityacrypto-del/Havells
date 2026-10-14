import { Bot, Brain, ShieldAlert } from 'lucide-react';
import { LOOPS, PROJECT } from '../data/project';
import { useReveal } from '../hooks/useReveal';
import { useReducedMotion } from '../hooks/useReducedMotion';
import Reveal from './Reveal';
import { Callout, Section, SectionHeader } from './ui';

type Loop = 0 | 1 | 2 | 3;
const LOOP_COLOR: Record<Loop, string> = { 0: 'rgba(246,244,239,0.55)', 1: '#E31E24', 2: '#F2A900', 3: '#5B8DEF' };

const W = 160;
const H = 58;
const NODES: Record<string, { x: number; y: number; title: string; sub: string; loop: Loop }> = {
  sensors: { x: 10, y: 231, title: 'Sensors', sub: 'I · vib · T · RPM · V', loop: 0 },
  health: { x: 205, y: 231, title: 'Sensor health', sub: 'OK / DEGRADED / FAILED', loop: 0 },
  features: { x: 400, y: 231, title: 'Edge features', sub: 'RMS · FFT · kurtosis', loop: 0 },
  reflex: { x: 620, y: 70, title: 'Reflex rules', sub: '< 50 ms, deterministic', loop: 1 },
  cut: { x: 810, y: 70, title: 'Cut motor drive', sub: '+ buzzer / LED', loop: 1 },
  event: { x: 1000, y: 70, title: 'Event to cloud', sub: 'Havells always notified', loop: 1 },
  anomaly: { x: 620, y: 300, title: 'Anomaly detection', sub: 'per operating mode', loop: 2 },
  classifier: { x: 810, y: 300, title: 'Fault classifier', sub: '+ severity', loop: 2 },
  rootcause: { x: 1000, y: 300, title: 'Root-cause agent', sub: 'fault knowledge graph', loop: 3 },
  popup: { x: 1000, y: 430, title: 'Customer popup', sub: '+ Havells dashboard, ticket', loop: 3 },
  recommend: { x: 810, y: 430, title: 'Recommendation', sub: 'planner + RAG', loop: 3 },
  hitl: { x: 620, y: 430, title: 'Human approval', sub: 'approve / edit / reject', loop: 3 },
};

const EDGES: { d: string; loop: Loop; label?: [number, number, string] }[] = [
  { d: 'M170 260 L205 260', loop: 0 },
  { d: 'M365 260 L400 260', loop: 0 },
  { d: 'M560 260 C590 260 590 99 620 99', loop: 1 },
  { d: 'M780 99 L810 99', loop: 1 },
  { d: 'M970 99 L1000 99', loop: 1 },
  { d: 'M560 260 C590 260 590 329 620 329', loop: 2 },
  { d: 'M780 329 L810 329', loop: 2 },
  { d: 'M970 329 L1000 329', loop: 3 },
  { d: 'M1080 358 L1080 430', loop: 3 },
  { d: 'M1000 459 L970 459', loop: 3 },
  { d: 'M810 459 L780 459', loop: 3 },
  { d: 'M700 430 L700 358', loop: 3, label: [708, 400, 'feedback to training data'] },
];

const LOOP_ICON = [ShieldAlert, Brain, Bot];

export default function ArchitectureFlow() {
  const [ref, visible] = useReveal<HTMLDivElement>(0.2);
  const reduced = useReducedMotion();

  return (
    <Section id="architecture" tone="dark" labelledBy="arch-title">
      <SectionHeader
        id="arch-title"
        eyebrow="01 · Architecture"
        title={<>Three loops,<br />sorted by speed</>}
        intro={<>Auto-stop does not sit at the end of the pipeline. Safety runs first, locally, in parallel with everything else.</>}
      />

      <div ref={ref} className="scroll-x -mx-4 rounded-2xl px-4 sm:mx-0 sm:px-0">
        <svg viewBox="0 0 1180 515" className="h-auto w-full min-w-[860px]" role="img" aria-labelledby="flow-desc">
          <desc id="flow-desc">{PROJECT.summary}</desc>
          <defs>
            <filter id="glow" x="-200%" y="-200%" width="500%" height="500%">
              <feGaussianBlur stdDeviation="3" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
            {([0, 1, 2, 3] as Loop[]).map(l => (
              <marker key={l} id={`arrow-${l}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                <path d="M0 0 L10 5 L0 10 z" fill={LOOP_COLOR[l]} />
              </marker>
            ))}
          </defs>

          {/* loop zones */}
          <rect x={604} y={40} width={570} height={102} rx={14} fill="#E31E24" fillOpacity={0.09} stroke="#E31E24" strokeOpacity={0.5} strokeDasharray="4 6" />
          <text x={616} y={58} fill="#FF6B70" fontSize={11} fontWeight={700} letterSpacing={1.5} fontFamily="JetBrains Mono, monospace">LOOP 1 · REFLEX · EDGE MCU · &lt; 50 ms · NO ML</text>
          <rect x={604} y={270} width={372} height={104} rx={14} fill="#F2A900" fillOpacity={0.08} stroke="#F2A900" strokeOpacity={0.45} strokeDasharray="4 6" />
          <text x={616} y={288} fill="#F2A900" fontSize={11} fontWeight={700} letterSpacing={1.5} fontFamily="JetBrains Mono, monospace">LOOP 2 · INTELLIGENCE · ML</text>
          <path d="M984 270 H1174 V504 H604 V412 H984 Z" fill="#5B8DEF" fillOpacity={0.08} stroke="#5B8DEF" strokeOpacity={0.45} strokeDasharray="4 6" strokeLinejoin="round" />
          <text x={994} y={288} fill="#8FB0F5" fontSize={11} fontWeight={700} letterSpacing={1.5} fontFamily="JetBrains Mono, monospace">LOOP 3 · AGENTIC</text>

          {/* parallel marker */}
          <text x={528} y={186} fill="#F6F4EF" fontSize={30} fontWeight={700} textAnchor="middle" fontFamily="Anton, sans-serif">‖</text>
          <text x={528} y={204} fill="#F6F4EF" fillOpacity={0.7} fontSize={10} textAnchor="middle" letterSpacing={1.2} fontFamily="JetBrains Mono, monospace">PARALLEL</text>

          {/* edges */}
          {EDGES.map((e, i) => (
            <g key={i}>
              <path
                d={e.d}
                pathLength={1}
                fill="none"
                stroke={LOOP_COLOR[e.loop]}
                strokeWidth={e.loop === 1 ? 2.5 : 1.75}
                markerEnd={`url(#arrow-${e.loop})`}
                style={{
                  strokeDasharray: 1,
                  strokeDashoffset: visible ? 0 : 1,
                  transition: `stroke-dashoffset 900ms var(--ease) ${i * 70}ms`,
                }}
              />
              {e.label && (
                <text x={e.label[0]} y={e.label[1]} fill="#8FB0F5" fontSize={10} fontFamily="JetBrains Mono, monospace">
                  {e.label[2]}
                </text>
              )}
              {visible && !reduced && (
                <circle r={e.loop === 1 ? 4.5 : 3.5} fill={e.loop === 0 ? '#F6F4EF' : LOOP_COLOR[e.loop]} filter="url(#glow)">
                  <animateMotion dur={e.loop === 1 ? '0.9s' : '2.6s'} repeatCount="indefinite" path={e.d} begin={`${(i % 4) * 0.35}s`} />
                </circle>
              )}
            </g>
          ))}

          {/* nodes */}
          {Object.entries(NODES).map(([k, n], i) => (
            <g
              key={k}
              style={{
                opacity: visible ? 1 : 0,
                transform: visible ? 'none' : 'translateY(10px)',
                transition: `opacity 650ms var(--ease) ${i * 60}ms, transform 650ms var(--ease) ${i * 60}ms`,
              }}
            >
              <rect x={n.x} y={n.y} width={W} height={H} rx={10} fill="#17171A" stroke={LOOP_COLOR[n.loop]} strokeWidth={n.loop === 1 ? 2 : 1.25} />
              <text x={n.x + W / 2} y={n.y + 25} textAnchor="middle" fill="#F6F4EF" fontSize={14} fontWeight={600} fontFamily="Inter, sans-serif">
                {n.title}
              </text>
              <text x={n.x + W / 2} y={n.y + 43} textAnchor="middle" fill="#F6F4EF" fillOpacity={0.62} fontSize={10.5} fontFamily="JetBrains Mono, monospace">
                {n.sub}
              </text>
            </g>
          ))}
        </svg>
      </div>
      <p className="mt-2 text-xs opacity-50 sm:hidden">Scroll the diagram sideways →</p>

      <Reveal className="mt-14 grid gap-4 md:grid-cols-3">
        {LOOPS.map((l, i) => {
          const Icon = LOOP_ICON[i];
          const color = LOOP_COLOR[(i + 1) as Loop];
          return (
            <article key={l.id} className="h-full rounded-2xl border border-white/10 bg-white/[0.03] p-6" style={{ borderTop: `3px solid ${color}` }}>
              <div className="mb-4 flex items-center justify-between">
                <span className="font-mono text-xs uppercase tracking-[0.18em] opacity-70">Loop {l.id}</span>
                <Icon aria-hidden className="h-5 w-5" style={{ color }} />
              </div>
              <h3 className="font-display text-3xl uppercase">{l.name}</h3>
              <p className="mt-1 font-mono text-2xl" style={{ color }}>{l.speed}</p>
              <dl className="mt-5 grid grid-cols-[auto,1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="opacity-55">Where</dt>
                <dd>{l.where}</dd>
                <dt className="opacity-55">AI</dt>
                <dd>{l.ai}</dd>
                <dt className="opacity-55">Human</dt>
                <dd>{l.human}</dd>
              </dl>
            </article>
          );
        })}
      </Reveal>

      <Reveal className="mt-8">
        <Callout tone="red" icon={<ShieldAlert aria-hidden className="h-5 w-5 text-[#E31E24]" />}>
          <p className="font-display text-2xl uppercase leading-tight tracking-tight sm:text-3xl">{PROJECT.parallelNote}</p>
          <p className="mt-2 opacity-75">
            Auto-stop does not sit at the end of the pipeline. If the network, a model or an agent fails, Loop 1 still stops the motor.
          </p>
        </Callout>
      </Reveal>
    </Section>
  );
}
