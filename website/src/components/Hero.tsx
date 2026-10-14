import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import StageCarousel from './StageCarousel';
import StatPanel from './StatPanel';
import { useIsMobile } from '../hooks/useIsMobile';
import { useReducedMotion } from '../hooks/useReducedMotion';
import { href, type RoutePath } from '../hooks/useRoute';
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
  src: string;
  alt: string;
  stats: Stat[];
  cta: { label: string; to: RoutePath };
}

export const STAGES: Stage[] = [
  { key: 'device', ghost: 'BLDC', title: 'HAVELLS BLDC MIXER', copy: '800 W BLDC motor with lifetime motor warranty. We make it self-aware: it senses, diagnoses, explains and protects itself.', bg: '#E31E24', src: '/stages/device.png', alt: 'Mixer grinder illustration', stats: [{ label: 'Motor', value: 800, unit: 'W' }, { label: 'Mains', value: 230, unit: 'V' }, { label: 'Safety loops', value: 3, unit: '' }], cta: { label: 'See the architecture', to: '/architecture' } },
  { key: 'sense', ghost: 'SENSE', title: 'SENSE & VALIDATE', copy: 'Current, vibration, temperature, RPM and bus voltage, each checked for health before any model is allowed to trust it.', bg: '#1C1C1E', src: '/stages/sense.png', alt: 'Sensor chip illustration', stats: [{ label: 'Signals', value: 8, unit: '' }, { label: 'Health checks', value: 9, unit: '' }, { label: 'Accel ODR', value: 3.2, unit: 'kHz' }], cta: { label: 'Explore the sensors', to: '/sensors' } },
  { key: 'reflex', ghost: 'STOP', title: 'REFLEX: < 50 MS', copy: 'Deterministic, local, hardware-backed. No ML in the stop path. Never auto-restarts.', bg: '#F2A900', src: '/stages/reflex.png', alt: 'Warning sign illustration', stats: [{ label: 'Reflex decision', value: 50, unit: 'ms', prefix: '<' }, { label: 'Rules', value: 11, unit: '' }, { label: 'Auto-restart', value: 0, unit: '' }], cta: { label: 'Trigger a jar jam', to: '/simulator' } },
  { key: 'agents', ghost: 'AGENTS', title: 'AGENTIC DIAGNOSIS', copy: 'Anomaly detection, fault classification, a root-cause graph and a human-in-the-loop service workflow.', bg: '#0B3D91', src: '/stages/agents.png', alt: 'Robot agent illustration', stats: [{ label: 'Agents', value: 10, unit: '' }, { label: 'Autonomy', value: 0, unit: 'to restart' }, { label: 'HITL gates', value: 1, unit: '' }], cta: { label: 'Meet the agents', to: '/agents' } },
];

const N = STAGES.length;
const EASE = 'cubic-bezier(0.4,0,0.2,1)';
const SWIPE_PX = 50;

// White text fails contrast on the amber stage, so it switches to near-black.
const fgFor = (s: Stage) => (s.bg === '#F2A900' ? '#111' : '#fff');

const GRAIN =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.08'/%3E%3C/svg%3E\")";

