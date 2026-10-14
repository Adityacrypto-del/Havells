import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Building2, CalendarClock, Check, CheckCircle2, ExternalLink, Loader2, MapPin, OctagonX, Phone, PhoneCall, RefreshCw } from 'lucide-react';
import { api, ApiError, causeLabel, fmtTime, SEVERITY_STYLE, type Incident, type Severity } from '../lib/api';
import { useAuth } from '../hooks/useAuth';
import IncidentTimeline from './IncidentTimeline';

const POLL_MS = 10_000;
const ORDER: Severity[] = ['emergency', 'critical', 'warning', 'info'];

function mapsLink(i: Incident) {
  const q = i.lat !== null && i.lng !== null ? `${i.lat},${i.lng}` : `${i.address}, ${i.city} ${i.pincode}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

function IncidentCard({ i, onChanged }: { i: Incident; onChanged: () => void }) {
  const s = SEVERITY_STYLE[i.severity];
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [visitAt, setVisitAt] = useState('');
  const [note, setNote] = useState('');
  const [panel, setPanel] = useState<'schedule' | 'resolve' | null>(null);

  const act = async (action: string, body: unknown = {}) => {
    setBusy(action);
    setMsg(null);
    try {
      const r = await api<{ call?: { mode: string; ok: boolean; message: string } }>(`/service/incidents/${i.id}/${action}`, { body });
      if (r.call) setMsg(r.call.ok ? (r.call.mode === 'dry-run' ? 'Dry run: call logged, not dialled.' : 'Call placed.') : r.call.message);
      setPanel(null);
      onChanged();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Action failed');
    } finally {
      setBusy(null);
    }
  };

  const btn = 'inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold transition-colors disabled:opacity-50';
  const resolved = i.status === 'resolved';

  return (
    <li className={`rounded-3xl border bg-[#17171A] p-5 sm:p-6 ${resolved ? 'border-white/5 opacity-60' : 'border-white/10'}`} style={{ borderLeft: `4px solid ${s.bg}` }}>
      <div className="flex flex-wrap items-start gap-3">
        <span className="rounded-full px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider" style={{ background: s.bg, color: i.severity === 'emergency' ? '#fff' : '#111' }}>
          {s.label}
        </span>
        {i.motor_stopped ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-[#E31E24]/20 px-2.5 py-0.5 text-xs font-semibold text-[#FF8A8E]">
            <OctagonX aria-hidden className="h-3.5 w-3.5" /> Motor stopped by Loop 1
          </span>
        ) : null}
        {i.source !== 'device' && (
          <span className="rounded-full border border-white/20 px-2.5 py-0.5 text-[10px] uppercase tracking-wider opacity-70">{i.source === 'replay' ? 'Recorded replay' : 'Simulated'}</span>
        )}
        {!i.havells_notified && <span className="rounded-full border border-white/20 px-2.5 py-0.5 text-[10px] uppercase tracking-wider opacity-70">Early warning</span>}
        <span className="ml-auto font-mono text-xs opacity-60">
          {i.ticket} · {i.status}
        </span>
      </div>

      <h3 className="mt-3 text-lg font-semibold">{causeLabel(i.cause)}</h3>
      <p className="mt-1 text-sm opacity-75">
        {i.evidence}
        {i.confidence !== null && ` · confidence ${Math.round(i.confidence * 100)}%`} · {i.event_count} report{i.event_count === 1 ? '' : 's'}
      </p>

      <div className="mt-4 grid gap-4 rounded-2xl bg-black/30 p-4 text-sm sm:grid-cols-2">
        <div>
          <p className="font-semibold">{i.customer_name}</p>
          <a href={`tel:${i.customer_phone}`} className="mt-1 flex items-center gap-1.5 opacity-80 hover:opacity-100">
            <Phone aria-hidden className="h-3.5 w-3.5" /> {i.customer_phone}
          </a>
          {i.device_serial && <p className="mt-1 text-xs opacity-60">Serial {i.device_serial}</p>}
        </div>
        <div>
          <p className="flex items-start gap-1.5">
            <MapPin aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {i.address}, {i.city} <strong>{i.pincode}</strong>
            </span>
          </p>
          <a href={mapsLink(i)} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-xs text-[#8FB0F5] hover:underline">
            Open in Maps <ExternalLink aria-hidden className="h-3 w-3" />
          </a>
        </div>
      </div>

      {i.visit_at && <p className="mt-3 text-sm text-[#F5C542]">Visit scheduled: {fmtTime(i.visit_at)}</p>}
      {i.resolution && <p className="mt-3 text-sm text-[#4ADE80]">Resolution: {i.resolution}</p>}

      {!resolved && (
        <div className="mt-4 flex flex-wrap gap-2">
          {i.status === 'open' && (
            <button type="button" disabled={!!busy} onClick={() => act('ack')} className={`${btn} bg-white/10 hover:bg-white/20`}>
              {busy === 'ack' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check aria-hidden className="h-3.5 w-3.5" />} Acknowledge
            </button>
          )}
          <button type="button" onClick={() => setPanel(panel === 'schedule' ? null : 'schedule')} className={`${btn} bg-white/10 hover:bg-white/20`} aria-expanded={panel === 'schedule'}>
            <CalendarClock aria-hidden className="h-3.5 w-3.5" /> Schedule visit
          </button>
          <button type="button" disabled={!!busy} onClick={() => act('call')} className={`${btn} bg-[#5B8DEF]/25 text-[#C7D7FB] hover:bg-[#5B8DEF]/40`}>
            {busy === 'call' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PhoneCall aria-hidden className="h-3.5 w-3.5" />} Call customer (voice agent)
          </button>
          <button type="button" onClick={() => setPanel(panel === 'resolve' ? null : 'resolve')} className={`${btn} bg-[#22C55E]/20 text-[#86EFAC] hover:bg-[#22C55E]/30`} aria-expanded={panel === 'resolve'}>
            <CheckCircle2 aria-hidden className="h-3.5 w-3.5" /> Resolve
          </button>
        </div>
      )}

      {panel === 'schedule' && (
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void act('schedule', { visitAt });
          }}
        >
          <label className="flex flex-col gap-1 text-xs">
            Visit date & time
            <input type="datetime-local" required value={visitAt} onChange={e => setVisitAt(e.target.value)} className="rounded-lg border border-white/20 bg-black/40 px-2 py-1.5 text-sm text-white" />
          </label>
          <button type="submit" className={`${btn} bg-white text-[#111]`}>
            Save visit
          </button>
        </form>
      )}
      {panel === 'resolve' && (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void act('resolve', { resolution: note });
          }}
        >
          <label className="flex flex-col gap-1 text-xs">
            What was really wrong / which part was replaced (goes back into training data)
            <textarea required rows={2} value={note} onChange={e => setNote(e.target.value)} className="rounded-lg border border-white/20 bg-black/40 p-2 text-sm text-white" />
          </label>
          <button type="submit" className={`${btn} self-start bg-[#22C55E] text-[#06210F]`}>
            Mark resolved
          </button>
        </form>
      )}
      {msg && (
        <p className="mt-3 text-xs opacity-80" aria-live="polite">
          {msg}
        </p>
      )}

      <details className="mt-4">
        <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider opacity-70">Timeline &amp; policy decisions ({i.log.length})</summary>
        <div className="mt-3">
          <IncidentTimeline log={i.log} />
        </div>
      </details>
    </li>
  );
}

