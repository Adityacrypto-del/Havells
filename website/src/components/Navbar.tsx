const LINKS = [
  ['Architecture', '#architecture'],
  ['Sensors', '#sensors'],
  ['Simulator', '#simulator'],
  ['Agents', '#agents'],
  ['Roadmap', '#roadmap'],
] as const;

export default function Navbar({ visible }: { visible: boolean }) {
  return (
    <header
      className="fixed inset-x-0 top-0 border-b border-white/10 bg-[#0E0E10]/75 text-[#F6F4EF] backdrop-blur-md"
      style={{
        zIndex: 80,
        opacity: visible ? 1 : 0,
        transform: visible ? 'translateY(0)' : 'translateY(-100%)',
        transition: 'opacity 650ms var(--ease), transform 650ms var(--ease)',
        pointerEvents: visible ? 'auto' : 'none',
      }}
      aria-hidden={!visible}
    >
      <nav aria-label="Sections" className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-8">
        <a href="#top" className="flex shrink-0 items-center gap-2" tabIndex={visible ? 0 : -1}>
          <span aria-hidden className="grid h-6 w-6 place-items-center rounded bg-[#E31E24] font-display text-sm leading-none text-white">
            P
          </span>
          <span className="font-display text-lg uppercase leading-none tracking-tight">
            Predictive<span className="text-[#E31E24]">·</span>Safety
          </span>
        </a>
        <ul className="scroll-x ml-auto flex min-w-0 items-center gap-1 text-xs font-medium sm:gap-2 sm:text-sm">
          {LINKS.map(([label, href]) => (
            <li key={href}>
              <a
                href={href}
                tabIndex={visible ? 0 : -1}
                className="block whitespace-nowrap rounded-full px-2.5 py-1.5 opacity-80 transition-opacity hover:bg-white/10 hover:opacity-100"
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}
