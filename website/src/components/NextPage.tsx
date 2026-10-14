import { ArrowLeft, ArrowRight } from 'lucide-react';
import { ROUTES, href, type RoutePath } from '../hooks/useRoute';

/** Previous / next page links at the bottom of every inner page. */
export default function NextPage({ route }: { route: RoutePath }) {
  const i = ROUTES.findIndex(r => r.path === route);
  const prev = ROUTES[i - 1];
  const next = ROUTES[i + 1];
  return (
    <nav aria-label="Page navigation" className="bg-[#0E0E10] px-4 py-10 text-[#F6F4EF] sm:px-8">
      <div className="mx-auto grid max-w-6xl gap-4 sm:grid-cols-2">
        {prev ? (
          <a href={href(prev.path)} className="group flex items-center gap-4 rounded-2xl border border-white/10 p-5 hover:border-white/30">
            <ArrowLeft aria-hidden className="h-6 w-6 transition-transform duration-200 group-hover:-translate-x-1" />
            <span>
              <span className="block text-xs uppercase tracking-[0.16em] opacity-60">Previous</span>
              <span className="font-display text-2xl uppercase">{prev.label}</span>
            </span>
          </a>
        ) : (
          <span />
        )}
        {next && (
          <a href={href(next.path)} className="group flex items-center justify-end gap-4 rounded-2xl border border-white/10 p-5 text-right hover:border-[#E31E24]">
            <span>
              <span className="block text-xs uppercase tracking-[0.16em] opacity-60">Next</span>
              <span className="font-display text-2xl uppercase">{next.label}</span>
            </span>
            <ArrowRight aria-hidden className="h-6 w-6 text-[#E31E24] transition-transform duration-200 group-hover:translate-x-1" />
          </a>
        )}
      </div>
    </nav>
  );
}
