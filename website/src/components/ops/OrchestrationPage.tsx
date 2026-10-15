import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowRight, Brain, Cpu, KeyRound, Lock, LogIn, Loader2, Power, Share2, User, Zap } from 'lucide-react';
import { api, ApiError, fmtUnix } from '../../lib/api';
import { ago, STEP_STYLE, type AgentStep, type AutoTrigger, type Orchestration, type OrchestratedAgent } from '../../lib/agents';
import { useAuth } from '../../hooks/useAuth';
import { hashParams, href } from '../../hooks/useRoute';
import { Section, SectionHeader } from '../ui';
import DagView, { type DagEdge, type DagNode } from './DagView';
import { SettingsPanel, useModels } from './OpsPanels';

const KIND = {
  llm: { icon: Brain, label: 'Gemini', color: '#8FB0F5' },
  deterministic: { icon: Cpu, label: 'Deterministic', color: '#22C55E' },
  human: { icon: User, label: 'Human', color: '#F2A900' },
} as const;

const TRIGGER_LABEL: Record<AutoTrigger, string> = {
  reflex_stop: 'Reflex stop (motor tripped)',
  critical: 'Critical or emergency severity',
  sensor_fault: 'Sensor fault',
};

const card = 'rounded-3xl border border-white/10 bg-[#17171A] p-5 sm:p-6';
const btn = 'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-semibold transition-colors disabled:opacity-50';
const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '—');

export default function OrchestrationPage() {
  const { user, loading } = useAuth();
  if (loading)
    return (
      <Section tone="dark">
        <Loader2 aria-label="Loading" className="h-6 w-6 animate-spin" />
      </Section>
    );
  if (!user || user.role !== 'service')
    return (
      <Section tone="dark" labelledBy="orch-title">
        <SectionHeader id="orch-title" eyebrow="Orchestration" title="Service team only" intro="Agent settings change how every investigation runs, so they need a Havells service-team login." />
        <a href={href('/login')} className="inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-5 py-2.5 text-sm font-semibold text-white">
          <LogIn aria-hidden className="h-4 w-4" /> Log in as service team
        </a>
      </Section>
    );
  return <Orchestrator />;
}

// ---------------------------------------------------------------------------

function blueprint(o: Orchestration, workflow: string): { nodes: DagNode[]; edges: DagEdge[] } {
  const agents = o.agents.filter(a => a.workflows.includes(workflow as never));
  const ids = new Set(agents.map(a => a.id));
  const nodes: DagNode[] = agents.map(a => ({
    id: a.id,
    label: a.name.replace(/ agent$/i, ''),
    sub: `${KIND[a.kind].label}${a.optional ? (a.enabled ? ' · optional' : ' · OFF') : ''}`,
    color: a.enabled ? KIND[a.kind].color : '#55555A',
    dashed: a.optional,
    dim: !a.enabled,
  }));
  const edges: DagEdge[] = agents.flatMap(a =>
    a.dependsOn.length
      ? a.dependsOn.filter(d => ids.has(d)).map(d => ({ from: d, to: a.id, active: true }))
      : workflow === 'fault_investigation' && a.id !== 'planner'
        ? [{ from: 'planner', to: a.id, active: true }]
        : [],
  );
  return { nodes, edges };
}

