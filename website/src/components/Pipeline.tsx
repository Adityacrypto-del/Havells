import { ShieldCheck } from 'lucide-react';
import { FAIL_SAFE, PIPELINE } from '../data/project';
import { useReveal } from '../hooks/useReveal';
import DefenceRings from './DefenceRings';
import Reveal from './Reveal';
import { Section, SectionHeader } from './ui';

function Step({ text, index, last }: { text: string; index: number; last: boolean }) {
  const [ref, visible] = useReveal<HTMLLIElement>(0.6);
  const [title, ...rest] = text.split(': ');
  return (
    <li ref={ref} className="relative flex gap-5 pb-8 last:pb-0">
      {!last && (
        <span
          aria-hidden
          className="absolute left-[15px] top-8 h-[calc(100%-2rem)] w-0.5 origin-top bg-[#E31E24]"
          style={{ transform: visible ? 'scaleY(1)' : 'scaleY(0)', transition: 'transform 700ms var(--ease) 150ms' }}
        />
      )}
      <span
        className="relative z-10 grid h-8 w-8 shrink-0 place-items-center rounded-full border-2 border-[#E31E24] font-mono text-xs font-semibold"
        style={{
          background: visible ? '#E31E24' : '#F6F4EF',
          color: visible ? '#fff' : '#E31E24',
          transition: 'background-color 400ms var(--ease), color 400ms var(--ease)',
        }}
      >
        {index + 1}
      </span>
      <div style={{ opacity: visible ? 1 : 0.35, transition: 'opacity 500ms var(--ease)' }}>
        <h3 className="font-semibold">{title}</h3>
        <p className="mt-1 text-sm leading-relaxed opacity-75">{rest.join(': ')}</p>
      </div>
    </li>
  );
}

export default function Pipeline() {
  return (
    <Section id="pipeline" tone="light" labelledBy="pipe-title">
      <SectionHeader
        id="pipe-title"
        eyebrow="10 · Data pipeline & fail-safe"
        title={<>Features always.<br />Waveforms when it matters.</>}
      />
      <div className="grid gap-14 lg:grid-cols-2">
        <ol>
          {PIPELINE.map((p, i) => (
            <Step key={p} text={p} index={i} last={i === PIPELINE.length - 1} />
          ))}
        </ol>
        <div>
          <DefenceRings />
          <Reveal className="mt-8 flex flex-col gap-3">
            {FAIL_SAFE.map(f => (
              <p key={f} className="flex gap-3 text-sm leading-relaxed">
                <ShieldCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[#16A34A]" />
                {f}
              </p>
            ))}
          </Reveal>
        </div>
      </div>
    </Section>
  );
}
