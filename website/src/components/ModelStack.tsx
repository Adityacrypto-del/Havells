import { MODEL_STACK } from '../data/project';
import Reveal from './Reveal';

function chipStyle(where: string) {
  if (where.startsWith('Edge MCU')) return 'bg-[#E31E24]/20 text-[#FF8A8E] border-[#E31E24]/40';
  if (where.startsWith('Edge')) return 'bg-[#F2A900]/15 text-[#F5C542] border-[#F2A900]/40';
  return 'bg-[#5B8DEF]/15 text-[#A9C2F7] border-[#5B8DEF]/40';
}

export default function ModelStack() {
  return (
    <Reveal>
      <div className="scroll-x rounded-2xl border border-white/10">
        <table className="w-full min-w-[720px] text-left text-sm">
          <caption className="sr-only">Which model runs where</caption>
          <thead className="bg-white/[0.05] text-xs uppercase tracking-wider">
            <tr>
              <th scope="col" className="px-4 py-3 font-semibold">Stage</th>
              <th scope="col" className="px-4 py-3 font-semibold">Model</th>
              <th scope="col" className="px-4 py-3 font-semibold">Runs on</th>
            </tr>
          </thead>
          <tbody>
            {MODEL_STACK.map(([stage, model, where]) => (
              <tr key={stage} className="border-t border-white/10">
                <th scope="row" className="whitespace-nowrap px-4 py-3 font-semibold">{stage}</th>
                <td className="px-4 py-3 opacity-80">{model}</td>
                <td className="px-4 py-3">
                  <span className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[11px] ${chipStyle(where)}`}>{where}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Reveal>
  );
}