function Orchestrator() {
  const [data, setData] = useState<Orchestration | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(() => hashParams().get('agent'));
  const [workflow, setWorkflow] = useState<'fault_investigation' | 'fleet_review'>('fault_investigation');
  const [showKeys, setShowKeys] = useState(false);

  const load = useCallback(
    () =>
      api<Orchestration>('/agents/orchestration')
        .then(setData)
        .catch(e => setErr(e instanceof ApiError ? e.message : 'Could not load the orchestration')),
    [],
  );
  useEffect(() => {
    void load();
    const t = window.setInterval(load, 15_000); // stats refresh while runs happen
    return () => window.clearInterval(t);
  }, [load]);
  useEffect(() => {
    const target = `#/agents${selected ? `?agent=${selected}` : ''}`;
    if (window.location.hash !== target) history.replaceState(null, '', target);
  }, [selected]);

  const graph = useMemo(() => (data ? blueprint(data, workflow) : null), [data, workflow]);
  const agent = data?.agents.find(a => a.id === selected) ?? null;

  if (!data)
    return (
      <Section tone="dark">{err ? <p role="alert" className="text-[#FF8A8E]">{err}</p> : <Loader2 aria-label="Loading" className="h-6 w-6 animate-spin" />}</Section>
    );

  const s = data.settings;
  const llmSteps = data.agents.filter(a => a.kind === 'llm').reduce((n, a) => n + (a.stats?.steps ?? 0), 0);
  const llmFallback = data.agents.filter(a => a.kind === 'llm').reduce((n, a) => n + (a.stats?.fallback ?? 0), 0);

  return (
    <Section tone="dark" labelledBy="orch-title" className="!py-12 sm:!py-16">
      <header className="mb-8 flex flex-wrap items-end gap-6">
        <div className="mr-auto">
          <p className="mb-2 font-mono text-xs font-medium uppercase tracking-[0.2em] text-[#E31E24]">Orchestration · manage the agents</p>
          <h1 id="orch-title" className="font-display text-4xl uppercase leading-[0.95] sm:text-5xl">
            Agent orchestration
          </h1>
          <p className="mt-3 max-w-2xl text-sm opacity-70">
            Configure who runs, on which model, and when investigations start by themselves. Running and reviewing investigations happens in{' '}
            <a href={href('/ops')} className="font-semibold text-[#FF6B70] underline-offset-4 hover:underline">
              Agent Ops
            </a>
            .
          </p>
        </div>
        <dl className="flex flex-wrap gap-2 text-sm">
          {(
            [
              ['Gemini', s.gemini.configured ? `Key ${s.gemini.hint}` : 'No key · rule fallback', s.gemini.configured ? '#86EFAC' : '#F2A900'],
              ['Agents on', `${data.agents.filter(a => a.enabled).length} / ${data.agents.length}`, undefined],
              ['Active runs', String(data.runs.active), undefined],
              ['Gemini fallback', pct(llmFallback, llmSteps), undefined],
              ['Tokens', (data.runs.tokensIn + data.runs.tokensOut).toLocaleString('en-IN'), undefined],
            ] as const
          ).map(([k, v, c]) => (
            <div key={k} className="rounded-2xl border border-white/10 bg-[#17171A] px-4 py-2">
              <dt className="text-[11px] uppercase tracking-wider opacity-55">{k}</dt>
              <dd className="font-semibold" style={{ color: c }}>
                {v}
              </dd>
            </div>
          ))}
        </dl>
      </header>

      {err && (
        <p role="alert" className="mb-4 rounded-xl bg-[#E31E24]/15 px-4 py-3 text-sm text-[#FF8A8E]">
          {err}
        </p>
      )}

      {/* blueprint */}
      <section className={`${card} mb-5`}>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <Share2 aria-hidden className="h-5 w-5 text-[#22C55E]" />
          <h2 className="font-display text-xl uppercase">Orchestration blueprint</h2>
          <div role="tablist" aria-label="Workflow" className="ml-auto inline-grid grid-cols-2 gap-1 rounded-xl bg-black/40 p-1 text-xs">
            {data.workflows.map(w => (
              <button key={w.id} type="button" role="tab" aria-selected={workflow === w.id} onClick={() => setWorkflow(w.id)} className={`rounded-lg px-3 py-1.5 font-semibold ${workflow === w.id ? 'bg-white/15' : 'opacity-60'}`}>
                {w.name}
              </button>
            ))}
          </div>
        </div>
        <p className="mb-3 text-sm opacity-70">
          {workflow === 'fault_investigation'
            ? 'The orchestrator reasons about each event first, then picks agents from this graph. These edges always hold; the planner can add more, never remove them. Dashed agents are optional; greyed-out ones are switched off.'
            : 'Fixed two-step workflow: statistics first, then the analyst.'}
        </p>
        {graph && <DagView label="Orchestration blueprint" nodes={graph.nodes} edges={graph.edges} selected={selected} onSelect={setSelected} />}
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs opacity-70">
          {Object.values(KIND).map(k => (
            <span key={k.label} className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: k.color }} /> {k.label}
            </span>
          ))}
          <span>· Click an agent to manage it. Scroll sideways for the whole graph.</span>
        </p>
      </section>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <AgentTable agents={data.agents} selected={selected} onSelect={setSelected} onChanged={load} gemini={s.gemini.configured} />
        <div className="space-y-5">
          {agent ? <AgentDetail agent={agent} onClose={() => setSelected(null)} /> : <Automation data={data} onChanged={load} />}
          {agent && <Automation data={data} onChanged={load} />}
        </div>
      </div>

      <section className="mt-5">
        <button type="button" onClick={() => setShowKeys(v => !v)} aria-expanded={showKeys} className={`${btn} border border-white/15 hover:bg-white/10`}>
          <KeyRound aria-hidden className="h-4 w-4 text-[#F2A900]" /> {showKeys ? 'Hide' : 'Show'} Gemini key & default models
        </button>
        {showKeys && (
          <div className="mt-4">
            <SettingsPanel settings={s} onChanged={load} />
          </div>
        )}
      </section>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// agent table
