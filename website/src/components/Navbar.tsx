import { useEffect, useState } from 'react';
import { Menu, X } from 'lucide-react';
import { ROUTES, href, type RoutePath } from '../hooks/useRoute';

export default function Navbar({ route }: { route: RoutePath }) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [route]);

  return (
    <header className="sticky top-0 border-b border-white/10 bg-[#0E0E10]/85 text-[#F6F4EF] backdrop-blur-md" style={{ zIndex: 80 }}>
      <nav aria-label="Main" className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-8">
        <a href={href('/')} className="flex shrink-0 items-center gap-2" aria-label="Predictive Safety, home">
          <span aria-hidden className="grid h-7 w-7 place-items-center rounded-md bg-[#E31E24] font-display text-sm leading-none text-white">
            P
          </span>
          <span className="font-display text-lg uppercase leading-none tracking-tight">
            Predictive<span className="text-[#E31E24]">·</span>Safety
          </span>
        </a>

        <ul className="ml-auto hidden items-center gap-1 text-sm font-medium lg:flex">
          {ROUTES.slice(1).map(r => {
            const active = r.path === route;
            return (
              <li key={r.path}>
                <a
                  href={href(r.path)}
                  aria-current={active ? 'page' : undefined}
                  className={`relative block rounded-full px-3 py-1.5 transition-colors duration-200 ${
                    active ? 'bg-white/10 text-white' : 'text-white/70 hover:bg-white/5 hover:text-white'
                  }`}
                >
                  {r.label}
                  {active && <span aria-hidden className="absolute inset-x-3 -bottom-[9px] h-0.5 rounded-full bg-[#E31E24]" />}
                </a>
              </li>
            );
          })}
        </ul>

        <a
          href={href('/simulator')}
          className="hidden rounded-full bg-[#E31E24] px-4 py-1.5 text-sm font-semibold text-white transition-transform duration-150 hover:scale-[1.04] lg:block"
        >
          Try the simulator
        </a>

        <button
          type="button"
          className="ml-auto grid h-10 w-10 place-items-center rounded-full hover:bg-white/10 lg:hidden"
          aria-label={open ? 'Close menu' : 'Open menu'}
          aria-expanded={open}
          aria-controls="mobile-menu"
          onClick={() => setOpen(o => !o)}
        >
          {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </button>
      </nav>

      <div id="mobile-menu" hidden={!open} className="border-t border-white/10 lg:hidden">
        <ul className="mx-auto flex max-w-6xl flex-col px-4 py-2">
          {ROUTES.map(r => {
            const active = r.path === route;
            return (
              <li key={r.path}>
                <a
                  href={href(r.path)}
                  aria-current={active ? 'page' : undefined}
                  className={`flex items-center justify-between rounded-lg px-3 py-3 text-base ${active ? 'bg-white/10 font-semibold' : 'opacity-80'}`}
                >
                  {r.label}
                  {active && <span aria-hidden className="h-2 w-2 rounded-full bg-[#E31E24]" />}
                </a>
              </li>
            );
          })}
        </ul>
      </div>
    </header>
  );
}
