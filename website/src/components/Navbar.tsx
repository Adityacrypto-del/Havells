import { useEffect, useState } from 'react';
import { LayoutDashboard, LogOut, Menu, X } from 'lucide-react';
import { ROUTES, href, type RoutePath } from '../hooks/useRoute';
import { dashboardPath, useAuth } from '../hooks/useAuth';

export default function Navbar({ route }: { route: RoutePath }) {
  const [open, setOpen] = useState(false);
  const { user, logout } = useAuth();
  useEffect(() => setOpen(false), [route]);
  const dash = user ? dashboardPath(user) : null;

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

        <ul className="ml-auto hidden items-center gap-0.5 text-sm font-medium xl:flex">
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

        <div className="hidden items-center gap-2 xl:flex">
          {user && dash ? (
            <>
              <a
                href={href(dash)}
                aria-current={route === dash ? 'page' : undefined}
                className="inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-4 py-1.5 text-sm font-semibold text-white transition-transform duration-150 hover:scale-[1.04]"
              >
                <LayoutDashboard aria-hidden className="h-4 w-4" /> {user.role === 'service' ? 'Service desk' : 'My mixer'}
              </a>
              <button type="button" onClick={logout} aria-label="Log out" title={`Log out ${user.name}`} className="grid h-9 w-9 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white">
                <LogOut className="h-4 w-4" />
              </button>
            </>
          ) : (
            <>
              <a href={href('/login')} className="rounded-full px-3 py-1.5 text-sm font-medium text-white/80 hover:bg-white/5 hover:text-white">
                Log in
              </a>
              <a href={href('/signup')} className="rounded-full bg-[#E31E24] px-4 py-1.5 text-sm font-semibold text-white transition-transform duration-150 hover:scale-[1.04]">
                Sign up
              </a>
            </>
          )}
        </div>

        <button
          type="button"
          className="ml-auto grid h-10 w-10 place-items-center rounded-full hover:bg-white/10 xl:hidden"
          aria-label={open ? 'Close menu' : 'Open menu'}
          aria-expanded={open}
          aria-controls="mobile-menu"
          onClick={() => setOpen(o => !o)}
        >
          {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </button>
      </nav>

      <div id="mobile-menu" hidden={!open} className="border-t border-white/10 xl:hidden">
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
          <li className="mt-2 flex gap-2 border-t border-white/10 pt-3">
            {user && dash ? (
              <>
                <a href={href(dash)} className="flex-1 rounded-full bg-[#E31E24] px-4 py-2.5 text-center text-sm font-semibold text-white">
                  {user.role === 'service' ? 'Service desk' : 'My mixer'}
                </a>
                <button type="button" onClick={logout} className="flex-1 rounded-full border border-white/20 px-4 py-2.5 text-sm">
                  Log out
                </button>
              </>
            ) : (
              <>
                <a href={href('/login')} className="flex-1 rounded-full border border-white/20 px-4 py-2.5 text-center text-sm">
                  Log in
                </a>
                <a href={href('/signup')} className="flex-1 rounded-full bg-[#E31E24] px-4 py-2.5 text-center text-sm font-semibold text-white">
                  Sign up
                </a>
              </>
            )}
          </li>
        </ul>
      </div>
    </header>
  );
}
