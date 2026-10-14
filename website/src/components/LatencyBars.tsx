import { LATENCY } from '../data/project';
import { useReveal } from '../hooks/useReveal';
import { Section, SectionHeader } from './ui';

const MIN = Math.log10(10);
const MAX = Math.log10(60000);
const frac = (ms: number) => (Math.log10(ms) - MIN) / (MAX - MIN);
const TICKS: [number, string][] = [
  [10, '10 ms'],
  [100, '100 ms'],
  [1000, '1 s'],
  [10000, '10 s'],
  [60000, '1 min'],
];
// colour by loop: reflex (edge) red, intelligence amber, agentic blue
const COLOR = ['#E31E24', '#E31E24', '#F2A900', '#F2A900', '#F2A900', '#5B8DEF', '#5B8DEF', '#5B8DEF'];

export default function LatencyBars() {
  const [ref, visible] = useReveal<HTMLDivElement>(0.25);
  return (
    <Section id="latency" tone="dark" labelledBy="lat-title">
      <SectionHeader
        id="lat-title"
        eyebrow="09 · Latency budget"
        title={<>Instant stop.<br />Patient diagnosis.</>}
        intro={<>The stop is instant and local, the diagnosis is near-real-time, the human decision is asynchronous. Bars use a log scale.</>}
      />
      <div ref={ref} className="flex flex-col gap-4">
        {LATENCY.map(([step, label, ms], i) => (
          <div key={step} className="grid gap-1.5 sm:grid-cols-[260px,1fr] sm:items-center sm:gap-6">
            <div className="flex items-baseline justify-between gap-3 sm:block">
              <p className="text-sm font-medium">{step}</p>
              <p className="font-mono text-xs opacity-70 sm:mt-0.5">{label}</p>
            </div>
            <div className="relative h-3 rounded-full bg-white/[0.06]">
              <div
                className="absolute inset-y-0 left-0 origin-left rounded-full"
                style={{
                  width: `${Math.max(3, frac(ms) * 100)}%`,
                  background: COLOR[i],
                  transform: visible ? 'scaleX(1)' : 'scaleX(0)',
                  transition: `transform 900ms var(--ease) ${i * 90}ms`,
                }}
              />
            </div>
          </div>
        ))}
        <div className="grid sm:grid-cols-[260px,1fr] sm:gap-6">
          <span className="hidden sm:block" />
          <div className="relative h-5 font-mono text-[10px] opacity-55" aria-hidden>
            {TICKS.map(([ms, l]) => (
              <span key={ms} className="absolute top-0 -translate-x-1/2 whitespace-nowrap first:translate-x-0 last:-translate-x-full" style={{ left: `${frac(ms) * 100}%` }}>
                {l}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-8 flex flex-wrap gap-4 text-xs">
        {[
          ['#E31E24', 'Loop 1 · reflex'],
          ['#F2A900', 'Loop 2 · intelligence'],
          ['#5B8DEF', 'Loop 3 · agentic'],
        ].map(([c, l]) => (
          <span key={l} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: c }} /> {l}
          </span>
        ))}
      </div>
    </Section>
  );
}
