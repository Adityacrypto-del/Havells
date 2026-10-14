import { Beaker, Presentation } from 'lucide-react';
import { BUILD_PLAN, DEMO_TIP, TRAINING_DATA_TIP } from '../data/project';
import { useReveal } from '../hooks/useReveal';
import Reveal from './Reveal';
import { Section, SectionHeader } from './ui';

export default function Roadmap() {
  const [ref, visible] = useReveal<HTMLDivElement>(0.2);
  return (
    <Section id="roadmap" tone="dark" labelledBy="road-title">
      <SectionHeader id="road-title" eyebrow="11 · Roadmap" title={<>Six phases,<br />safety first</>} intro="Each phase leaves something that works on its own. Phase 1 alone gives a motor that stops on jam and overheat." />

      <div ref={ref} className="relative">
        {/* scroll-drawn line: vertical on mobile, horizontal on desktop */}
        <span
          aria-hidden
          className="absolute bottom-0 left-[15px] top-0 w-0.5 origin-top bg-[#E31E24] lg:hidden"
          style={{ transform: visible ? 'scaleY(1)' : 'scaleY(0)', transition: 'transform 1400ms var(--ease)' }}
        />
        <span
          aria-hidden
          className="absolute left-0 right-0 top-[15px] hidden h-0.5 origin-left bg-[#E31E24] lg:block"
          style={{ transform: visible ? 'scaleX(1)' : 'scaleX(0)', transition: 'transform 1400ms var(--ease)' }}
        />
        <ol className="grid gap-8 lg:grid-cols-6 lg:gap-5">
          {BUILD_PLAN.map(([n, what, outcome], i) => (
            <li
              key={n}
              className="relative flex gap-5 lg:flex-col lg:gap-4"
              style={{
                opacity: visible ? 1 : 0,
                transform: visible ? 'none' : 'translateY(24px)',
                transition: `opacity 650ms var(--ease) ${200 + i * 140}ms, transform 650ms var(--ease) ${200 + i * 140}ms`,
              }}
            >
              <span className={`relative z-10 grid h-8 w-8 shrink-0 place-items-center rounded-full font-mono text-xs font-semibold ${i === 0 ? 'bg-[#E31E24] text-white' : 'border-2 border-[#E31E24] bg-[#0E0E10]'}`}>
                {n}
              </span>
              <div>
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[#FF6B70]">Phase {n}{i === 0 && ' · start here'}</p>
                <h3 className="mt-1 text-sm font-semibold leading-snug">{what}</h3>
                <p className="mt-2 text-xs leading-relaxed opacity-65">→ {outcome}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>

      <Reveal className="mt-14 grid gap-4 md:grid-cols-2">
        <div className="h-full rounded-2xl border border-white/10 bg-white/[0.03] p-6">
          <Beaker aria-hidden className="h-6 w-6 text-[#F2A900]" />
          <h3 className="mt-3 font-semibold">Training data tip</h3>
          <p className="mt-2 text-sm leading-relaxed opacity-80">{TRAINING_DATA_TIP}</p>
        </div>
        <div className="h-full rounded-2xl border border-white/10 bg-white/[0.03] p-6">
          <Presentation aria-hidden className="h-6 w-6 text-[#F2A900]" />
          <h3 className="mt-3 font-semibold">Demo tip</h3>
          <p className="mt-2 text-sm leading-relaxed opacity-80">{DEMO_TIP}</p>
        </div>
      </Reveal>
    </Section>
  );
}
