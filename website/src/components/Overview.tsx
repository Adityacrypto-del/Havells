import { ArrowRight, Bot, Database, FlaskConical, Radio, type LucideIcon } from 'lucide-react';
import { PROJECT } from '../data/project';
import { href, type RoutePath } from '../hooks/useRoute';
import Reveal from './Reveal';
import { Section, SectionHeader } from './ui';

const CARDS: { to: RoutePath; title: string; text: string; icon: LucideIcon; accent: string }[] = [
  { to: '/ops', title: 'Agent Ops', text: 'Run the LangGraph agents on live faults: planner reasoning, dependency graphs, root cause, human review. Service team login.', icon: Bot, accent: '#5B8DEF' },
  { to: '/live', title: 'Live data', text: 'Virtual motors running now: mostly healthy, sometimes faulting or crashing. Plus recorded runs from the dataset.', icon: Radio, accent: '#86EFAC' },
  { to: '/simulator', title: 'Live simulator', text: 'Jam the jar, block the vents or wear a bearing and watch the system respond.', icon: FlaskConical, accent: '#22C55E' },
  { to: '/database', title: 'Database', text: 'Where the SQLite files are, every stored fault event with the seconds around it, and every table.', icon: Database, accent: '#8FB0F5' },
];

export default function Overview() {
  return (
    <Section tone="dark" labelledBy="overview-title">
      <SectionHeader id="overview-title" eyebrow="Start here" title={<>Explore<br />the system</>} intro={PROJECT.summary} />
      <Reveal className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" stagger={60}>
        {CARDS.map(c => {
          const Icon = c.icon;
          return (
            <a
              key={c.to}
              href={href(c.to)}
              className="group flex h-full flex-col rounded-2xl border border-white/10 bg-white/[0.03] p-6 transition-[transform,border-color] duration-300 hover:-translate-y-1 hover:border-white/30"
            >
              <span className="grid h-11 w-11 place-items-center rounded-xl" style={{ background: `${c.accent}26`, color: c.accent }}>
                <Icon aria-hidden className="h-5 w-5" />
              </span>
              <h3 className="mt-5 font-display text-2xl uppercase">{c.title}</h3>
              <p className="mt-2 flex-1 text-sm leading-relaxed opacity-70">{c.text}</p>
              <span className="mt-5 inline-flex items-center gap-2 text-sm font-semibold" style={{ color: c.accent }}>
                Open <ArrowRight aria-hidden className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-1" />
              </span>
            </a>
          );
        })}
      </Reveal>
      <p className="mt-10 font-display text-2xl uppercase leading-tight tracking-tight text-[#FF6B70] sm:text-3xl">{PROJECT.parallelNote}</p>
    </Section>
  );
}
