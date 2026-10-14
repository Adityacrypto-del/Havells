import { CONCEPT_FOOTNOTE, PROJECT } from '../data/project';
import Reveal from './Reveal';

export default function Footer() {
  return (
    <footer className="bg-[#E31E24] px-4 pb-10 pt-24 text-white sm:px-8">
      <div className="mx-auto max-w-6xl">
        <Reveal>
          <h2 className="font-display uppercase leading-[0.9] tracking-[-0.02em]" style={{ fontSize: 'clamp(56px, 12vw, 180px)' }}>
            Sense.<br />Diagnose.<br />Protect.
          </h2>
          <p className="mt-8 max-w-4xl font-mono text-xs leading-relaxed sm:text-sm">{PROJECT.summary}</p>
        </Reveal>
        <div className="mt-16 flex flex-col gap-3 border-t border-white/30 pt-6 text-xs sm:flex-row sm:items-center sm:justify-between">
          <p>
            {PROJECT.title} · academic project concept for a {PROJECT.device.replace('Havells ', '')}.
          </p>
          <p className="opacity-90">{CONCEPT_FOOTNOTE} Not affiliated with or endorsed by Havells.</p>
        </div>
      </div>
    </footer>
  );
}
