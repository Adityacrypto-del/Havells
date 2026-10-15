import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, KeyRound, ListChecks, Loader2, LogIn, Play, Zap } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { Overview, Run, RunSummary, StreamMsg } from '../../lib/agents';
import { useAuth } from '../../hooks/useAuth';
import { hashParams, href } from '../../hooks/useRoute';
import { Section, SectionHeader } from '../ui';
import { AgentsPanel, RunList, SettingsPanel, StartPanel } from './OpsPanels';
import RunDetail from './RunDetail';

type Tab = 'runs' | 'start' | 'agents' | 'settings';
const TABS: [Tab, string, typeof Bot][] = [
  ['runs', 'Runs', ListChecks],
  ['start', 'Start a workflow', Play],
  ['agents', 'Agents', Bot],
  ['settings', 'API key & models', KeyRound],
];
const isTab = (t: string | null): t is Tab => TABS.some(([k]) => k === t);

function Gate() {
  return (
    <Section tone="dark" labelledBy="ops-title">
      <SectionHeader id="ops-title" eyebrow="Agent Ops" title="Service team only" intro="Agent Ops runs the LangGraph workflows over live fault data and can draft tickets, so it needs a Havells service-team login." />
      <a href={href('/login')} className="inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-5 py-2.5 text-sm font-semibold text-white">
        <LogIn aria-hidden className="h-4 w-4" /> Log in as service team
      </a>
    </Section>
  );
}

export default function OpsPage() {
  const { user, loading } = useAuth();
  if (loading)
    return (
      <Section tone="dark">
        <Loader2 aria-label="Loading" className="h-6 w-6 animate-spin" />
      </Section>
    );
  if (!user || user.role !== 'service') return <Gate />;
  return <Ops />;
}

