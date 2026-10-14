import { useEffect, useRef, useState } from 'react';
import { AlertOctagon, CircleDot, Database, HardDrive, Power, Radio, ShieldAlert, ShieldCheck, Zap } from 'lucide-react';
import { api, ApiError, faultName, fmtUnix, type DbEvent, type LiveMotor, type LiveSnapshot } from '../lib/api';
import { GRAPH_LABELS, type GraphNode } from '../data/project';
import { href } from '../hooks/useRoute';
import { CalibrateBadge } from './ui';

const HISTORY = 80; // windows kept per motor for the sparkline (20 s)
const FAULT_OPTIONS = ['jar_jam', 'blocked_ventilation', 'imbalance', 'overload', 'bearing_wear', 'sensor_fault'];
const SEV_COLOR: Record<string, string> = { info: '#22C55E', warning: '#F2A900', critical: '#F97316', emergency: '#E31E24' };

type Hist = { temp: number[]; vib: number[]; irms: number[]; rpm: number[] };

function Spark({ data, max, color }: { data: number[]; max: number; color: string }) {
  const W = 200;
  const H = 34;
  const pts = data.map((v, i) => `${((i / Math.max(1, HISTORY - 1)) * W).toFixed(1)},${(H - 2 - Math.min(1, Math.max(0, v / max)) * (H - 4)).toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-8 w-full" aria-hidden>
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function status(m: LiveMotor): { label: string; color: string; icon: typeof ShieldCheck } {
  if (m.phase === 'tripped') return { label: `TRIPPED · ${m.trip?.rule ?? ''}`, color: '#E31E24', icon: AlertOctagon };
  if (m.quality !== 'valid') return { label: `Sensor fault · ${m.quality.replace(/_/g, ' ')}`, color: '#F2A900', icon: ShieldAlert };
  if (m.diagnosis && !m.diagnosis.uncertain)
    return { label: `Fault developing · ${GRAPH_LABELS[m.diagnosis.root as GraphNode] ?? m.diagnosis.root} ${Math.round(m.diagnosis.confidence * 100)}%`, color: '#F97316', icon: ShieldAlert };
  if (m.diagnosis) return { label: 'Unusual reading · uncertain', color: '#F2A900', icon: ShieldAlert };
  if (m.phase === 'off') return { label: 'Idle between batches', color: 'rgba(246,244,239,0.55)', icon: CircleDot };
  return { label: 'Healthy', color: '#22C55E', icon: ShieldCheck };
}

const PHASE_LABEL: Record<string, string> = { off: 'Off', startup: 'Starting', steady: 'Running', shutdown: 'Stopping', tripped: 'Tripped' };

function MotorCard({ m, hist }: { m: LiveMotor; hist: Hist | undefined }) {
  const [fault, setFault] = useState('jar_jam');
  const [sev, setSev] = useState('high');
  const [msg, setMsg] = useState<string | null>(null);
  const st = status(m);
  const Icon = st.icon;
  const f = m.f;

  const post = async (path: string, body: unknown = {}) => {
    setMsg(null);
    try {
      await api(`/live/motors/${m.id}/${path}`, { body });
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Failed');
    }
  };

  const readings = f
    ? [
        { l: 'RPM', v: `${f.rpm.toLocaleString('en-IN')}${f.target ? ` / ${f.target.toLocaleString('en-IN')}` : ''}`, bad: f.target > 0 && f.rpm < 0.3 * f.target, spark: hist?.rpm, max: 24000, c: '#F6F4EF' },
        { l: 'Current', v: `${f.irms.toFixed(2)} A`, bad: f.irms >= 2.4, spark: hist?.irms, max: 6, c: '#5EEAD4' },
        { l: 'Winding', v: `${f.temp.toFixed(1)} °C`, bad: f.temp >= 90, spark: hist?.temp, max: 130, c: '#F97316' },
        { l: 'Vibration', v: `${f.vib.toFixed(3)} g`, bad: f.vib >= 0.9, spark: hist?.vib, max: 1.5, c: '#F5C542' },
      ]
    : [];

  return (
    <article className="flex flex-col gap-3 rounded-3xl border bg-[#17171A] p-4 sm:p-5" style={{ borderColor: m.phase === 'tripped' ? '#E31E24' : 'rgba(255,255,255,0.1)' }}>
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="font-display text-2xl uppercase">{m.id}</h3>
        <span className="rounded-full bg-white/10 px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-wider">{PHASE_LABEL[m.phase]}</span>
        <span className="ml-auto text-xs opacity-60">
          {m.jar} jar · {m.speed.toLocaleString('en-IN')} rpm
        </span>
      </header>

      <p className="flex items-center gap-2 text-sm font-semibold" style={{ color: st.color }}>
        <Icon aria-hidden className={`h-4 w-4 shrink-0 ${m.phase === 'tripped' ? 'blink' : ''}`} /> {st.label}
      </p>

      <div className="grid grid-cols-2 gap-2">
        {readings.map(r => (
          <div key={r.l} className="rounded-xl bg-black/30 px-3 py-2">
            <p className="flex items-baseline justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider opacity-55">{r.l}</span>
              <span className={`font-mono text-xs ${r.bad ? 'text-[#FF6B70]' : ''}`}>{r.v}</span>
            </p>
            {r.spark && <Spark data={r.spark} max={r.max} color={r.c} />}
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-white/10 px-3 py-2 text-xs">
        {m.capturing ? (
          <p className="flex items-center gap-2 text-[#FF8A8E]">
            <HardDrive aria-hidden className="blink h-3.5 w-3.5" /> Recording to database · event #{m.capturing.eventId} · {m.capturing.stored} windows
          </p>
        ) : (
          <p className="flex items-center gap-2 opacity-60">
            <Database aria-hidden className="h-3.5 w-3.5" /> Last {Math.round(m.buffered / 4)} s held in memory only (not stored)
          </p>
        )}
        <p className="mt-1 font-mono text-[10px] opacity-55">
          dropped {m.stats.discarded.toLocaleString('en-IN')} healthy · stored {m.stats.stored} · events {m.stats.events} · trips {m.stats.trips}
        </p>
        {m.truth && <p className="mt-1 text-[11px] opacity-60">Simulator truth: {faultName(m.truth.code)} ({m.truth.severity})</p>}
        {m.lastEvent && (
          <a href={`${href('/database')}?db=live&event=${m.lastEvent.id}`} className="mt-1 inline-block text-[11px] text-[#8FB0F5] hover:underline">
            Last event #{m.lastEvent.id}: {m.lastEvent.kind.replace('_', ' ')} · {m.lastEvent.severity}
            {m.lastEvent.rule ? ` · ${m.lastEvent.rule}` : ''} →
          </a>
        )}
      </div>

      <div className="mt-auto flex flex-wrap items-center gap-2">
        {m.phase === 'tripped' ? (
          <button type="button" onClick={() => post('restart')} className="inline-flex items-center gap-1.5 rounded-full bg-[#F6F4EF] px-3.5 py-2 text-xs font-semibold text-[#111]">
            <Power aria-hidden className="h-3.5 w-3.5" /> Manual restart
          </button>
        ) : (
          <>
            <label className="sr-only" htmlFor={`f-${m.id}`}>
              Fault to inject
            </label>
            <select id={`f-${m.id}`} value={fault} onChange={e => setFault(e.target.value)} className="min-w-0 flex-1 rounded-full border border-white/15 bg-[#0E0E10] px-3 py-1.5 text-xs">
              {FAULT_OPTIONS.map(o => (
                <option key={o} value={o}>
                  {faultName(o)}
                </option>
              ))}
            </select>
            <label className="sr-only" htmlFor={`s-${m.id}`}>
              Severity
            </label>
            <select id={`s-${m.id}`} value={sev} onChange={e => setSev(e.target.value)} className="rounded-full border border-white/15 bg-[#0E0E10] px-3 py-1.5 text-xs">
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
            <button type="button" onClick={() => post('inject', { fault, severity: sev })} className="inline-flex items-center gap-1.5 rounded-full bg-[#E31E24] px-3.5 py-1.5 text-xs font-semibold text-white">
              <Zap aria-hidden className="h-3.5 w-3.5" /> Inject
            </button>
          </>
        )}
      </div>
      {msg && <p className="text-xs text-[#FF8A8E]">{msg}</p>}
    </article>
  );
}

export default function LiveFleet() {
  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [events, setEvents] = useState<DbEvent[]>([]);
  const hist = useRef<Record<string, Hist>>({});

  useEffect(() => {
    const es = new EventSource('/api/live/stream');
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = e => {
      const s = JSON.parse(e.data) as LiveSnapshot;
      for (const m of s.motors) {
        if (!m.f) continue;
        const h = (hist.current[m.id] ??= { temp: [], vib: [], irms: [], rpm: [] });
        h.temp.push(m.f.temp);
        h.vib.push(m.f.vib);
        h.irms.push(m.f.irms);
        h.rpm.push(m.f.rpm);
        for (const k of Object.keys(h) as (keyof Hist)[]) if (h[k].length > HISTORY) h[k].shift();
      }
      setSnap(s);
    };
    return () => es.close();
  }, []);

  useEffect(() => {
    const load = () =>
      api<{ events: DbEvent[] }>('/db/live/events?limit=8')
        .then(r => setEvents(r.events))
        .catch(() => undefined);
    void load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, []);

  const totals = snap?.motors.reduce((a, m) => ({ discarded: a.discarded + m.stats.discarded, stored: a.stored + m.stats.stored, events: a.events + m.stats.events, trips: a.trips + m.stats.trips }), { discarded: 0, stored: 0, events: 0, trips: 0 });

  return (
    <div className="rounded-[28px] bg-[#111114] p-3 text-[#F6F4EF] shadow-2xl sm:p-6">
      <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-white/10 pb-4">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-current px-2.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[#86EFAC]">
          <Radio aria-hidden className={`h-3 w-3 ${connected ? 'blink' : ''}`} /> {connected ? 'Live' : 'Connecting'} · {snap?.motors.length ?? 0} virtual motors · synthetic values
        </span>
        <CalibrateBadge label="starting thresholds" />
        <label className="flex items-center gap-2 rounded-full border border-white/15 px-3 py-1 text-xs">
          <input
            type="checkbox"
            checked={snap?.autoFaults ?? true}
            onChange={e => void api('/live/auto', { body: { on: e.target.checked } })}
            className="h-3.5 w-3.5 accent-[#E31E24]"
          />
          Random faults
        </label>
        <a href={`${href('/database')}?db=live`} className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-xs hover:bg-white/20">
          <Database aria-hidden className="h-3.5 w-3.5" /> Open database
        </a>
      </div>

      {totals && (
        <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(
            [
              ['Healthy windows dropped', totals.discarded, 'kept in memory, never stored'],
              ['Fault windows stored', totals.stored, 'in data/mixer/live.db'],
              ['Fault events', totals.events, 'Loop 1 + Loop 2 + sensor'],
              ['Crashes (Loop 1 trips)', totals.trips, 'motor cut locally'],
            ] as const
          ).map(([l, v, sub]) => (
            <div key={l} className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
              <p className="font-display text-3xl">{v.toLocaleString('en-IN')}</p>
              <p className="text-[11px] font-semibold uppercase tracking-wider opacity-70">{l}</p>
              <p className="text-[10px] opacity-45">{sub}</p>
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        {snap?.motors.map(m => <MotorCard key={m.id} m={m} hist={hist.current[m.id]} />)}
        {!snap && <p className="text-sm opacity-60">Connecting to the live fleet…</p>}
      </div>

      <div className="mt-6">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
          <HardDrive aria-hidden className="h-4 w-4" /> Just stored in the database
        </h3>
        {events.length === 0 ? (
          <p className="rounded-2xl border border-white/10 p-4 text-sm opacity-60">No fault events yet. Healthy running is never stored; inject a fault or wait for one.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {events.map(e => (
              <li key={e.event_id}>
                <a
                  href={`${href('/database')}?db=live&event=${e.event_id}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs hover:border-white/30"
                >
                  <span className="font-mono opacity-60">#{e.event_id}</span>
                  <span className="rounded-full px-2 py-0.5 font-semibold uppercase" style={{ background: `${SEV_COLOR[e.severity]}33`, color: SEV_COLOR[e.severity] }}>
                    {e.severity}
                  </span>
                  <span className="font-semibold">{e.device_id}</span>
                  <span>
                    Loop {e.loop} · {e.kind.replace('_', ' ')}
                    {e.rule ? ` · ${e.rule}` : ''}
                    {e.diagnosis ? ` · ${faultName(e.diagnosis)}` : ''}
                  </span>
                  <span className="ml-auto font-mono opacity-60">
                    {e.windows ? `${e.windows} windows` : e.recording ? `part of #${e.recording}` : ''} · {fmtUnix(e.ts)}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
