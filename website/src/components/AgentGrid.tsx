import { Ban, Check, ShieldCheck } from 'lucide-react';
import { AGENTS, AGENT_GUARDRAILS } from '../data/project';
import Reveal from './Reveal';

const MAY = ['Read', 'Analyse', 'Recommend', 'Notify'];
const MAY_NOT = ['Restart the motor', 'Change safety limits', 'Push firmware'];

export default function AgentGrid() {
  return (
    <div className="mt-20">
      <h3 className="font-display text-3xl uppercase sm:text-4xl">Ten roles, one of them is not an agent</h3>
      <p className="mt-3 max-w-2xl opacity-70">Use an agent only where reasoning, tools, or flexibility add value. Anything safety-critical or fast is not an agent.</p>

      <Reveal className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-5" stagger={60}>
        {AGENTS.map((a, i) => {
          const notAgent = i === 0;
          return (
            <article
              key={a.name}
              className={`relative h-full rounded-2xl border p-5 transition-transform duration-300 hover:-translate-y-1 ${
                notAgent ? 'border-2 border-[#E31E24] bg-[#E31E24]/10' : 'border-white/10 bg-white/[0.03]'
              }`}
            >
              {notAgent && (
                <span className="mb-3 inline-block rounded-full bg-[#E31E24] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-white">
                  Not an agent
                </span>
              )}
              <h4 className="font-semibold leading-snug">{a.name}</h4>
              <p className="mt-2 text-xs leading-relaxed opacity-70">{a.type}</p>
              <p className="mt-3 text-sm leading-snug">{a.role}</p>
              <p className="mt-3 font-mono text-[10.5px] uppercase tracking-wide text-[#F5C542]">{a.autonomy}</p>
            </article>
          );
        })}
      </Reveal>

      <Reveal className="mt-10">
        <div className="rounded-3xl border border-white/10 bg-black p-6 sm:p-8">
          <p className="font-mono text-xs uppercase tracking-[0.2em] text-[#E31E24]">Agent guardrails</p>
          <div className="mt-6 grid gap-8 md:grid-cols-2">
            <div>
              <p className="mb-3 text-sm font-semibold uppercase tracking-wider text-[#4ADE80]">Agents may</p>
              <ul className="flex flex-col gap-2">
                {MAY.map(m => (
                  <li key={m} className="flex items-center gap-3">
                    <Check aria-hidden className="h-5 w-5 text-[#22C55E]" /> {m}
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <p className="mb-3 text-sm font-semibold uppercase tracking-wider text-[#FF8A8E]">Agents may NOT, without a human</p>
              <ul className="flex flex-col gap-2">
                {MAY_NOT.map(m => (
                  <li key={m} className="flex items-center gap-3">
                    <Ban aria-hidden className="h-5 w-5 text-[#E31E24]" /> {m}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <ul className="mt-8 flex flex-col gap-3 border-t border-white/10 pt-6">
            {AGENT_GUARDRAILS.slice(1).map(g => (
              <li key={g} className="flex gap-3 text-sm leading-relaxed opacity-85">
                <ShieldCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[#F2A900]" /> {g}
              </li>
            ))}
          </ul>
        </div>
      </Reveal>
    </div>
  );
}