function Ops() {
  const q = hashParams();
  const [tab, setTab] = useState<Tab>(() => (isTab(q.get('tab')) ? (q.get('tab') as Tab) : 'runs'));
  const [selected, setSelected] = useState<number | null>(() => Number(q.get('run')) || null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const p = new URLSearchParams();
    if (tab !== 'runs') p.set('tab', tab);
    if (tab === 'runs' && selected) p.set('run', String(selected));
    const target = `#/ops${p.toString() ? `?${p}` : ''}`;
    if (window.location.hash !== target) history.replaceState(null, '', target);
  }, [tab, selected]);

  const loadOverview = useCallback(
    () =>
      api<Overview>('/agents/overview')
        .then(setOverview)
        .catch(e => setErr(e instanceof ApiError ? e.message : 'Could not load Agent Ops')),
    [],
  );
  const loadRuns = useCallback(
    () =>
      api<{ runs: RunSummary[] }>('/agents/runs')
        .then(r => {
          setRuns(r.runs);
          setSelected(s => s ?? r.runs[0]?.id ?? null);
        })
        .catch(() => undefined),
    [],
  );
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const loadRun = useCallback((id: number) => {
    api<{ run: Run }>(`/agents/runs/${id}`)
      .then(r => selectedRef.current === id && setRun(r.run))
      .catch(() => setRun(null));
  }, []);

  useEffect(() => {
    void loadOverview();
    void loadRuns();
  }, [loadOverview, loadRuns]);

  useEffect(() => {
    setRun(null);
    if (selected) loadRun(selected);
  }, [selected, loadRun]);

  // live updates: runs and steps as the graph executes
  useEffect(() => {
    let refetch: number | undefined;
    const es = new EventSource('/api/agents/stream');
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.onmessage = ev => {
      const m = JSON.parse(ev.data) as StreamMsg;
      if (m.type === 'run') {
        setRuns(rs => {
          const i = rs.findIndex(r => r.id === m.run.id);
          return i === -1 ? [m.run, ...rs] : rs.map(r => (r.id === m.run.id ? { ...r, ...m.run } : r));
        });
        if (m.run.status !== 'running') void loadOverview();
      }
      const id = m.type === 'run' ? m.run.id : m.runId;
      if (id === selectedRef.current) {
        window.clearTimeout(refetch);
        refetch = window.setTimeout(() => loadRun(id), 150);
      }
    };
    return () => {
      es.close();
      window.clearTimeout(refetch);
    };
  }, [loadRun, loadOverview]);

  const started = (id: number) => {
    setSelected(id);
    setTab('runs');
  };

  const toggleAuto = async () => {
    if (!overview) return;
    await api('/agents/settings', { method: 'PUT', body: { autoInvestigate: !overview.settings.autoInvestigate } }).catch(() => undefined);
    void loadOverview();
  };

  const s = overview?.settings;
  const review = runs.filter(r => r.status === 'awaiting_approval').length;

  return (
    <Section tone="dark" labelledBy="ops-title" className="!py-12 sm:!py-16">
      <header className="mb-8 flex flex-wrap items-end gap-6">
        <div className="mr-auto">
          <p className="mb-2 font-mono text-xs font-medium uppercase tracking-[0.2em] text-[#E31E24]">Agent Ops · LangGraph + Gemini</p>
          <h1 id="ops-title" className="font-display text-4xl uppercase leading-[0.95] sm:text-5xl">
            Operate the agents
          </h1>
        </div>
        {s && overview && (
          <dl className="flex flex-wrap gap-2 text-sm">
            <div className="rounded-2xl border border-white/10 bg-[#17171A] px-4 py-2">
              <dt className="text-[11px] uppercase tracking-wider opacity-55">Gemini</dt>
              <dd className="font-semibold" style={{ color: s.gemini.configured ? '#86EFAC' : '#F2A900' }}>
                {s.gemini.configured ? `Key ${s.gemini.hint}` : 'No key · rule fallback'}
              </dd>
            </div>
            <div className="rounded-2xl border border-white/10 bg-[#17171A] px-4 py-2">
              <dt className="text-[11px] uppercase tracking-wider opacity-55">Active / review</dt>
              <dd className="font-semibold">
                {overview.stats.active} / <span className={review ? 'text-[#F2A900]' : ''}>{review}</span>
              </dd>
            </div>
            <div className="rounded-2xl border border-white/10 bg-[#17171A] px-4 py-2">
              <dt className="text-[11px] uppercase tracking-wider opacity-55">Tokens used</dt>
              <dd className="font-mono font-semibold">{(overview.stats.tokensIn + overview.stats.tokensOut).toLocaleString('en-IN')}</dd>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={s.autoInvestigate}
              onClick={toggleAuto}
              className="rounded-2xl border border-white/10 bg-[#17171A] px-4 py-2 text-left hover:border-white/30"
              title="Start an investigation automatically for every reflex stop or critical event (one per motor every 2 minutes)"
            >
              <span className="block text-[11px] uppercase tracking-wider opacity-55">Auto-investigate</span>
              <span className="flex items-center gap-1.5 font-semibold" style={{ color: s.autoInvestigate ? '#86EFAC' : undefined }}>
                <Zap aria-hidden className="h-3.5 w-3.5" /> {s.autoInvestigate ? 'On' : 'Off'}
              </span>
            </button>
          </dl>
        )}
      </header>

      <div role="tablist" aria-label="Agent Ops" className="mb-6 flex flex-wrap gap-1 rounded-2xl bg-white/[0.06] p-1">
        {TABS.map(([t, label, Icon]) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors ${tab === t ? 'bg-white text-black' : 'text-white/70 hover:text-white'}`}
          >
            <Icon aria-hidden className="h-4 w-4" /> {label}
            {t === 'runs' && review > 0 && <span className="rounded-full bg-[#F2A900] px-1.5 text-[11px] text-black">{review}</span>}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-1.5 self-center px-3 text-xs opacity-60">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: live ? '#22C55E' : '#8A8A8E' }} /> {live ? 'Live' : 'Reconnecting'}
        </span>
      </div>

      {err && (
        <p role="alert" className="mb-4 rounded-xl bg-[#E31E24]/15 px-4 py-3 text-sm text-[#FF8A8E]">
          {err}
        </p>
      )}

      {!overview ? (
        <Loader2 aria-label="Loading" className="h-6 w-6 animate-spin" />
      ) : tab === 'runs' ? (
        <div className="grid gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
          <div className="lg:max-h-[calc(100vh-8rem)] lg:overflow-y-auto lg:pr-1">
            <RunList runs={runs} selected={selected} onSelect={setSelected} />
          </div>
          <div className="min-w-0">
            {run ? (
              <RunDetail run={run} overview={overview} />
            ) : selected ? (
              <Loader2 aria-label="Loading run" className="h-6 w-6 animate-spin" />
            ) : (
              <div className="rounded-3xl border border-dashed border-white/15 p-8 text-center">
                <p className="text-sm opacity-70">Pick a run, or start one.</p>
                <button type="button" onClick={() => setTab('start')} className="mt-4 inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-5 py-2.5 text-sm font-semibold text-white">
                  <Play aria-hidden className="h-4 w-4" /> Start a workflow
                </button>
              </div>
            )}
          </div>
        </div>
      ) : tab === 'start' ? (
        <StartPanel overview={overview} onStarted={started} />
      ) : tab === 'agents' ? (
        <AgentsPanel overview={overview} onChanged={loadOverview} />
      ) : (
        <SettingsPanel overview={overview} onChanged={loadOverview} />
      )}
    </Section>
  );
}