export default function ServiceDashboard() {
  const { user, loading, callsConfigured } = useAuth();
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [early, setEarly] = useState(false);
  const [filter, setFilter] = useState<Severity | 'all'>('all');
  const [error, setError] = useState<string | null>(null);
  const [updated, setUpdated] = useState<Date | null>(null);

  useEffect(() => {
    if (!loading && !user) window.location.hash = '#/login?role=service';
    if (!loading && user?.role === 'customer') window.location.hash = '#/customer';
  }, [user, loading]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ incidents: Incident[] }>(`/service/incidents${early ? '?include=early' : ''}`);
      setIncidents(r.incidents);
      setUpdated(new Date());
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load incidents');
    }
  }, [early]);

  useEffect(() => {
    if (user?.role !== 'service') return;
    void load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [user, load]);

  if (!user || user.role !== 'service') return <div className="min-h-[60vh] bg-[#0E0E10]" />;
  const c = user.center;
  const open = incidents.filter(i => i.status !== 'resolved');
  const counts = ORDER.map(sv => [sv, open.filter(i => i.severity === sv).length] as const);
  const shown = (filter === 'all' ? incidents : incidents.filter(i => i.severity === filter)).slice().sort((a, b) => {
    if ((a.status === 'resolved') !== (b.status === 'resolved')) return a.status === 'resolved' ? 1 : -1;
    return ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity);
  });

  return (
    <section className="min-h-[calc(100svh-56px)] bg-[#0E0E10] px-4 py-10 text-[#F6F4EF] sm:px-8 sm:py-14">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-[#E31E24]">Havells service dashboard</p>
            <h1 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">{c?.name ?? 'Service centre'}</h1>
            {c && (
              <p className="mt-2 flex items-center gap-2 text-sm opacity-70">
                <Building2 aria-hidden className="h-4 w-4" /> {c.city}, {c.state} · serves PIN {c.pincodes.split(',').join(', ')}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3 text-xs opacity-70">
            {updated && <span>Updated {updated.toLocaleTimeString('en-IN')}</span>}
            <button type="button" onClick={load} aria-label="Refresh" className="grid h-9 w-9 place-items-center rounded-full bg-white/10 hover:bg-white/20">
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </header>

        {!callsConfigured && (
          <p className="rounded-xl border border-[#F2A900]/40 bg-[#F2A900]/10 px-4 py-3 text-sm text-[#F5C542]">
            Calls are in dry-run mode. Set ELEVENLABS_API_KEY and ELEVENLABS_AGENT_PHONE_NUMBER_ID on the server to dial through Twilio.
          </p>
        )}
        {error && (
          <p role="alert" className="rounded-xl bg-[#E31E24]/15 px-4 py-3 text-sm text-[#FF8A8E]">
            {error}
          </p>
        )}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {counts.map(([sv, n]) => (
            <button
              key={sv}
              type="button"
              onClick={() => setFilter(filter === sv ? 'all' : sv)}
              aria-pressed={filter === sv}
              className={`rounded-2xl border p-4 text-left transition-colors ${filter === sv ? 'border-white/40 bg-white/10' : 'border-white/10 bg-white/[0.03] hover:border-white/25'}`}
            >
              <span className="block text-xs font-semibold uppercase tracking-wider" style={{ color: SEVERITY_STYLE[sv].bg }}>
                {SEVERITY_STYLE[sv].label}
              </span>
              <span className="mt-1 block font-display text-4xl">{n}</span>
              <span className="text-xs opacity-60">open</span>
            </button>
          ))}
        </div>

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={early} onChange={e => setEarly(e.target.checked)} className="h-4 w-4 accent-[#E31E24]" />
          Also show early warnings (customer popup only, Havells not yet notified)
        </label>

        {shown.length === 0 ? (
          <p className="rounded-3xl border border-white/10 p-8 text-center text-sm opacity-70">
            Nothing here. Incidents appear when a motor in your PIN codes stops or a fault pattern builds.
          </p>
        ) : (
          <ul className="flex flex-col gap-4">
            {shown.map(i => (
              <IncidentCard key={i.id} i={i} onChanged={load} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
