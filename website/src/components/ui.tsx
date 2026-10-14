import type { ReactNode } from 'react';
import { Wrench } from 'lucide-react';

export type Tone = 'dark' | 'light';

export function CalibrateBadge({ label = 'calibrate', className = '' }: { label?: string; className?: string }) {
  return (
    <span
      title="Starting value. Calibrate on a healthy motor before trusting it."
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[#F2A900]/60 bg-[#F2A900]/15 px-2 py-0.5 align-middle font-mono text-[10px] font-medium uppercase tracking-wider text-[#7A5500] dark-badge ${className}`}
    >
      <Wrench aria-hidden className="h-3 w-3" strokeWidth={2.25} />
      <span>🔧 {label}</span>
    </span>
  );
}

export function SimBadge({ className = '' }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border border-current px-2.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em] ${className}`}>
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />
      Simulation, not real device data
    </span>
  );
}

export function Section({
  id,
  tone,
  children,
  className = '',
  labelledBy,
}: {
  id?: string;
  tone: Tone;
  children: ReactNode;
  className?: string;
  labelledBy?: string;
}) {
  const toneCls = tone === 'dark' ? 'bg-[#0E0E10] text-[#F6F4EF] tone-dark' : 'bg-[#F6F4EF] text-[#0E0E10] tone-light';
  return (
    <section id={id} aria-labelledby={labelledBy} className={`scroll-mt-14 px-4 py-20 sm:px-8 sm:py-28 ${toneCls} ${className}`}>
      <div className="mx-auto w-full max-w-6xl">{children}</div>
    </section>
  );
}

export function SectionHeader({
  id,
  eyebrow,
  title,
  intro,
}: {
  id: string;
  eyebrow: string;
  title: ReactNode;
  intro?: ReactNode;
}) {
  return (
    <header className="mb-10 max-w-3xl sm:mb-14">
      <p className="mb-3 font-mono text-xs font-medium uppercase tracking-[0.2em] text-[#E31E24]">{eyebrow}</p>
      <h2 id={id} className="font-display text-4xl uppercase leading-[0.95] tracking-[-0.01em] sm:text-6xl">
        {title}
      </h2>
      {intro && <p className="mt-5 text-base leading-relaxed opacity-75 sm:text-lg">{intro}</p>}
    </header>
  );
}

export function Callout({
  tone = 'amber',
  icon,
  children,
  className = '',
}: {
  tone?: 'amber' | 'red' | 'green' | 'neutral';
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const map = {
    amber: 'border-[#F2A900] bg-[#F2A900]/12',
    red: 'border-[#E31E24] bg-[#E31E24]/10',
    green: 'border-[#22C55E] bg-[#22C55E]/10',
    neutral: 'border-current/30 bg-current/5',
  } as const;
  return (
    <div className={`flex gap-3 rounded-xl border-l-4 px-4 py-4 sm:px-5 ${map[tone]} ${className}`}>
      {icon && <div className="mt-0.5 shrink-0">{icon}</div>}
      <div className="text-sm leading-relaxed sm:text-[15px]">{children}</div>
    </div>
  );
}
