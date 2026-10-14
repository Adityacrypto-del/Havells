import { useCountUp } from '../hooks/useCountUp';
import type { Stat } from './Hero';

function StatValue({ stat, trigger, instant }: { stat: Stat; trigger: number; instant: boolean }) {
  const decimals = Number.isInteger(stat.value) ? 0 : 1;
  const v = useCountUp(stat.value, trigger, 650, instant);
  return (
    <span className="whitespace-nowrap font-display text-[30px] leading-none tracking-[-0.01em] sm:text-[44px]">
      {stat.prefix && <span className="mr-1">{stat.prefix}</span>}
      {v.toFixed(decimals)}
      {stat.unit && <span className="ml-1 font-sans text-[10px] font-semibold uppercase tracking-wider opacity-80 sm:text-xs">{stat.unit}</span>}
    </span>
  );
}

export default function StatPanel({
  stats,
  activeIndex,
  reduced,
  fg,
  className = '',
}: {
  stats: Stat[];
  activeIndex: number;
  reduced: boolean;
  fg: string;
  className?: string;
}) {
  return (
    <dl
      className={`grid grid-cols-3 gap-3 rounded-2xl border p-3 backdrop-blur-md sm:gap-6 sm:p-5 ${className}`}
      style={{
        zIndex: 60,
        color: fg,
        background: 'rgba(255,255,255,0.12)',
        borderColor: fg === '#111' ? 'rgba(17,17,17,0.25)' : 'rgba(255,255,255,0.25)',
        transition: 'color 650ms var(--ease), border-color 650ms var(--ease)',
      }}
    >
      {stats.map(s => (
        <div key={`${activeIndex}-${s.label}`} className="flex min-w-0 flex-col-reverse justify-start gap-1">
          <dt className="text-[10px] font-semibold uppercase tracking-[0.14em] opacity-80 sm:text-[11px]">{s.label}</dt>
          <dd>
            <StatValue stat={s} trigger={activeIndex} instant={reduced} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
