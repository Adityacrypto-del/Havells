import { useEffect, useState, type RefObject } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight } from 'lucide-react';
import StageCarousel from './StageCarousel';
import StatPanel from './StatPanel';
import ProgressRail from './ProgressRail';
import type { ArtKind } from './StageArt';
import type { ScrollProgress } from '../hooks/useScrollProgress';
import { useIsMobile } from '../hooks/useIsMobile';
import { useReducedMotion } from '../hooks/useReducedMotion';
import { PROJECT } from '../data/project';

export interface Stat {
  label: string;
  value: number;
  unit: string;
  prefix?: string;
}

export interface Stage {
  key: string;
  ghost: string;
  title: string;
  copy: string;
  bg: string;
  panel: string;
  art: ArtKind;
  stats: Stat[];
  /** Optional PNG override, e.g. '/stages/device.png'. Falls back to the inline SVG. */
  src?: string;
}

export const STAGES: Stage[] = [
  { key: 'device', ghost: 'BLDC', title: 'HAVELLS BLDC MIXER', copy: '800 W BLDC motor with lifetime motor warranty. We make it self-aware: it senses, diagnoses, explains and protects itself.', bg: '#E31E24', panel: '#EC4A4F', art: 'mixer', stats: [{ label: 'Motor', value: 800, unit: 'W' }, { label: 'Mains', value: 230, unit: 'V' }, { label: 'Safety loops', value: 3, unit: '' }] },
  { key: 'sense', ghost: 'SENSE', title: 'SENSE & VALIDATE', copy: 'Current, vibration, temperature, RPM and bus voltage, each checked for health before any model is allowed to trust it.', bg: '#1C1C1E', panel: '#2C2C2F', art: 'sensors', stats: [{ label: 'Signals', value: 8, unit: '' }, { label: 'Health checks', value: 9, unit: '' }, { label: 'Accel ODR', value: 3.2, unit: 'kHz' }] },
  { key: 'reflex', ghost: 'STOP', title: 'REFLEX: < 50 MS', copy: 'Deterministic, local, hardware-backed. No ML in the stop path. Never auto-restarts.', bg: '#F2A900', panel: '#F5BC33', art: 'shield', stats: [{ label: 'Reflex decision', value: 50, unit: 'ms', prefix: '<' }, { label: 'Rules', value: 11, unit: '' }, { label: 'Auto-restart', value: 0, unit: '' }] },
  { key: 'agents', ghost: 'AGENTS', title: 'AGENTIC DIAGNOSIS', copy: 'Anomaly detection, fault classification, a root-cause graph and a human-in-the-loop service workflow.', bg: '#0B3D91', panel: '#2F5FB3', art: 'graph', stats: [{ label: 'Agents', value: 10, unit: '' }, { label: 'Autonomy', value: 0, unit: 'to restart' }, { label: 'HITL gates', value: 1, unit: '' }] },
];

const N = STAGES.length;
const EASE = 'cubic-bezier(0.4,0,0.2,1)';
const HYSTERESIS = 0.04; // in stage units, avoids flicker at boundaries

// White text fails contrast on the amber stage, so it switches to near-black.
const fgFor = (s: Stage) => (s.bg === '#F2A900' ? '#111' : '#fff');

const GRAIN =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.08'/%3E%3C/svg%3E\")";

