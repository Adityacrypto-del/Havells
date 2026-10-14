import type { CSSProperties } from 'react';
import { SEVERITY } from '../data/project';
import Reveal from './Reveal';
import { Callout, Section, SectionHeader } from './ui';

const COLORS = ['#22C55E', '#F2A900', '#F97316', '#E31E24'];
const INK = ['#06210F', '#111', '#111', '#fff'];

export default function SeverityStairs() {
  return (
    <Section id="severity" tone="light" labelledBy="sev-title">
      <SectionHeader
        id="sev-title"
        eyebrow="08 · Severity routing & HITL"
        title={<>Escalate only<br />as far as needed</>}
        intro="Severity decides the route: log, recommend, escalate. A service engineer can approve, edit, reject or request more data, and the outcome goes back into the training data."
      />
      <Reveal className="grid gap-3 sm:grid-cols-4 sm:items-end" stagger={120}>
        {SEVERITY.map((s, i) => (
          <div key={s.level} className="sm:mt-[var(--rise)]" style={{ '--rise': `${(3 - i) * 56}px` } as CSSProperties}>
            <div className="overflow-hidden rounded-2xl border border-black/10 bg-white">
              <div className="flex items-center justify-between px-4 py-3" style={{ background: COLORS[i], color: INK[i] }}>
                <span className="font-display text-2xl uppercase">{s.level}</span>
                <span className="font-mono text-xs">{i + 1}/4</span>
              </div>
              <dl className="flex flex-col gap-2 p-4 text-sm">
                <dt className="text-[11px] font-semibold uppercase tracking-wider opacity-55">Trigger</dt>
                <dd className="-mt-1">{s.trigger}</dd>
                <dt className="text-[11px] font-semibold uppercase tracking-wider opacity-55">System</dt>
                <dd className="-mt-1">{s.action}</dd>
                <dt className="text-[11px] font-semibold uppercase tracking-wider opacity-55">Human</dt>
                <dd className="-mt-1">{s.human}</dd>
              </dl>
            </div>
          </div>
        ))}
      </Reveal>
      <Reveal className="mt-10">
        <Callout tone="red">
          <p className="font-semibold">Autonomy rule</p>
          <p className="mt-1 opacity-80">
            The system acts alone only in the safe direction (stopping). Restarting, changing limits or updating software always needs a human.
          </p>
        </Callout>
      </Reveal>
    </Section>
  );
}
