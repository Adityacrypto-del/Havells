import { useCountUp } from '../hooks/useCountUp';
import type { Stat } from './Hero';

function StatValue({ stat, trigger, instant }: { stat: Stat; trigger: number; instant: boolean }) {
  const decimals = Number.isInteger(stat.value) ? 0 : 1;
  const v = useCountUp(stat.value, trigger, 650, instant);
  return (
    <span className="font-display text-[34px] leading-none tracking-[-0.01em] sm:text-[48px]">
      {stat.prefix && <span className="mr-1">{stat.prefix}</span>}
      {v.toFixed(decimals)}
      {stat.unit && <span className="ml-1 font-sans text-xs font-semibold uppercase tracking-wider opacity-80 sm:text-sm">{stat.unit}</span>}
    </span>
  );
}

export default function StatPanel({
  stats,
  activeIndex,
  reduced,
  isMobile,
  fg,
}: {
  stats: Stat[];
  activeIndex: number;
  reduced: boolean;
  isMobile: boolean;
  fg: string;
}) {
  return (
    <div
      className={
        isMobile
          ? 'absolute left-4 right-4 top-14 grid grid-cols-3 gap-2 rounded-2xl border p-3 backdrop-blur-md'
          : 'absolute right-14 top-1/2 flex w-[200px] -translate-y-1/2 flex-col gap-5 rounded-2xl border p-5 backdrop-blur-md'
      }
      style={{ zIndex: 60, color: fg, background: 'rgba(255,255,255,0.12)', borderColor: fg === '#111' ? 'rgba(17,17,17,0.25)' : 'rgba(255,255,255,0.25)', transition: 'color 650ms var(--ease), border-color 650ms var(--ease)' }}
      aria-label="Stage figures"
    >
      {stats.map(s => (
        <div key={`${activeIndex}-${s.label}`} className="flex flex-col gap-1">
          <span className="text-[10px] font-semibold uppercase tracking-[0.16em] opacity-80 sm:text-[11px]">{s.label}</span>
          <StatValue stat={s} trigger={activeIndex} instant={reduced} />
        </div>
      ))}
    </div>
  );
}
