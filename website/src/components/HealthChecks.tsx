import { ShieldCheck } from 'lucide-react';
import { SENSOR_HEALTH_CHECKS, SENSOR_STATES } from '../data/project';
import Reveal from './Reveal';

export default function HealthChecks() {
  return (
    <div className="mt-20">
      <Reveal>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-[#E31E24]">Runs before everything else</p>
            <h3 className="mt-2 font-display text-3xl uppercase sm:text-4xl">Sensor health monitor</h3>
          </div>
          <p className="flex max-w-sm items-start gap-2 text-sm font-medium">
            <ShieldCheck aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-[#22C55E]" />
            Never trust a model's output if its sensor is unhealthy. A bad sensor raises a sensor fault, not a motor fault.
          </p>
        </div>
      </Reveal>

      <Reveal className="mt-8">
        <div className="scroll-x rounded-2xl border border-white/10">
          <table className="w-full min-w-[620px] text-left text-sm">
            <caption className="sr-only">Sensor health checks</caption>
            <thead className="bg-white/[0.05] text-xs uppercase tracking-wider">
              <tr>
                <th scope="col" className="px-4 py-3 font-semibold">Check</th>
                <th scope="col" className="px-4 py-3 font-semibold">How</th>
                <th scope="col" className="px-4 py-3 font-semibold">Catches</th>
              </tr>
            </thead>
            <tbody>
              {SENSOR_HEALTH_CHECKS.map(([check, how, catches]) => (
                <tr key={check} className="border-t border-white/10">
                  <th scope="row" className="px-4 py-3 font-semibold">{check}</th>
                  <td className="px-4 py-3 opacity-80">{how}</td>
                  <td className="px-4 py-3 font-mono text-xs opacity-80">{catches}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Reveal>

      <Reveal className="mt-8 grid gap-4 md:grid-cols-3">
        {SENSOR_STATES.map(s => (
          <div key={s.state} className="h-full rounded-2xl border border-white/10 p-5">
            <span className="inline-flex items-center gap-2 rounded-full px-3 py-1 font-mono text-xs font-medium" style={{ color: s.color, background: `${s.color}1f` }}>
              <span className="chip-pulse relative inline-block h-2 w-2 rounded-full" style={{ background: s.color }} />
              {s.state}
            </span>
            <p className="mt-3 text-sm leading-relaxed opacity-80">{s.text}</p>
          </div>
        ))}
      </Reveal>
    </div>
  );
}
