import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, Bot, Brain, Check, Cpu, Loader2, Pencil, Share2, Square, User, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import {
  duration,
  human,
  RUN_STYLE,
  STEP_STYLE,
  URGENCY_LABEL,
  type AgentInfo,
  type CausalGraph,
  type Overview,
  type Run,
  type Step,
} from '../../lib/agents';
import DagView, { type DagEdge, type DagNode } from './DagView';

const KIND_ICON = { llm: Brain, deterministic: Cpu, human: User } as const;
const KIND_LABEL = { llm: 'Gemini', deterministic: 'Deterministic', human: 'Human' } as const;

type O = Record<string, unknown>;
const pct = (x: unknown) => `${Math.round(Number(x ?? 0) * 100)}%`;

function Panel({ title, icon, children, right }: { title: string; icon?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="rounded-3xl border border-white/10 bg-[#17171A] p-5 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {icon}
        <h3 className="font-display text-xl uppercase tracking-tight">{title}</h3>
        {right && <div className="ml-auto">{right}</div>}
      </div>
      {children}
    </section>
  );
}

function Reasoning({ text }: { text: string | null }) {
  if (!text) return <p className="text-sm opacity-60">No reasoning recorded yet.</p>;
  return <p className="whitespace-pre-wrap text-sm leading-relaxed text-white/85">{text}</p>;
}

// ---------------------------------------------------------------------------
// per-agent output
// ---------------------------------------------------------------------------

function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
      {items.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-3 border-b border-white/5 pb-1.5">
          <dt className="opacity-60">{k}</dt>
          <dd className="text-right font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Bar({ label, value, color = '#E31E24' }: { label: string; value: number; color?: string }) {
  return (
    <li className="text-sm">
      <div className="flex justify-between">
        <span>{label}</span>
        <span className="font-mono opacity-70">{pct(value)}</span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-white/10">
        <div className="h-1.5 rounded-full" style={{ width: pct(Math.min(1, value)), background: color }} />
      </div>
    </li>
  );
}

function Actions({ o }: { o: O }) {
  const actions = (o.actions as { who?: string; step?: string; action?: string; priority?: string; why: string }[]) ?? [];
  return (
    <ul className="space-y-2">
      {actions.map((a, i) => (
        <li key={i} className="rounded-xl bg-black/30 px-3 py-2 text-sm">
          <span className="mr-2 rounded-full bg-white/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider">{a.who ?? human(a.priority ?? '')}</span>
          {a.step ?? a.action}
          <span className="mt-0.5 block text-xs opacity-60">{a.why}</span>
        </li>
      ))}
      {!actions.length && <li className="text-sm opacity-60">No actions.</li>}
    </ul>
  );
}

