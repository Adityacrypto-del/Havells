import { Hand, RotateCcw, Waves } from 'lucide-react';
import { LOOP1_DESIGN_RULES, REFLEX_RULES } from '../data/project';
import Reveal from './Reveal';
import { CalibrateBadge, Section, SectionHeader } from './ui';

const RULE_ICONS = [Waves, Hand, RotateCcw];

export default function ReflexTable() {
  return (
    <Section id="reflex" tone="dark" labelledBy="reflex-title">
      <SectionHeader
        id="reflex-title"
        eyebrow="05 · Loop 1 · Reflex"
        title={<>Eleven rules.<br />Zero machine learning.</>}
        intro="Deterministic limits on the motor MCU, backed by a hardware comparator. Every threshold is a starting value."
      />

      <Reveal>
        <div className="scroll-x rounded-2xl border border-white/10">
          <table className="w-full min-w-[760px] text-left text-sm">
            <caption className="sr-only">Reflex-loop limits</caption>
            <thead className="bg-white/[0.05] text-xs uppercase tracking-wider">
              <tr>
                <th scope="col" className="px-4 py-3 font-semibold">Condition</th>
                <th scope="col" className="px-4 py-3 font-semibold">Starting rule</th>
                <th scope="col" className="px-4 py-3 font-semibold">Action</th>
                <th scope="col" className="px-4 py-3"><span className="sr-only">Calibration</span></th>
              </tr>
            </thead>
            <tbody>
              {REFLEX_RULES.map(r => (
                <tr key={r.cond} className="border-t border-white/10 transition-colors hover:bg-white/[0.03]">
                  <th scope="row" className="px-4 py-3 font-semibold">{r.cond}</th>
                  <td className="px-4 py-3 font-mono text-xs text-[#F5C542]">{r.rule}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${r.action.startsWith('Stop') || r.action.includes('shutdown') ? 'bg-[#E31E24]/20 text-[#FF8A8E]' : 'bg-white/10'}`}>
                      {r.action}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <CalibrateBadge />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Reveal>

      <Reveal className="mt-8 grid gap-4 md:grid-cols-3">
        {LOOP1_DESIGN_RULES.map((rule, i) => {
          const Icon = RULE_ICONS[i];
          return (
            <div key={rule} className="h-full rounded-2xl border border-[#E31E24]/40 bg-gradient-to-b from-[#E31E24]/15 to-transparent p-6">
              <Icon aria-hidden className="h-6 w-6 text-[#FF5A5F]" />
              <p className="mt-4 text-base font-medium leading-snug">{rule}</p>
            </div>
          );
        })}
      </Reveal>
    </Section>
  );
}
