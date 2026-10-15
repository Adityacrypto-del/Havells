import { useEffect, useState, type FormEvent } from 'react';
import { Brain, Cpu, KeyRound, Loader2, Play, RefreshCw, Trash2, User } from 'lucide-react';
import { api, ApiError, fmtUnix } from '../../lib/api';
import { human, RUN_STYLE, type AgentInfo, type AgentSettings, type MonitorEvent, type OpsEvent, type Overview } from '../../lib/agents';

const SEV_COLOR: Record<string, string> = { info: '#22C55E', warning: '#F2A900', critical: '#F97316', emergency: '#E31E24' };
const card = 'rounded-3xl border border-white/10 bg-[#17171A] p-5 sm:p-6';
const field = 'mt-1 w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm';
const btn = 'inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-semibold transition-colors disabled:opacity-50';

export function useModels(enabled: boolean) {
  const [models, setModels] = useState<{ id: string; label: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    api<{ models: { id: string; label: string }[]; error?: string }>('/agents/models')
      .then(r => {
        setModels(r.models);
        setError(r.error ?? null);
      })
      .catch(() => setError('Could not list models'));
  }, [enabled]);
  return { models, error };
}

// ---------------------------------------------------------------------------
// start a workflow
// ---------------------------------------------------------------------------

export function StartPanel({ overview, onStarted }: { overview: Overview; onStarted: (id: number) => void }) {
  const [events, setEvents] = useState<OpsEvent[] | null>(null);
  const [filter, setFilter] = useState<'faults' | 'all'>('faults');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hours, setHours] = useState(24);
  const [mon, setMon] = useState<{ reachable: boolean; url: string; events: MonitorEvent[]; error?: string } | null>(null);
  const loadMon = () => api<NonNullable<typeof mon>>('/agents/monitor/events').then(setMon).catch(() => undefined);
  useEffect(() => {
    void loadMon();
  }, []);

  const load = () =>
    api<{ events: OpsEvent[] }>('/agents/events')
      .then(r => setEvents(r.events))
      .catch(e => setErr(e instanceof ApiError ? e.message : 'Could not load events'));
  useEffect(() => {
    void load();
  }, []);

  const start = async (key: string, body: unknown) => {
    setBusy(key);
    setErr(null);
    try {
      const r = await api<{ id: number }>('/agents/runs', { body });
      onStarted(r.id);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not start the run');
    } finally {
      setBusy(null);
    }
  };

  const shown = (events ?? []).filter(e => filter === 'all' || e.kind !== 'diagnosis');
  const [inv, fleet] = [overview.workflows.find(w => w.id === 'fault_investigation')!, overview.workflows.find(w => w.id === 'fleet_review')!];

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
      <section className={card}>
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-display text-xl uppercase">{inv.name}</h3>
          <button type="button" onClick={load} className="ml-auto grid h-8 w-8 place-items-center rounded-full hover:bg-white/10" aria-label="Refresh events">
            <RefreshCw aria-hidden className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-1 text-sm opacity-70">{inv.description}</p>
        <div role="tablist" aria-label="Event filter" className="mt-4 inline-grid grid-cols-2 gap-1 rounded-xl bg-black/40 p-1 text-xs">
          {(['faults', 'all'] as const).map(f => (
            <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setFilter(f)} className={`rounded-lg px-3 py-1.5 font-semibold ${filter === f ? 'bg-white/15' : 'opacity-60'}`}>
              {f === 'faults' ? 'Stops, warnings, sensor faults' : 'All events'}
            </button>
          ))}
        </div>
        {err && <p role="alert" className="mt-3 text-sm text-[#FF8A8E]">{err}</p>}
        {!events ? (
          <p className="mt-4 flex items-center gap-2 text-sm opacity-70">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Loading live fault events…
          </p>
        ) : !shown.length ? (
          <p className="mt-4 text-sm opacity-70">No fault events yet. Inject one on the Live data page or wait for the fleet to fault.</p>
        ) : (
          <ul className="mt-4 divide-y divide-white/5">
            {shown.map(e => (
              <li key={e.event_id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: SEV_COLOR[e.severity] }} title={e.severity} />
                <span className="font-mono text-xs opacity-60">#{e.event_id}</span>
                <span className="font-semibold">{e.device_id}</span>
                <span className="min-w-0 flex-1 truncate">
                  {e.rule ? human(e.rule) : human(e.kind)}
                  {e.diagnosis && <span className="opacity-60"> · {human(e.diagnosis)}</span>}
                </span>
                <span className="text-xs opacity-50">{fmtUnix(e.ts)}</span>
                {e.run && <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] uppercase tracking-wider opacity-80">run #{e.run}</span>}
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => start(`e${e.event_id}`, { workflow: 'fault_investigation', eventId: e.event_id })}
                  className={`${btn} bg-[#E31E24] px-3 py-1.5 text-xs text-white hover:bg-[#c8181d]`}
                >
                  {busy === `e${e.event_id}` ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : <Play aria-hidden className="h-3.5 w-3.5" />} Investigate
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={`${card} lg:col-span-2 lg:row-start-2`}>
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-display text-xl uppercase">Monitoring backend events</h3>
          <span className="rounded-full border border-white/20 px-2 py-0.5 text-[10px] uppercase tracking-wider opacity-70">Isolation Forest + XGBoost</span>
          <button type="button" onClick={loadMon} className="ml-auto grid h-8 w-8 place-items-center rounded-full hover:bg-white/10" aria-label="Refresh monitoring events">
            <RefreshCw aria-hidden className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-1 text-sm opacity-70">
          Events from the Python monitoring backend (raw signals → data pipeline → trained models). Investigating one copies it and its model windows into the fault database, and the ML-model agent brings the model verdict into the diagnosis.
        </p>
        {!mon ? (
          <p className="mt-4 flex items-center gap-2 text-sm opacity-70">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> Contacting the monitoring backend…
          </p>
        ) : !mon.reachable ? (
          <p className="mt-4 rounded-xl bg-[#F2A900]/12 px-3 py-2 text-sm text-[#F2C34D]">
            Not reachable at <code>{mon.url}</code>. Start it with <code>python -m havells_monitor.backend</code>, then drive a scenario on the Monitoring page.
          </p>
        ) : !mon.events.length ? (
          <p className="mt-4 text-sm opacity-70">No events yet. Run a fault scenario (e.g. jar jam, bearing degradation) on the Monitoring page.</p>
        ) : (
          <ul className="mt-4 divide-y divide-white/5">
            {mon.events.map(e => (
              <li key={`${e.motor_id}:${e.id}`} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: SEV_COLOR[e.severity] ?? '#F2A900' }} title={e.severity} />
                <span className="font-semibold">{e.motor_id}</span>
                <span className="min-w-0 flex-1 truncate">
                  {human(e.type)}
                  {e.message && <span className="opacity-60"> · {e.message}</span>}
                </span>
                <span className="text-xs opacity-50">{new Date(e.ts).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'medium' })}</span>
                {e.importedAs && <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] uppercase tracking-wider opacity-80">event #{e.importedAs}</span>}
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => start(`m${e.motor_id}${e.id}`, { workflow: 'fault_investigation', source: 'monitor', motorId: e.motor_id, monitorEventId: e.id })}
                  className={`${btn} bg-[#E31E24] px-3 py-1.5 text-xs text-white hover:bg-[#c8181d]`}
                >
                  {busy === `m${e.motor_id}${e.id}` ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : <Play aria-hidden className="h-3.5 w-3.5" />} Investigate
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={`${card} h-fit lg:col-start-2 lg:row-start-1`}>
        <h3 className="font-display text-xl uppercase">{fleet.name}</h3>
        <p className="mt-1 text-sm opacity-70">{fleet.description}</p>
        <label className="mt-4 block text-sm">
          Period
          <select value={hours} onChange={e => setHours(Number(e.target.value))} className={field}>
            {[1, 6, 24, 72, 168].map(h => (
              <option key={h} value={h}>
                Last {h < 24 ? `${h} h` : `${h / 24} day${h > 24 ? 's' : ''}`}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={!!busy} onClick={() => start('fleet', { workflow: 'fleet_review', hours })} className={`${btn} mt-4 w-full justify-center bg-[#E31E24] text-white`}>
          {busy === 'fleet' ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : <Play aria-hidden className="h-4 w-4" />} Run fleet review
        </button>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// agents roster
// ---------------------------------------------------------------------------

const KIND = {
  llm: { icon: Brain, label: 'Gemini', color: '#8FB0F5' },
  deterministic: { icon: Cpu, label: 'Deterministic', color: '#22C55E' },
  human: { icon: User, label: 'Human', color: '#F2A900' },
} as const;

function AgentRow({ a, models, onSaved }: { a: AgentInfo; models: { id: string }[]; onSaved: () => void }) {
  const [value, setValue] = useState(a.override ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const K = KIND[a.kind];
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/agents/settings', { method: 'PUT', body: { agentModels: { [a.id]: value.trim() || null } } });
      onSaved();
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="grid gap-3 py-4 md:grid-cols-[1fr_280px]">
      <div>
        <p className="flex flex-wrap items-center gap-2">
          <K.icon aria-hidden className="h-4 w-4" style={{ color: K.color }} />
          <span className="font-semibold">{a.name}</span>
          <span className="rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wider" style={{ borderColor: K.color, color: K.color }}>
            {K.label}
          </span>
          <span className="font-mono text-[11px] opacity-50">{a.id}</span>
        </p>
        <p className="mt-1 text-sm opacity-80">{a.role}</p>
        <p className="mt-1 text-xs opacity-55">Guardrail: {a.guardrail}</p>
      </div>
      {a.kind === 'llm' ? (
        <form onSubmit={save} className="text-sm">
          <label className="block">
            <span className="opacity-60">Model {a.override ? '(override)' : `(${a.tier} default)`}</span>
            <div className="mt-1 flex gap-2">
              <input
                value={value}
                onChange={e => setValue(e.target.value)}
                list="gemini-models"
                placeholder={a.model ?? ''}
                aria-label={`Model for ${a.name}`}
                className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 font-mono text-xs"
              />
              <button type="submit" disabled={busy || value === (a.override ?? '')} className={`${btn} bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20`}>
                Save
              </button>
            </div>
          </label>
          {err && <p role="alert" className="mt-1 text-xs text-[#FF8A8E]">{err}</p>}
          <datalist id="gemini-models">
            {models.map(m => (
              <option key={m.id} value={m.id} />
            ))}
          </datalist>
        </form>
      ) : (
        <p className="self-center text-sm opacity-50">No model: {a.kind === 'human' ? 'a service engineer decides' : 'plain, testable code'}</p>
      )}
    </li>
  );
}

export function AgentsPanel({ overview, onChanged }: { overview: Overview; onChanged: () => void }) {
  const { models } = useModels(overview.settings.gemini.configured);
  return (
    <div className="space-y-5">
      {overview.workflows.map(w => (
        <section key={w.id} className={card}>
          <h3 className="font-display text-xl uppercase">{w.name}</h3>
          <p className="mt-1 text-sm opacity-70">
            {w.description} <span className="opacity-70">Trigger: {w.trigger}.</span>
          </p>
          <ul className="mt-2 divide-y divide-white/5">
            {overview.agents
              .filter(a => a.workflows.includes(w.id))
              .map(a => (
                <AgentRow key={a.id} a={a} models={models} onSaved={onChanged} />
              ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// API keys and models
// ---------------------------------------------------------------------------

export function SettingsPanel({ settings: s, onChanged }: { settings: AgentSettings; onChanged: () => void }) {
  const [key, setKey] = useState('');
  const [fast, setFast] = useState(s.models.fast);
  const [reasoning, setReasoning] = useState(s.models.reasoning);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const { models, error: modelsError } = useModels(s.gemini.configured);

  const put = async (what: string, body: unknown, ok: string) => {
    setBusy(what);
    setMsg(null);
    try {
      await api('/agents/settings', { method: 'PUT', body });
      setMsg({ ok: true, text: ok });
      setKey('');
      onChanged();
    } catch (x) {
      setMsg({ ok: false, text: x instanceof ApiError ? x.message : 'Save failed' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <section className={card}>
        <h3 className="flex items-center gap-2 font-display text-xl uppercase">
          <KeyRound aria-hidden className="h-5 w-5 text-[#F2A900]" /> Gemini API key
        </h3>
        <p className="mt-2 text-sm opacity-75">
          {s.gemini.configured ? (
            <>
              Configured from {s.gemini.source === 'env' ? <code>server/.env</code> : 'this dashboard'} (ends in <span className="font-mono">{s.gemini.hint}</span>).
            </>
          ) : (
            <>Not configured. Agents run their rule-based fallbacks until a key is set.</>
          )}{' '}
          Get a key at Google AI Studio. A key saved here overrides <code>GEMINI_API_KEY</code> in <code>server/.env</code>; it is checked with Google before saving and never sent back to the browser.
        </p>
        <form onSubmit={e => (e.preventDefault(), put('key', { apiKey: key.trim() }, 'Key verified and saved.'))} className="mt-4">
          <label className="block text-sm">
            New key
            <input type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} placeholder="AIza…" className={`${field} font-mono`} />
          </label>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="submit" disabled={!!busy || key.trim().length < 20} className={`${btn} bg-[#E31E24] text-white`}>
              {busy === 'key' && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />} Verify and save
            </button>
            {s.gemini.source === 'dashboard' && (
              <button type="button" disabled={!!busy} onClick={() => put('clear', { clearApiKey: true }, 'Saved key removed.')} className={`${btn} border border-white/20`}>
                <Trash2 aria-hidden className="h-4 w-4" /> Remove saved key
              </button>
            )}
          </div>
        </form>
        {msg && (
          <p role="status" className={`mt-3 text-sm ${msg.ok ? 'text-[#86EFAC]' : 'text-[#FF8A8E]'}`}>
            {msg.text}
          </p>
        )}
      </section>

      <section className={card}>
        <h3 className="flex items-center gap-2 font-display text-xl uppercase">
          <Brain aria-hidden className="h-5 w-5 text-[#8FB0F5]" /> Default models
        </h3>
        <p className="mt-2 text-sm opacity-75">Each Gemini agent uses its tier's model unless it has an override on the Agents tab.</p>
        <form onSubmit={e => (e.preventDefault(), put('models', { models: { fast, reasoning } }, 'Models saved.'))} className="mt-4 space-y-3">
          <label className="block text-sm">
            Fast tier <span className="opacity-60">(diagnostic, recommendation)</span>
            <input value={fast} onChange={e => setFast(e.target.value)} list="gemini-models-settings" className={`${field} font-mono`} />
          </label>
          <label className="block text-sm">
            Reasoning tier <span className="opacity-60">(planner, root cause, fleet analyst)</span>
            <input value={reasoning} onChange={e => setReasoning(e.target.value)} list="gemini-models-settings" className={`${field} font-mono`} />
          </label>
          <datalist id="gemini-models-settings">
            {models.map(m => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </datalist>
          {s.gemini.configured && modelsError && <p className="text-xs text-[#FF8A8E]">{modelsError}</p>}
          {s.gemini.configured && !modelsError && models.length > 0 && <p className="text-xs opacity-60">{models.length} models available to this key.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={!!busy} className={`${btn} bg-white/10 hover:bg-white/20`}>
              Save models
            </button>
            <button type="button" disabled={!!busy} onClick={() => put('reset', { models: { fast: null, reasoning: null } }, 'Reset to defaults.')} className={`${btn} border border-white/20`}>
              Reset to {s.defaults.fast} / {s.defaults.reasoning}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// runs list
// ---------------------------------------------------------------------------

export function RunList({
  runs,
  selected,
  onSelect,
}: {
  runs: { id: number; title: string; status: keyof typeof RUN_STYLE; workflow: string; trigger: string; createdAt: number }[];
  selected: number | null;
  onSelect: (id: number) => void;
}) {
  if (!runs.length) return <p className="rounded-3xl border border-dashed border-white/15 p-6 text-sm opacity-70">No runs yet. Start one from the Start tab.</p>;
  return (
    <ul className="space-y-2">
      {runs.map(r => {
        const st = RUN_STYLE[r.status];
        const sel = r.id === selected;
        return (
          <li key={r.id}>
            <button
              type="button"
              onClick={() => onSelect(r.id)}
              aria-current={sel ? 'true' : undefined}
              className={`w-full rounded-2xl border px-4 py-3 text-left transition-colors ${sel ? 'border-white/40 bg-white/10' : 'border-white/10 bg-[#17171A] hover:border-white/25'}`}
            >
              <span className="flex items-center gap-2 text-xs">
                <span className={`relative h-2 w-2 rounded-full ${r.status === 'running' || r.status === 'awaiting_approval' ? 'chip-pulse' : ''}`} style={{ background: st.color, color: st.color }} />
                <span style={{ color: st.color }} className="font-semibold">
                  {st.label}
                </span>
                <span className="ml-auto font-mono opacity-50">
                  #{r.id} · {r.trigger}
                </span>
              </span>
              <span className="mt-1 block truncate text-sm font-semibold">{r.title}</span>
              <span className="block text-xs opacity-50">
                {r.workflow === 'fleet_review' ? 'Fleet review' : 'Fault investigation'} · {fmtUnix(r.createdAt)}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
