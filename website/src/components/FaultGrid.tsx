import { DEVELOPING_FAULTS } from '../data/project';
import Reveal from './Reveal';
import { Section, SectionHeader } from './ui';

export default function FaultGrid() {
  return (
    <Section id="faults" tone="light" labelledBy="faults-title">
      <SectionHeader
        id="faults-title"
        eyebrow="06 · Loop 2 · Intelligence"
        title={<>Faults that are<br />still developing</>}
        intro="Softer signals, not emergencies. These are what the ML loop watches so service can act before Loop 1 ever has to."
      />
      <Reveal className="grid gap-px overflow-hidden rounded-2xl border border-black/10 bg-black/10 md:grid-cols-2" stagger={50}>
        {DEVELOPING_FAULTS.map(([fault, sig], i) => (
          <div key={fault} className="flex h-full gap-4 bg-[#F6F4EF] p-5 sm:p-6">
            <span className="font-mono text-xs text-[#B3171C]">{String(i + 1).padStart(2, '0')}</span>
            <div>
              <h3 className="font-semibold">{fault}</h3>
              <p className="mt-1 text-sm leading-relaxed opacity-70">{sig}</p>
            </div>
          </div>
        ))}
      </Reveal>
    </Section>
  );
}
