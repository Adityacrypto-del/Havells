import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { ASSUMPTIONS, PROJECT, REFERENCE_MODELS } from '../data/project';
import Reveal from './Reveal';
import { CalibrateBadge, Callout, Section, SectionHeader } from './ui';

export default function ReferenceModels() {
  return (
    <Section id="reference" tone="light" labelledBy="ref-title">
      <SectionHeader
        id="ref-title"
        eyebrow="02 · Reference & assumptions"
        title={<>What we know,<br />what we assume</>}
        intro="The design targets publicly listed Havells mixer grinders. Everything the listings do not state is an assumption to verify on the actual unit."
      />

      <Reveal>
        <Callout tone="amber" icon={<AlertTriangle aria-hidden className="h-5 w-5 text-[#7A5500]" />}>
          <p className="font-semibold">Important note on numbers</p>
          <p className="mt-1 opacity-80">{PROJECT.numbersDisclaimer}</p>
        </Callout>
      </Reveal>

      <Reveal className="mt-10 grid gap-4 md:grid-cols-3">
        {REFERENCE_MODELS.map(m => (
          <article key={m.model} className="h-full rounded-2xl border border-black/10 bg-white p-6 shadow-[0_1px_0_rgba(0,0,0,0.04)]">
            <p className="font-mono text-xs uppercase tracking-[0.16em] text-[#B3171C]">{m.motor}</p>
            <h3 className="mt-2 text-lg font-semibold leading-snug">{m.model}</h3>
            <p className="mt-3 text-sm leading-relaxed opacity-70">{m.notes}</p>
          </article>
        ))}
      </Reveal>
      <p className="mt-3 text-xs opacity-60">Sources: havells.com product pages (Grace Plus BLDC 800 W, Craft Mixer Grinder) and a Croma listing for Hydro Plus.</p>

      <h3 className="mt-14 text-sm font-semibold uppercase tracking-[0.18em] opacity-70">Working assumptions · verify on the actual unit</h3>
      <Reveal className="mt-4 grid gap-3">
        {ASSUMPTIONS.map(a => (
          <div key={a} className="flex flex-wrap items-start gap-3 rounded-xl border border-black/10 bg-white px-4 py-3.5">
            <CheckCircle2 aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-[#16A34A]" />
            <p className="min-w-0 flex-1 text-sm leading-relaxed sm:text-[15px]">{a}</p>
            <CalibrateBadge label={a.includes('🔧') ? 'calibrate' : 'verify'} />
          </div>
        ))}
      </Reveal>
    </Section>
  );
}