export default function Hero({ wrapperRef, scroll }: { wrapperRef: RefObject<HTMLDivElement>; scroll: ScrollProgress }) {
  const isMobile = useIsMobile();
  const reduced = useReducedMotion();
  const raw = scroll.progress * N;
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    setActiveIndex(prev => {
      const cand = Math.min(N - 1, Math.floor(raw));
      if (cand === prev) return prev;
      if (Math.abs(cand - prev) > 1) return cand;
      const boundary = Math.max(cand, prev);
      return Math.abs(raw - boundary) > HYSTERESIS ? cand : prev;
    });
  }, [raw]);

  useEffect(() => {
    STAGES.forEach(s => {
      if (s.src) new Image().src = s.src;
    });
  }, []);

  const stage = STAGES[activeIndex];
  const fg = fgFor(stage);
  const stageProgress = Math.min(1, Math.max(0, raw - activeIndex));

  const goTo = (i: number) => {
    const top = scroll.top + ((i + 0.15) / N) * scroll.span;
    window.scrollTo({ top, behavior: reduced ? 'auto' : 'smooth' });
  };
  const explore = () => document.getElementById('architecture')?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth' });
  const next = () => (activeIndex < N - 1 ? goTo(activeIndex + 1) : explore());
  const prev = () => activeIndex > 0 && goTo(activeIndex - 1);

  const arrowCls =
    'grid h-12 w-12 place-items-center rounded-full border-2 bg-transparent hover:scale-[1.08] hover:bg-white/[0.12] disabled:opacity-40 disabled:hover:scale-100 disabled:hover:bg-transparent sm:h-16 sm:w-16';

  return (
    <div ref={wrapperRef} className="relative" style={{ height: '400vh' }}>
      <section
        aria-label={`${PROJECT.title}: introduction`}
        className="sticky top-0 h-screen w-full overflow-hidden"
        style={{ backgroundColor: stage.bg, transition: `background-color 650ms ${EASE}`, fontFamily: 'Inter, system-ui, sans-serif' }}
      >
        <h1 className="sr-only">
          {PROJECT.title} for a {PROJECT.device}
        </h1>

        {/* ghost words */}
        <div aria-hidden className="pointer-events-none absolute inset-x-0 flex select-none justify-center" style={{ top: '18%', zIndex: 2 }}>
          <div className="grid">
            {STAGES.map((s, i) => (
              <span
                key={s.key}
                className="font-display text-center uppercase text-white"
                style={{
                  gridArea: '1 / 1',
                  fontSize: 'clamp(90px, 28vw, 380px)',
                  fontWeight: 900,
                  lineHeight: 1,
                  letterSpacing: '-0.02em',
                  whiteSpace: 'nowrap',
                  opacity: i === activeIndex ? 1 : 0,
                  transform: i === activeIndex ? 'translateY(0)' : 'translateY(24px)',
                  transition: `opacity 650ms ${EASE}, transform 650ms ${EASE}`,
                }}
              >
                {s.ghost}
              </span>
            ))}
          </div>
        </div>

        <StageCarousel stages={STAGES} activeIndex={activeIndex} stageProgress={stageProgress} isMobile={isMobile} reduced={reduced} fg={fg} />

        {/* grain */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{ zIndex: 50, opacity: 0.4, backgroundImage: GRAIN, backgroundSize: '200px 200px', backgroundRepeat: 'repeat' }}
        />

        <p
          className="absolute left-4 top-6 text-xs font-semibold uppercase tracking-[0.18em] opacity-90 sm:left-8"
          style={{ zIndex: 60, color: fg, transition: `color 650ms ${EASE}` }}
        >
          Havells × Predictive Safety
        </p>

        <StatPanel stats={stage.stats} activeIndex={activeIndex} reduced={reduced} isMobile={isMobile} fg={fg} />
        <ProgressRail labels={STAGES.map(s => s.title)} activeIndex={activeIndex} onSelect={goTo} fg={fg} />

        {/* bottom-left: title, copy, arrows */}
        <div
          className="absolute bottom-6 left-4 sm:bottom-20 sm:left-24"
          style={{ zIndex: 60, maxWidth: 320, color: fg, transition: `color 650ms ${EASE}` }}
        >
          <div className="grid" aria-live="polite">
            {STAGES.map((s, i) => {
              const on = i === activeIndex;
              return (
                <div
                  key={s.key}
                  aria-hidden={!on}
                  style={{
                    gridArea: '1 / 1',
                    alignSelf: 'end',
                    opacity: on ? 1 : 0,
                    transform: on ? 'translateY(0)' : 'translateY(12px)',
                    transition: `opacity 650ms ${EASE}, transform 650ms ${EASE}`,
                    pointerEvents: on ? 'auto' : 'none',
                  }}
                >
                  <h2 className="mb-2 text-base font-bold uppercase tracking-widest opacity-95 sm:mb-3 sm:text-[22px]">{s.title}</h2>
                  <p className="mb-4 hidden text-xs opacity-85 sm:mb-5 sm:block sm:text-sm" style={{ lineHeight: 1.6 }}>
                    {s.copy}
                  </p>
                </div>
              );
            })}
          </div>
          <div className="flex gap-3">
            <button
              type="button"
              aria-label="Previous stage"
              onClick={prev}
              disabled={activeIndex === 0}
              className={arrowCls}
              style={{ borderColor: fg, transition: 'transform 150ms, background-color 150ms' }}
            >
              <ArrowLeft size={26} strokeWidth={2.25} />
            </button>
            <button
              type="button"
              aria-label={activeIndex < N - 1 ? 'Next stage' : 'Explore the system'}
              onClick={next}
              className={arrowCls}
              style={{ borderColor: fg, transition: 'transform 150ms, background-color 150ms' }}
            >
              <ArrowRight size={26} strokeWidth={2.25} />
            </button>
          </div>
        </div>

        {/* bottom-right explore link */}
        <a
          href="#architecture"
          onClick={e => {
            e.preventDefault();
            explore();
          }}
          className="font-display absolute bottom-6 right-4 flex items-center gap-2 uppercase no-underline opacity-95 hover:opacity-100 sm:bottom-20 sm:right-10"
          style={{ zIndex: 60, color: fg, fontSize: 'clamp(20px, 4vw, 56px)', letterSpacing: '-0.02em', lineHeight: 1, transition: `opacity 200ms, color 650ms ${EASE}` }}
        >
          <span className="hidden sm:inline">Explore the system</span>
          <span className="sm:hidden">Explore</span>
          <ArrowDown className="h-5 w-5 sm:h-8 sm:w-8" strokeWidth={2.25} />
        </a>
      </section>
    </div>
  );
}