export default function Hero() {
  const isMobile = useIsMobile();
  const reduced = useReducedMotion();
  const [activeIndex, setActiveIndex] = useState(0);
  const touchX = useRef<number | null>(null);

  const go = (delta: number) => setActiveIndex(i => (i + delta + N) % N);

  // keyboard: ← / → anywhere on the home page, unless the user is typing
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === 'ArrowRight') go(1);
      if (e.key === 'ArrowLeft') go(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const stage = STAGES[activeIndex];
  const fg = fgFor(stage);

  const arrowCls =
    'absolute top-1/2 grid h-12 w-12 -translate-y-1/2 place-items-center rounded-full border-2 bg-black/0 backdrop-blur-sm hover:scale-[1.08] hover:bg-white/[0.15] sm:h-16 sm:w-16';

  return (
    <section
      aria-roledescription="carousel"
      aria-label={`${PROJECT.title}: overview`}
      className="relative w-full overflow-hidden"
      style={{ height: 'calc(100svh - 56px)', minHeight: 560, backgroundColor: stage.bg, transition: `background-color 650ms ${EASE}` }}
      onTouchStart={e => (touchX.current = e.touches[0].clientX)}
      onTouchEnd={e => {
        if (touchX.current === null) return;
        const dx = e.changedTouches[0].clientX - touchX.current;
        if (Math.abs(dx) > SWIPE_PX) go(dx < 0 ? 1 : -1);
        touchX.current = null;
      }}
    >
      <h1 className="sr-only">
        {PROJECT.title} for a {PROJECT.device}
      </h1>

      {/* ghost words */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 flex select-none justify-center" style={{ top: isMobile ? '27%' : '8%', zIndex: 2 }}>
        <div className="grid">
          {STAGES.map((s, i) => (
            <span
              key={s.key}
              className="font-display text-center uppercase text-white"
              style={{
                gridArea: '1 / 1',
                fontSize: 'clamp(90px, 26vw, 360px)',
                lineHeight: 1,
                letterSpacing: '-0.02em',
                whiteSpace: 'nowrap',
                opacity: i === activeIndex ? (s.bg === '#F2A900' ? 0.55 : 0.9) : 0,
                transform: i === activeIndex ? 'translateY(0)' : 'translateY(24px)',
                transition: `opacity 650ms ${EASE}, transform 650ms ${EASE}`,
              }}
            >
              {s.ghost}
            </span>
          ))}
        </div>
      </div>

      <StageCarousel stages={STAGES} activeIndex={activeIndex} isMobile={isMobile} />

      {/* grain */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{ zIndex: 50, opacity: 0.4, backgroundImage: GRAIN, backgroundSize: '200px 200px', backgroundRepeat: 'repeat' }}
      />

      <p
        className="absolute left-4 top-5 flex items-center gap-3 text-xs font-semibold uppercase tracking-[0.18em] opacity-90 sm:left-8"
        style={{ zIndex: 60, color: fg, transition: `color 650ms ${EASE}` }}
      >
        <span className="font-mono">
          {String(activeIndex + 1).padStart(2, '0')} / {String(N).padStart(2, '0')}
        </span>
        <span aria-hidden className="hidden h-px w-8 bg-current opacity-60 sm:block" />
        <span className="hidden sm:inline">Predictive safety for BLDC mixers</span>
      </p>

      {/* left / right arrows */}
      <button type="button" aria-label="Previous stage" onClick={() => go(-1)} className={`${arrowCls} left-3 sm:left-8`} style={{ zIndex: 60, color: fg, borderColor: fg, transition: 'transform 150ms, background-color 150ms, color 650ms, border-color 650ms' }}>
        <ArrowLeft size={26} strokeWidth={2.25} />
      </button>
      <button type="button" aria-label="Next stage" onClick={() => go(1)} className={`${arrowCls} right-3 sm:right-8`} style={{ zIndex: 60, color: fg, borderColor: fg, transition: 'transform 150ms, background-color 150ms, color 650ms, border-color 650ms' }}>
        <ArrowRight size={26} strokeWidth={2.25} />
      </button>

      {/* bottom-left: title, copy, page link */}
      <div className="absolute bottom-16 left-4 right-4 sm:bottom-10 sm:left-8 sm:right-auto sm:max-w-[360px]" style={{ zIndex: 60, color: fg, transition: `color 650ms ${EASE}` }}>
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
                  transform: on ? 'translateX(0)' : `translateX(${i < activeIndex ? -16 : 16}px)`,
                  transition: `opacity 650ms ${EASE}, transform 650ms ${EASE}`,
                  pointerEvents: on ? 'auto' : 'none',
                  visibility: on ? 'visible' : 'hidden',
                }}
              >
                <h2 className="mb-2 text-base font-bold uppercase tracking-widest sm:mb-3 sm:text-[22px]">{s.title}</h2>
                <p className="mb-4 hidden text-sm opacity-90 sm:block" style={{ lineHeight: 1.6 }}>
                  {s.copy}
                </p>
                <a
                  href={href(s.cta.to)}
                  className="inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition-transform duration-150 hover:scale-[1.04]"
                  style={{ background: fg, color: s.bg === '#F2A900' ? '#F2A900' : s.bg }}
                  tabIndex={on ? 0 : -1}
                >
                  {s.cta.label} <ArrowRight className="h-4 w-4" />
                </a>
              </div>
            );
          })}
        </div>
      </div>

      <StatPanel
        stats={stage.stats}
        activeIndex={activeIndex}
        reduced={reduced}
        fg={fg}
        className="absolute left-4 right-4 top-12 sm:bottom-10 sm:left-auto sm:right-8 sm:top-auto sm:w-[400px]"
      />

      {/* stage dots */}
      <div role="tablist" aria-label="Stages" className="absolute bottom-5 left-1/2 flex -translate-x-1/2 gap-2" style={{ zIndex: 60 }}>
        {STAGES.map((s, i) => {
          const on = i === activeIndex;
          return (
            <button
              key={s.key}
              type="button"
              role="tab"
              aria-selected={on}
              aria-label={`Stage ${i + 1}: ${s.title}`}
              onClick={() => setActiveIndex(i)}
              className="grid h-6 place-items-center"
              style={{ width: on ? 36 : 20, transition: `width 300ms ${EASE}` }}
            >
              <span className="block h-1.5 w-full rounded-full" style={{ background: fg, opacity: on ? 1 : 0.4, transition: `opacity 300ms ${EASE}` }} />
            </button>
          );
        })}
      </div>
    </section>
  );
}
