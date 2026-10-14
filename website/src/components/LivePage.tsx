import { useEffect, useState } from 'react';
import { History, Radio } from 'lucide-react';
import { hashParams } from '../hooks/useRoute';
import LiveFleet from './LiveFleet';
import RecordedRuns from './LiveData';
import { Section, SectionHeader } from './ui';

type Tab = 'fleet' | 'recorded';

export default function LivePage() {
  const [tab, setTab] = useState<Tab>(() => (hashParams().get('tab') === 'recorded' ? 'recorded' : 'fleet'));
  useEffect(() => {
    const q = tab === 'recorded' ? '?tab=recorded' : '';
    if (window.location.hash !== `#/live${q}`) history.replaceState(null, '', `#/live${q}`);
  }, [tab]);

  return (
    <Section id="live" tone="light" labelledBy="live-title">
      <SectionHeader
        id="live-title"
        eyebrow="Live data"
        title={<>Watch it run,<br />fail and get stored</>}
        intro={
          tab === 'fleet' ? (
            <>
              Four virtual mixer motors generate a feature window every 0.25 s. Most of the time they run healthy; now and then a fault develops or a
              jar jams. Healthy data stays in a 10-second memory buffer and is dropped. When a fault fires, those seconds and what follows are
              written to the SQLite database, exactly as the model branch's fault capture does.
            </>
          ) : (
            <>
              Fault runs from the project's recorded dataset, replayed window by window as a device gateway would stream them, and compared with the
              simulator's ground truth.
            </>
          )
        }
      />

      <div role="tablist" aria-label="Data source" className="mb-6 inline-grid grid-cols-2 gap-1 rounded-2xl bg-black/[0.06] p-1">
        {(
          [
            ['fleet', 'Live fleet (generated now)', Radio],
            ['recorded', 'Recorded runs (dataset)', History],
          ] as const
        ).map(([t, label, Icon]) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors ${tab === t ? 'bg-white shadow-sm' : 'text-black/60 hover:text-black'}`}
          >
            <Icon aria-hidden className="h-4 w-4" /> {label}
          </button>
        ))}
      </div>

      {tab === 'fleet' ? <LiveFleet /> : <RecordedRuns />}
    </Section>
  );
}