function AgentOutput({ step }: { step: Step }) {
  const o = step.output ?? {};
  switch (step.agent) {
    case 'sensor_health':
      return <Facts items={[['State', String(o.state)], ['Score', String(o.score)], ['Windows', `${o.windows} (${o.badWindows} failed checks)`], ['At event', human(String(o.qualityAtEvent))]]} />;
    case 'trend':
      return <Facts items={[['Pattern', human(String(o.pattern))], ['Events 24 h', String(o.events24h)], ['Reflex stops', String(o.trips)], ['Same fault before', String(o.sameFault)]]} />;
    case 'ml_models': {
      const x = o.xgboost as { topClass: string | null; meanConfidence: number | null; votes: Record<string, number>; votesNearEvent?: Record<string, number>; nearWindowS?: number; uncertainWindows: number; topFeatures: string[] } | undefined;
      const f = o.isolationForest as { anomalousWindows: number; maxScore: number | null; threshold: number | null } | undefined;
      if (!o.applicable) return <p className="text-sm opacity-70">No model scores: live-fleet motors do not stream the raw signals the models need.</p>;
      if (!x) return <p className="text-sm text-[#F2A900]">Monitoring backend unavailable.</p>;
      const shown = x.votesNearEvent && Object.keys(x.votesNearEvent).length ? x.votesNearEvent : x.votes;
      const total = Object.values(shown).reduce((a, b) => a + b, 0) || 1;
      return (
        <div className="space-y-4">
          <p className="text-xs opacity-60">{shown === x.votes ? 'Votes over all windows' : `Votes within ±${x.nearWindowS} s of the event`}</p>
          <ul className="space-y-2">
            {Object.entries(shown)
              .sort((a, b) => b[1] - a[1])
              .map(([k, v]) => (
                <Bar key={k} label={`XGBoost · ${human(k)} (${v} windows)`} value={v / total} color={k === x.topClass ? '#E31E24' : '#8A8A8E'} />
              ))}
          </ul>
          <Facts
            items={[
              ['Windows', String(o.windows)],
              ['Mean confidence', x.meanConfidence !== null ? pct(x.meanConfidence) : '—'],
              ['Uncertain windows', String(x.uncertainWindows)],
              ['IF anomalous', f ? `${f.anomalousWindows} (max ${f.maxScore ?? '—'})` : '—'],
            ]}
          />
          {x.topFeatures.length > 0 && <p className="font-mono text-xs text-[#8FB0F5]">{x.topFeatures.join(' · ')}</p>}
        </div>
      );
    }
    case 'diagnostic':
      return (
        <div className="space-y-4">
          <ul className="space-y-2">
            <Bar label={human(String(o.fault_code))} value={Number(o.confidence)} />
            {((o.alternatives as { fault_code: string; confidence: number }[]) ?? []).map(a => (
              <Bar key={a.fault_code} label={human(a.fault_code)} value={a.confidence} color="#8A8A8E" />
            ))}
          </ul>
          {((o.evidence as { feature: string; observation: string }[]) ?? []).length > 0 && (
            <ul className="space-y-1 text-sm">
              {(o.evidence as { feature: string; observation: string }[]).map((e, i) => (
                <li key={i}>
                  <span className="font-mono text-xs text-[#8FB0F5]">{e.feature}</span> {e.observation}
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    case 'root_cause':
      return (
        <ul className="space-y-2">
          {((o.ranked as { node: string; probability: number; explains: string[]; why?: string }[]) ?? []).map(r => (
            <Bar key={r.node} label={`${r.node} · explains ${r.explains.join(', ') || 'nothing observed'}`} value={r.probability} />
          ))}
        </ul>
      );
    case 'fleet_similarity':
      return <Facts items={[['Similar events (7 d)', String(o.total)], ['On this motor', String(o.sameDevice)], ['Motors', ((o.devices as string[]) ?? []).join(', ') || '—'], ['Reviewed', String(((o.reviewed as unknown[]) ?? []).length)]]} />;
    case 'safety_gate':
      return (
        <div className="space-y-3">
          <p className="inline-flex items-center gap-2 rounded-full px-3 py-1 text-sm font-semibold" style={{ background: o.allowed ? '#22C55E22' : '#E31E2422', color: o.allowed ? '#86EFAC' : '#FF8A8E' }}>
            {human(String(o.action))} · {o.allowed ? 'allowed' : 'not allowed'}
          </p>
          <p className="font-mono text-xs opacity-70">{((o.reasons as string[]) ?? []).join(', ')}</p>
        </div>
      );
    case 'recommendation':
      return <RecommendationView o={o} />;
    case 'ticket':
      return <Facts items={[['Ticket', `#${o.ticketId}`], ['Urgency', URGENCY_LABEL[String(o.urgency)] ?? String(o.urgency)]]} />;
    case 'hitl':
      return step.status === 'awaiting' ? <p className="text-sm text-[#F2A900]">Waiting for a service engineer: see the review panel.</p> : <Facts items={[['Decision', String(o.decision)], ['Reviewer', String(o.reviewer)], ['Confirmed fault', o.confirmedFault ? human(String(o.confirmedFault)) : '—']]} />;
    case 'learning':
      return <Facts items={[['Review', `#${o.reviewId}`], ['Training label', o.labelId ? `#${o.labelId}` : 'none'], ['Model agreed', o.agreed === null ? '—' : o.agreed ? 'yes' : 'no'], ['New labels', `${o.newLabels} / ${o.retrainAfter}${o.retrainDue ? ' · retrain due' : ''}`]]} />;
    case 'fleet_analyst':
      return <FleetReport o={o} />;
    case 'planner':
      return <p className="text-sm opacity-70">The plan is shown as the agent dependency graph above.</p>;
    default:
      return null;
  }
}

function RecommendationView({ o }: { o: O }) {
  return (
    <div className="space-y-4">
      <p className="text-sm">
        Urgency <strong className="text-[#F2A900]">{URGENCY_LABEL[String(o.urgency)] ?? String(o.urgency)}</strong>
        {((o.parts as string[]) ?? []).length > 0 && <> · parts: {(o.parts as string[]).join(', ')}</>}
      </p>
      <Actions o={o} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-white/10 p-3 text-sm">
          <p className="mb-1 text-xs uppercase tracking-wider opacity-60">Customer message</p>
          {String(o.customer_message ?? '')}
        </div>
        <div className="rounded-xl border border-white/10 p-3 text-sm">
          <p className="mb-1 text-xs uppercase tracking-wider opacity-60">Technician summary</p>
          {String(o.technician_summary ?? '')}
        </div>
      </div>
    </div>
  );
}

const RISK_COLOR: Record<string, string> = { high: '#E31E24', medium: '#F2A900', low: '#22C55E' };
function FleetReport({ o }: { o: O }) {
  return (
    <div className="space-y-4">
      <p className="text-base font-semibold">{String(o.headline ?? '')}</p>
      <ul className="space-y-2">
        {((o.at_risk as { device: string; risk: string; why: string }[]) ?? []).map(r => (
          <li key={r.device} className="flex items-start gap-3 rounded-xl bg-black/30 px-3 py-2 text-sm">
            <span className="mt-0.5 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase" style={{ background: RISK_COLOR[r.risk], color: r.risk === 'high' ? '#fff' : '#111' }}>
              {r.risk}
            </span>
            <span>
              <strong>{r.device}</strong> <span className="opacity-70">{r.why}</span>
            </span>
          </li>
        ))}
      </ul>
      {((o.patterns as string[]) ?? []).length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm opacity-85">
          {(o.patterns as string[]).map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}
      <Actions o={o} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// graphs
// ---------------------------------------------------------------------------

function planGraph(run: Run, agents: Map<string, AgentInfo>): { nodes: DagNode[]; edges: DagEdge[] } {
  const steps = new Map(run.steps.map(s => [s.agent, s]));
  const nodeFor = (id: string): DagNode => {
    const s = steps.get(id);
    const st = STEP_STYLE[s?.status ?? 'pending'];
    const a = agents.get(id);
    return {
      id,
      label: a?.name.replace(/ agent$/i, '') ?? id,
      sub: `${a ? KIND_LABEL[a.kind] : ''} · ${st.label}`,
      color: st.color,
      dashed: !s,
      pulse: s?.status === 'running' || s?.status === 'awaiting',
    };
  };
  if (run.workflow === 'fleet_review' || !run.plan) {
    const tasks = run.plan?.tasks ?? [];
    return { nodes: tasks.map(t => nodeFor(t.agent)), edges: tasks.flatMap(t => t.dependsOn.map(d => ({ from: d, to: t.agent, active: true }))) };
  }
  const nodes = [nodeFor('planner'), ...run.plan.tasks.map(t => nodeFor(t.agent))];
  const edges: DagEdge[] = run.plan.tasks.flatMap(t =>
    t.dependsOn.length ? t.dependsOn.map(d => ({ from: d, to: t.agent, active: true })) : [{ from: 'planner', to: t.agent, active: true }],
  );
  return { nodes, edges };
}

const CAUSAL_COLOR: Record<string, string> = { evidence: '#8FB0F5', observed: '#F2A900', inferred: '#E31E24', candidate: '#8A8A8E', ruled_out: '#55555A' };

function causalGraph(g: CausalGraph): { nodes: DagNode[]; edges: DagEdge[] } {
  return {
    nodes: g.nodes.map(n => ({
      id: n.id,
      label: n.kind === 'evidence' ? n.label : `${n.id} · ${n.label}`,
      sub: `${human(n.kind)} · ${human(n.status)}`,
      color: n.kind === 'evidence' ? CAUSAL_COLOR.evidence : CAUSAL_COLOR[n.status],
      dashed: n.status === 'ruled_out' || n.status === 'candidate',
      dim: n.status === 'ruled_out',
    })),
    edges: g.edges.map(e => ({ from: e.from, to: e.to, active: e.active, color: e.active ? (e.from.startsWith('ev:') ? '#8FB0F5' : '#FF6B70') : undefined })),
  };
}

// ---------------------------------------------------------------------------
// human review
// ---------------------------------------------------------------------------

function ReviewPanel({ run, faultTypes }: { run: Run; faultTypes: Overview['faultTypes'] }) {
  const p = run.pending ?? {};
  const rec = (p.recommendation as O) ?? {};
  const dx = p.diagnosis as { fault_code?: string } | null;
  const [confirmed, setConfirmed] = useState(dx?.fault_code && dx.fault_code !== 'healthy' ? dx.fault_code : '');
  const [urgency, setUrgency] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (decision: 'approve' | 'edit' | 'reject', e?: FormEvent) => {
    e?.preventDefault();
    setBusy(decision);
    setErr(null);
    try {
      await api(`/agents/runs/${run.id}/review`, { body: { decision, confirmedFault: confirmed || null, urgency: decision === 'edit' ? urgency || null : null, notes } });
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : 'Review failed');
    } finally {
      setBusy(null);
    }
  };
  const field = 'mt-1 w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm';

  return (
    <Panel title={`Human review · ticket #${String(p.ticketId ?? '')}`} icon={<User aria-hidden className="h-5 w-5 text-[#F2A900]" />}>
      <p className="mb-4 text-sm opacity-75">{String(p.question ?? '')} Nothing reaches the customer until you decide.</p>
      <RecommendationView o={rec} />
      <form onSubmit={e => submit('approve', e)} className="mt-5 grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          What was really wrong
          <select value={confirmed} onChange={e => setConfirmed(e.target.value)} className={field}>
            <option value="">Not confirmed yet</option>
            {faultTypes
              .filter(f => f.code !== 'healthy')
              .map(f => (
                <option key={f.code} value={f.code}>
                  {f.name}
                </option>
              ))}
          </select>
        </label>
        <label className="text-sm">
          Change urgency (edit)
          <select value={urgency} onChange={e => setUrgency(e.target.value)} className={field}>
            <option value="">Keep {URGENCY_LABEL[String(rec.urgency)] ?? 'as proposed'}</option>
            {Object.entries(URGENCY_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm sm:col-span-2">
          Notes
          <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} maxLength={1000} className={field} placeholder="What you found or why you changed it" />
        </label>
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <button type="submit" disabled={!!busy} className="inline-flex items-center gap-1.5 rounded-full bg-[#22C55E] px-4 py-2 text-sm font-semibold text-black disabled:opacity-50">
            {busy === 'approve' ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : <Check aria-hidden className="h-4 w-4" />} Approve
          </button>
          <button type="button" disabled={!!busy || (!urgency && !notes.trim())} onClick={() => submit('edit')} className="inline-flex items-center gap-1.5 rounded-full bg-[#F2A900] px-4 py-2 text-sm font-semibold text-black disabled:opacity-50">
            {busy === 'edit' ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : <Pencil aria-hidden className="h-4 w-4" />} Approve with edits
          </button>
          <button type="button" disabled={!!busy} onClick={() => submit('reject')} className="inline-flex items-center gap-1.5 rounded-full border border-white/25 px-4 py-2 text-sm font-semibold disabled:opacity-50">
            {busy === 'reject' ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : <X aria-hidden className="h-4 w-4" />} Reject
          </button>
        </div>
        {err && <p role="alert" className="text-sm text-[#FF8A8E] sm:col-span-2">{err}</p>}
      </form>
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

export default function RunDetail({ run, overview }: { run: Run; overview: Overview }) {
  const agents = useMemo(() => new Map(overview.agents.map(a => [a.id, a])), [overview.agents]);
  const graph = useMemo(() => planGraph(run, agents), [run, agents]);
  const [selected, setSelected] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => setSelected(null), [run.id]);

  // follow the latest step unless the operator picked one
  const shown = selected ?? [...run.steps].sort((a, b) => (b.finishedAt ?? Infinity) - (a.finishedAt ?? Infinity) || b.startedAt - a.startedAt)[0]?.agent ?? null;
  const step = run.steps.find(s => s.agent === shown) ?? null;
  const task = run.plan?.tasks.find(t => t.agent === shown);
  const info = shown ? agents.get(shown) : undefined;
  const causal = run.steps.find(s => s.agent === 'root_cause' && s.output)?.output?.graph as CausalGraph | undefined;
  const causalView = useMemo(() => (causal ? causalGraph(causal) : null), [causal]);
  const planner = run.steps.find(s => s.agent === 'planner');
  const st = RUN_STYLE[run.status];
  const sum = (run.summary ?? {}) as O;

  const cancel = async () => {
    setCancelling(true);
    await api(`/agents/runs/${run.id}/cancel`, { body: {} }).catch(() => undefined);
    setCancelling(false);
  };

  return (
    <div className="space-y-5">
      <header className="rounded-3xl border border-white/10 bg-[#17171A] p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider text-black" style={{ background: st.color }}>
            {st.label}
          </span>
          <span className="font-mono text-xs opacity-60">
            Run #{run.id} · {run.workflow === 'fleet_review' ? 'Fleet review' : 'Fault investigation'} · {run.trigger}
            {run.startedBy ? ` · ${run.startedBy.replace(/^service:\d+ /, '')}` : ''} · {duration(run.createdAt, run.finishedAt)}
          </span>
          {(run.status === 'running' || run.status === 'awaiting_approval') && (
            <button type="button" onClick={cancel} disabled={cancelling} className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-white/20 px-3 py-1.5 text-xs font-semibold hover:bg-white/10 disabled:opacity-50">
              <Square aria-hidden className="h-3.5 w-3.5" /> Cancel run
            </button>
          )}
        </div>
        <h2 className="mt-3 text-2xl font-semibold">{run.title}</h2>
        {run.eventId && (
          <p className="mt-1 text-sm opacity-70">
            Live fault event #{run.eventId}
            {run.deviceId ? ` on ${run.deviceId}` : ''}
          </p>
        )}
        {run.error && (
          <p role="alert" className="mt-3 flex items-start gap-2 rounded-xl bg-[#E31E24]/15 px-3 py-2 text-sm text-[#FF8A8E]">
            <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> {run.error}
          </p>
        )}
        {run.workflow === 'fault_investigation' && Object.keys(sum).length > 0 && (
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
            {(
              [
                ['Diagnosis', sum.diagnosis ? `${human(String((sum.diagnosis as O).fault))} ${pct((sum.diagnosis as O).confidence)}` : '—'],
                ['Root cause', sum.rootCause ? `${(sum.rootCause as O).node} ${pct((sum.rootCause as O).probability)}` : '—'],
                ['Safety gate', sum.safety ? human(String(sum.safety)) : '—'],
                ['Urgency', sum.urgency ? URGENCY_LABEL[String(sum.urgency)] : '—'],
                ['Ticket', sum.ticketId ? `#${sum.ticketId}` : '—'],
                ['Review', sum.review ? String(sum.review) : '—'],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-xl bg-black/30 px-3 py-2">
                <dt className="text-[11px] uppercase tracking-wider opacity-55">{k}</dt>
                <dd className="mt-0.5 font-semibold">{v}</dd>
              </div>
            ))}
          </dl>
        )}
      </header>

      {run.status === 'awaiting_approval' && <ReviewPanel run={run} faultTypes={overview.faultTypes} />}

      {run.workflow === 'fault_investigation' && (
        <Panel
          title="1 · Orchestrator reasoning"
          icon={<Brain aria-hidden className="h-5 w-5 text-[#8FB0F5]" />}
          right={planner?.model ? <span className="font-mono text-xs opacity-60">{planner.model}</span> : planner?.fallback ? <span className="text-xs text-[#F2A900]">{planner.fallback}</span> : null}
        >
          {planner ? (
            <div className="space-y-4">
              <Reasoning text={planner.reasoning} />
              {run.plan && run.plan.hypotheses.length > 0 && (
                <div>
                  <p className="mb-1 text-xs uppercase tracking-wider opacity-60">Hypotheses</p>
                  <ol className="list-decimal space-y-1 pl-5 text-sm">
                    {run.plan.hypotheses.map((h, i) => (
                      <li key={i}>{h}</li>
                    ))}
                  </ol>
                </div>
              )}
              {run.plan && run.plan.adjustments.length > 0 && (
                <div className="rounded-xl border border-[#F2A900]/40 bg-[#F2A900]/10 p-3 text-sm">
                  <p className="mb-1 text-xs uppercase tracking-wider text-[#F2A900]">Plan checks applied in code</p>
                  <ul className="list-disc space-y-0.5 pl-5 opacity-90">
                    {run.plan.adjustments.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <p className="flex items-center gap-2 text-sm opacity-70">
              <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Planning…
            </p>
          )}
        </Panel>
      )}

      <Panel title={run.workflow === 'fault_investigation' ? '2 · Agent dependency graph' : 'Agent dependency graph'} icon={<Share2 aria-hidden className="h-5 w-5 text-[#22C55E]" />}>
        {graph.nodes.length ? (
          <>
            <DagView label={`Agent dependency graph for run ${run.id}`} nodes={graph.nodes} edges={graph.edges} selected={shown} onSelect={setSelected} />
            <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs opacity-70">
              {(['pending', 'running', 'done', 'fallback', 'awaiting', 'error'] as const).map(k => (
                <span key={k} className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: STEP_STYLE[k].color }} /> {STEP_STYLE[k].label}
                </span>
              ))}
              <span>· Click an agent to see its reasoning.</span>
            </p>
          </>
        ) : (
          <p className="text-sm opacity-70">The graph appears once the planner has built it.</p>
        )}
      </Panel>

      {step && info && (
        <Panel
          title={info.name}
          icon={(() => {
            const I = KIND_ICON[info.kind];
            return <I aria-hidden className="h-5 w-5" style={{ color: STEP_STYLE[step.status].color }} />;
          })()}
          right={
            <span className="font-mono text-xs opacity-60">
              {KIND_LABEL[info.kind]}
              {step.model ? ` · ${step.model}` : ''}
              {step.tokensIn !== null ? ` · ${step.tokensIn}→${step.tokensOut} tok` : ''} · {duration(step.startedAt, step.finishedAt)}
            </span>
          }
        >
          {step.fallback && (
            <p className="mb-3 rounded-xl bg-[#F2A900]/12 px-3 py-2 text-sm text-[#F2C34D]">
              {step.fallback}: the rule-based answer was used.
            </p>
          )}
          {task?.focus && (
            <p className="mb-3 rounded-xl border border-[#8FB0F5]/40 px-3 py-2 text-sm">
              <span className="mr-1 text-xs uppercase tracking-wider text-[#8FB0F5]">Planner focus</span> {task.focus}
            </p>
          )}
          <div className="grid gap-6 lg:grid-cols-2">
            <div>
              <p className="mb-2 text-xs uppercase tracking-wider opacity-60">Reasoning</p>
              {step.status === 'running' ? (
                <p className="flex items-center gap-2 text-sm opacity-70">
                  <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Working…
                </p>
              ) : (
                <Reasoning text={step.reasoning} />
              )}
            </div>
            <div>
              <p className="mb-2 text-xs uppercase tracking-wider opacity-60">Output</p>
              {step.output ? <AgentOutput step={step} /> : <p className="text-sm opacity-60">—</p>}
              {step.output && (
                <details className="mt-3">
                  <summary className="cursor-pointer text-xs opacity-60 hover:opacity-100">Raw output</summary>
                  <pre className="mt-2 max-h-72 overflow-auto rounded-xl bg-black/40 p-3 font-mono text-[11px] leading-relaxed">{JSON.stringify(step.output, null, 2)}</pre>
                </details>
              )}
            </div>
          </div>
          <p className="mt-4 border-t border-white/5 pt-3 text-xs opacity-55">Guardrail: {info.guardrail}</p>
        </Panel>
      )}

      {causalView && (
        <Panel title="3 · Causal dependency graph" icon={<Bot aria-hidden className="h-5 w-5 text-[#E31E24]" />}>
          <p className="mb-3 text-sm opacity-70">Built by the root-cause agent over the fault knowledge graph: measured evidence → symptoms ← root cause → outcome. Edges not in the knowledge graph are rejected in code.</p>
          <DagView label="Causal dependency graph" nodes={causalView.nodes} edges={causalView.edges} />
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs opacity-70">
            {Object.entries(CAUSAL_COLOR).map(([k, c]) => (
              <span key={k} className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: c }} /> {human(k)}
              </span>
            ))}
          </p>
        </Panel>
      )}
    </div>
  );
}
