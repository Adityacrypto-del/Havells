export default function ProgressRail({
  labels,
  activeIndex,
  onSelect,
  fg,
}: {
  labels: string[];
  activeIndex: number;
  onSelect: (i: number) => void;
  fg: string;
}) {
  return (
    <nav aria-label="Hero stages" className="absolute right-3 top-1/2 -translate-y-1/2 sm:right-5" style={{ zIndex: 60, color: fg }}>
      <ol className="flex flex-col items-center gap-4">
        {labels.map((label, i) => {
          const active = i === activeIndex;
          return (
            <li key={label} className="group relative flex items-center">
              <button
                type="button"
                onClick={() => onSelect(i)}
                aria-label={`Go to stage ${i + 1}: ${label}`}
                aria-current={active ? 'step' : undefined}
                className="grid h-6 w-6 place-items-center rounded-full"
              >
                <span
                  className="block h-2.5 w-2.5 rounded-full border-2"
                  style={{
                    borderColor: 'currentColor',
                    background: active ? 'currentColor' : 'transparent',
                    transform: active ? 'scale(1.25)' : 'scale(1)',
                    transition: 'transform 200ms var(--ease), background-color 200ms var(--ease)',
                  }}
                />
              </button>
              <span
                aria-hidden
                className="pointer-events-none absolute right-8 whitespace-nowrap rounded-md bg-black/70 px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-white opacity-0 transition-opacity duration-200 group-focus-within:opacity-100 group-hover:opacity-100"
              >
                {label}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
