import { Activity, AlertTriangle, Gauge, Info, Lock, Plug, Thermometer, Timer, Vibrate, Zap, type LucideIcon } from 'lucide-react';
import { SENSORS } from '../data/project';
import Reveal from './Reveal';
import HealthChecks from './HealthChecks';
import { Callout, Section, SectionHeader } from './ui';

const ICONS: Record<string, LucideIcon> = { Activity, Vibrate, Thermometer, Gauge, Zap, Plug, Lock, Timer };

export default function SensorGrid() {
  return (
    <Section id="sensors" tone="dark" labelledBy="sensors-title">
      <SectionHeader
        id="sensors-title"
        eyebrow="03 · Sensors"
        title={<>Eight signals,<br />each with a job</>}
        intro="Hover or focus a card with an ⓘ to read its limitation."
      />

      <Reveal className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {SENSORS.map(s => {
          const Icon = ICONS[s.icon] ?? Activity;
          const hasNote = s.note.length > 0;
          return (
            <article
              key={s.name}
              tabIndex={hasNote ? 0 : undefined}
              aria-label={hasNote ? `${s.name}. ${s.use}. ${s.spec}. Note: ${s.note}` : undefined}
              className="group relative h-full min-h-[220px] overflow-hidden rounded-2xl border border-white/10 bg-white/[0.03] p-5 outline-none transition-colors duration-300 hover:border-white/25 focus-visible:border-[#F2A900]"
            >
              <div className="flex items-start justify-between">
                <span className="grid h-11 w-11 place-items-center rounded-xl bg-[#E31E24]/15 text-[#FF5A5F]">
                  <Icon aria-hidden className="h-5 w-5" />
                </span>
                {hasNote && <Info aria-hidden className="h-4 w-4 opacity-60" />}
              </div>
              <h3 className="mt-4 text-base font-semibold">{s.name}</h3>
              <p className="mt-1.5 text-sm leading-relaxed opacity-70">{s.use}</p>
              <p className="mt-3 font-mono text-[11px] leading-relaxed text-[#F5C542]">{s.spec}</p>

              {hasNote && (
                <div
                  aria-hidden
                  className="absolute inset-0 flex translate-y-3 flex-col justify-end bg-[#1A1A1D]/95 p-5 opacity-0 transition-[opacity,transform] duration-300 ease-stage group-hover:translate-y-0 group-hover:opacity-100 group-focus:translate-y-0 group-focus:opacity-100"
                >
                  <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.18em] text-[#F2A900]">Limitation</p>
                  <p className="text-[13px] leading-relaxed">{s.note}</p>
                </div>
              )}
            </article>
          );
        })}
      </Reveal>

      <Reveal className="mt-8">
        <Callout tone="amber" icon={<AlertTriangle aria-hidden className="h-5 w-5 text-[#F2A900]" />}>
          <p className="font-semibold text-[#F5C542]">Limitation of a single phase-current sensor</p>
          <p className="mt-1 opacity-85">
            It catches overload, stall, jams and spectral signatures, but it <strong>cannot reliably detect phase imbalance</strong> or single-phase loss.
            Compensate with (a) a <strong>DC-bus current shunt</strong>, also needed for overcurrent protection, and (b) the controller's own phase-fault
            flags. A second phase sensor makes imbalance detection possible.
          </p>
        </Callout>
      </Reveal>

      <HealthChecks />
    </Section>
  );
}