// ---------------------------------------------------------------------------

function AgentTable({ agents, selected, onSelect, onChanged, gemini }: { agents: OrchestratedAgent[]; selected: string | null; onSelect: (id: string) => void; onChanged: () => void; gemini: boolean }) {
  const { models } = useModels(gemini);
  return (
    <section className={`${card} min-w-0`}>
      <h2 className="font-display text-xl uppercase">All agents</h2>
      <p className="mt-1 text-sm opacity-70">Switch optional agents on or off, pick each Gemini agent's model, and see how every agent has been doing.</p>
      <datalist id="orch-models">
        {models.map(m => (
          <option key={m.id} value={m.id} />
        ))}
      </datalist>
      <div className="relative mt-4 overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead className="text-[11px] uppercase tracking-wider opacity-55">
            <tr>
              <th className="py-2 pr-3 font-medium">Agent</th>
              <th className="py-2 pr-3 font-medium">Runs</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 pr-3 font-medium">Avg time</th>
              <th className="py-2 pr-3 font-medium">Model</th>
              <th className="w-12 py-2 font-medium">On</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {agents.map(a => (
              <AgentRow key={a.id} a={a} selected={a.id === selected} onSelect={onSelect} onChanged={onChanged} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function AgentRow({ a, selected, onSelect, onChanged }: { a: OrchestratedAgent; selected: boolean; onSelect: (id: string) => void; onChanged: () => void }) {
  const K = KIND[a.kind];
  const st = a.stats;
  const [model, setModel] = useState(a.override ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setModel(a.override ?? ''), [a.override]);

  const put = async (body: unknown) => {
    setBusy(true);
    setErr(null);
    try {
      await api('/agents/settings', { method: 'PUT', body });
      onChanged();
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };
  const saveModel = (e: FormEvent) => {
    e.preventDefault();
    void put({ agentModels: { [a.id]: model.trim() || null } });
  };

  return (
    <tr className={`align-top ${selected ? 'bg-white/[0.06]' : ''} ${a.enabled ? '' : 'opacity-55'}`}>
      <td className="py-3 pr-3">
        <button type="button" onClick={() => onSelect(a.id)} className="text-left hover:underline">
          <span className="flex items-center gap-2 font-semibold">
            <K.icon aria-hidden className="h-4 w-4 shrink-0" style={{ color: K.color }} /> {a.name}
          </span>
          <span className="mt-0.5 block font-mono text-[11px] opacity-50">
            {a.id} · {a.requirement}
          </span>
        </button>
      </td>
      <td className="py-3 pr-3 font-mono">{st?.steps ?? 0}</td>
      <td className="py-3 pr-3 text-xs">
        {st ? (
          <span className="flex flex-wrap gap-1">
            <span style={{ color: STEP_STYLE.done.color }}>{st.done} ok</span>
            {st.fallback > 0 && <span style={{ color: STEP_STYLE.fallback.color }}>· {st.fallback} fallback</span>}
            {st.errors > 0 && <span style={{ color: STEP_STYLE.error.color }}>· {st.errors} error</span>}
            {st.active > 0 && <span style={{ color: STEP_STYLE.running.color }}>· {st.active} {a.kind === 'human' ? 'waiting' : 'running'}</span>}
          </span>
        ) : (
          <span className="opacity-50">never run</span>
        )}
      </td>
      <td className="py-3 pr-3 font-mono text-xs">{a.id === 'hitl' ? 'human' : st?.avgSeconds == null ? '—' : st.avgSeconds < 0.1 ? '<0.1 s' : `${st.avgSeconds} s`}</td>
      <td className="py-3 pr-3">
        {a.kind === 'llm' ? (
          <form onSubmit={saveModel} className="flex gap-1.5">
            <input
              value={model}
              onChange={e => setModel(e.target.value)}
              list="orch-models"
              placeholder={a.model ?? ''}
              aria-label={`Model for ${a.name}`}
              className="w-44 rounded-lg border border-white/15 bg-black/40 px-2 py-1 font-mono text-[11px]"
            />
            <button type="submit" disabled={busy || model === (a.override ?? '')} className="rounded-lg bg-white/10 px-2 text-xs font-semibold hover:bg-white/20 disabled:opacity-40">
              Save
            </button>
          </form>
        ) : (
          <span className="text-xs opacity-45">{a.kind === 'human' ? 'engineer' : 'code'}</span>
        )}
        {err && <p className="mt-1 text-xs text-[#FF8A8E]">{err}</p>}
      </td>
      <td className="py-3">
        {a.optional ? (
          <button
            type="button"
            role="switch"
            aria-checked={a.enabled}
            aria-label={`${a.enabled ? 'Switch off' : 'Switch on'} ${a.name}`}
            disabled={busy}
            onClick={() => put({ agentEnabled: { [a.id]: !a.enabled } })}
            className={`relative h-6 w-11 rounded-full transition-colors ${a.enabled ? 'bg-[#22C55E]' : 'bg-white/20'}`}
          >
            <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${a.enabled ? 'left-[22px]' : 'left-0.5'}`} />
          </button>
        ) : (
          <span title="Required: the safety ordering and human review cannot be switched off" className="inline-flex text-xs opacity-50">
            <Lock aria-hidden className="h-4 w-4" />
            <span className="sr-only">Required</span>
          </span>
        )}
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// one agent
// ---------------------------------------------------------------------------

function AgentDetail({ agent: a, onClose }: { agent: OrchestratedAgent; onClose: () => void }) {
  const [steps, setSteps] = useState<AgentStep[] | null>(null);
  useEffect(() => {
    setSteps(null);
    api<{ steps: AgentStep[] }>(`/agents/agents/${a.id}/steps`)
      .then(r => setSteps(r.steps))
      .catch(() => setSteps([]));
  }, [a.id, a.stats?.steps]);
  const K = KIND[a.kind];
  const st = a.stats;
  return (
    <section className={card}>
      <div className="flex items-start gap-2">
        <K.icon aria-hidden className="mt-1 h-5 w-5 shrink-0" style={{ color: K.color }} />
        <h2 className="font-display text-xl uppercase leading-tight">{a.name}</h2>
        <button type="button" onClick={onClose} className="ml-auto rounded-full px-2 text-sm opacity-60 hover:bg-white/10 hover:opacity-100" aria-label="Close agent details">
          ✕
        </button>
      </div>
      <p className="mt-2 text-sm opacity-85">{a.role}</p>
      <dl className="mt-4 space-y-2 text-sm">
        <div>
          <dt className="text-[11px] uppercase tracking-wider opacity-55">Runs when</dt>
          <dd>{a.requirement}</dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-wider opacity-55">Waits for</dt>
          <dd className="font-mono text-xs">{a.dependsOn.length ? a.dependsOn.join(', ') : a.id === 'planner' ? '— (runs first)' : 'the planner only'}</dd>
        </div>
        {a.model && (
          <div>
            <dt className="text-[11px] uppercase tracking-wider opacity-55">Model</dt>
            <dd className="font-mono text-xs">
              {a.model} {a.override ? '(override)' : `(${a.tier} tier default)`}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-[11px] uppercase tracking-wider opacity-55">Guardrail</dt>
          <dd className="text-xs opacity-80">{a.guardrail}</dd>
        </div>
        {st && (
          <div>
            <dt className="text-[11px] uppercase tracking-wider opacity-55">Record</dt>
            <dd className="text-xs">
              {st.steps} runs · {pct(st.done, st.steps)} ok · {pct(st.fallback, st.steps)} rule fallback · {st.errors} errors
              {st.tokensIn + st.tokensOut > 0 && ` · ${(st.tokensIn + st.tokensOut).toLocaleString('en-IN')} tokens`}
              {st.lastAt && ` · last ${ago(st.lastAt)}`}
            </dd>
          </div>
        )}
      </dl>

      <h3 className="mt-5 text-xs uppercase tracking-wider opacity-60">Recent work</h3>
      {!steps ? (
        <Loader2 aria-label="Loading" className="mt-2 h-4 w-4 animate-spin" />
      ) : !steps.length ? (
        <p className="mt-2 text-sm opacity-60">Not run yet.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {steps.map(s => (
            <li key={`${s.runId}`} className="rounded-xl bg-black/30 p-3 text-sm">
              <a href={`#/ops?run=${s.runId}`} className="flex items-center gap-2 text-xs hover:underline">
                <span className="h-2 w-2 rounded-full" style={{ background: STEP_STYLE[s.status].color }} />
                <span className="font-semibold">Run #{s.runId}</span>
                <span className="min-w-0 flex-1 truncate opacity-70">{s.runTitle}</span>
                <ArrowRight aria-hidden className="h-3.5 w-3.5 shrink-0 opacity-60" />
              </a>
              {s.reasoning && <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-xs opacity-75">{s.reasoning}</p>}
              <p className="mt-1 font-mono text-[10px] opacity-45">
                {fmtUnix(s.startedAt)}
                {s.model ? ` · ${s.model}` : ''}
                {s.fallback ? ` · ${s.fallback}` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// automation
// ---------------------------------------------------------------------------

function Automation({ data, onChanged }: { data: Orchestration; onChanged: () => void }) {
  const s = data.settings;
  const [cooldown, setCooldown] = useState(String(s.autoCooldownS));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setCooldown(String(s.autoCooldownS)), [s.autoCooldownS]);
  const put = async (body: unknown) => {
    setBusy(true);
    setErr(null);
    try {
      await api('/agents/settings', { method: 'PUT', body });
      onChanged();
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };
  const toggleTrigger = (t: AutoTrigger) => put({ autoTriggers: s.autoTriggers.includes(t) ? s.autoTriggers.filter(x => x !== t) : [...s.autoTriggers, t] });

  return (
    <section className={card}>
      <div className="flex items-center gap-2">
        <Zap aria-hidden className="h-5 w-5 text-[#F2A900]" />
        <h2 className="font-display text-xl uppercase">Automation</h2>
        <button
          type="button"
          role="switch"
          aria-checked={s.autoInvestigate}
          aria-label="Auto-investigate"
          disabled={busy}
          onClick={() => put({ autoInvestigate: !s.autoInvestigate })}
          className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${s.autoInvestigate ? 'bg-[#22C55E] text-black' : 'border border-white/20'}`}
        >
          <Power aria-hidden className="h-3.5 w-3.5" /> {s.autoInvestigate ? 'On' : 'Off'}
        </button>
      </div>
      <p className="mt-2 text-sm opacity-70">When on, a fault investigation starts by itself for live-fleet events that match:</p>
      <ul className="mt-3 space-y-2">
        {data.triggers.map(t => (
          <li key={t}>
            <label className={`flex items-center gap-3 text-sm ${s.autoInvestigate ? '' : 'opacity-50'}`}>
              <input type="checkbox" checked={s.autoTriggers.includes(t)} disabled={busy} onChange={() => toggleTrigger(t)} className="h-4 w-4 accent-[#E31E24]" />
              {TRIGGER_LABEL[t]}
            </label>
          </li>
        ))}
      </ul>
      <form
        onSubmit={e => {
          e.preventDefault();
          void put({ autoCooldownS: Number(cooldown) });
        }}
        className="mt-4 flex items-end gap-2 text-sm"
      >
        <label className="flex-1">
          <span className="opacity-70">At most one run per motor every</span>
          <span className="mt-1 flex items-center gap-2">
            <input type="number" min={10} max={3600} value={cooldown} onChange={e => setCooldown(e.target.value)} className="w-24 rounded-xl border border-white/15 bg-black/40 px-3 py-1.5 font-mono" />
            seconds
          </span>
        </label>
        <button type="submit" disabled={busy || cooldown === String(s.autoCooldownS)} className={`${btn} bg-white/10 py-1.5 hover:bg-white/20`}>
          Save
        </button>
      </form>
      {err && <p role="alert" className="mt-2 text-sm text-[#FF8A8E]">{err}</p>}
      <p className="mt-4 text-xs opacity-55">Each Gemini agent in a run is one model call, so auto-investigate uses your quota. Up to 4 runs at a time.</p>
    </section>
  );
}
