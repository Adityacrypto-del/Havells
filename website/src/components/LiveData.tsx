import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertOctagon, Database, Pause, Play, Radio, RotateCcw, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  api,
  ApiError,
  FAULT_ROOT,
  faultName,
  type EventResult,
  type FaultScore,
  type FleetRun,
  type FleetSummary,
  type Packet,
  type Symptom,
} from '../lib/api';
import { GRAPH_LABELS, type GraphNode } from '../data/project';
import { diagnose, evidenceSentence } from '../sim/engine';
import { useAuth } from '../hooks/useAuth';
import { href } from '../hooks/useRoute';
import Gauge from './Gauge';
import RootCauseGraph from './RootCauseGraph';
import TrendChart from './TrendChart';
import WaveformPanel from './WaveformPanel';
import Reveal from './Reveal';
import { CalibrateBadge, Section, SectionHeader } from './ui';

const SPEEDS = [0.5, 1, 4, 16];
const CRITICAL_AFTER = 12; // same confident cause for 12 windows (3 s) → critical
// Loop 1 trip rule → true faults it counts as caught (same table as server/evaluate.ts)
const TRIP_MATCH: Record<string, string[]> = {
  'Stall / jam': ['jar_jam'],
  'Winding over-temperature': ['blocked_ventilation', 'overload'],
  'Severe vibration': ['imbalance'],
  'Sustained overload': ['overload'],
  'Sensor critical failure': ['sensor_fault'],
};
const SYMPTOM_LABEL: Record<Symptom, string> = { TEMP: 'Temp ↑', CUR: 'Current ↑', VIB: 'HF vibration ↑', VIB1: '1× vibration ↑', RPMD: 'RPM ↓' };

type Status = 'idle' | 'live' | 'paused' | 'ended' | 'error';

function useFleet() {
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [scores, setScores] = useState<FaultScore[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<FleetSummary>('/fleet/summary')
      .then(setSummary)
      .catch(e => setError(e instanceof ApiError ? e.message : 'Could not load fleet data'));
    api<{ scores: FaultScore[] }>('/fleet/evaluation')
      .then(r => setScores(r.scores))
      .catch(() => undefined);
  }, []);
  return { summary, scores, error };
}

export default function LiveData() {
  const { summary, scores, error } = useFleet();
  const { user } = useAuth();
  const [fault, setFault] = useState('jar_jam');
  const [severity, setSeverity] = useState('');
  const [runs, setRuns] = useState<FleetRun[]>([]);
  const [runId, setRunId] = useState<number | null>(null);
  const [packets, setPackets] = useState<Packet[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [speed, setSpeed] = useState(1);
  const [report, setReport] = useState(false);
  const [reportMsg, setReportMsg] = useState<string | null>(null);
  const es = useRef<EventSource | null>(null);
  const reported = useRef('');

  // run list
  useEffect(() => {
    const q = new URLSearchParams();
    if (fault) q.set('fault', fault);
    if (severity) q.set('severity', severity);
    api<{ runs: FleetRun[] }>(`/fleet/runs?${q}`)
      .then(r => {
        setRuns(r.runs);
        setRunId(id => (id && r.runs.some(x => x.run_id === id) ? id : r.runs[0]?.run_id ?? null));
      })
      .catch(() => setRuns([]));
  }, [fault, severity]);

  const stop = useCallback(() => {
    es.current?.close();
    es.current = null;
  }, []);
  useEffect(() => stop, [stop]);

  const play = useCallback(
    (from: number, spd = speed) => {
      if (runId === null) return;
      stop();
      const src = new EventSource(`/api/fleet/runs/${runId}/stream?speed=${spd}&from=${from}`);
      es.current = src;
      setStatus('live');
      src.addEventListener('window', e => {
        const p = JSON.parse((e as MessageEvent).data) as Packet;
        setPackets(prev => (prev.length && prev[prev.length - 1].i >= p.i ? prev : [...prev, p]));
      });
      src.addEventListener('end', () => {
        stop();
        setStatus('ended');
      });
      src.onerror = () => {
        if (es.current === src) {
          stop();
          setStatus('error');
        }
      };
    },
    [runId, speed, stop],
  );

  // new run: reset and auto-start
  useEffect(() => {
    stop();
    setPackets([]);
    reported.current = '';
    setReportMsg(null);
    setStatus('idle');
    if (runId !== null) {
      const t = setTimeout(() => play(0), 150);
      return () => clearTimeout(t);
    }
  }, [runId]); // eslint-disable-line react-hooks/exhaustive-deps

  const last = packets[packets.length - 1] ?? null;
  const run = runs.find(r => r.run_id === runId) ?? null;
  const total = last?.n ?? run?.windows ?? 0;

  // ---- agent view of the latest window ----
  const diag = useMemo(() => diagnose(last && last.edge.sensorOk && !last.edge.tripped ? last.edge.symptoms : {}), [last]);
  const streak = useMemo(() => {
    let k = 0;
    const root = diag.top && !diag.uncertain ? diag.top.root : null;
    if (!root) return 0;
    for (let j = packets.length - 1; j >= 0; j--) {
      const d = diagnose(packets[j].edge.sensorOk && !packets[j].edge.tripped ? packets[j].edge.symptoms : {});
      if (d.top?.root === root && !d.uncertain) k++;
      else break;
    }
    return k;
  }, [packets, diag]);

  const tripped = !!last?.edge.tripped;
  const kind: 'stop' | 'critical' | 'warning' | 'info' | null = !last
    ? null
    : tripped
      ? 'stop'
      : !last.edge.sensorOk
        ? null
        : diag.top && !diag.uncertain
          ? streak >= CRITICAL_AFTER
            ? 'critical'
            : 'warning'
          : last.edge.tempWarn
            ? 'warning'
            : diag.observed.length
              ? 'info'
              : null;
  const cause = tripped ? last!.edge.tripRule! : diag.top?.root ?? (last?.edge.tempWarn ? 'VENT' : 'unknown');

  // ---- agreement with simulator truth so far ----
  const agreement = useMemo(() => {
    let judged = 0;
    let agree = 0;
    for (const p of packets) {
      if (!p.truth) continue;
      let ok: boolean | null;
      if (p.edge.tripped) ok = (TRIP_MATCH[p.edge.tripRule ?? ''] ?? []).includes(p.truth);
      else if (!p.edge.sensorOk) ok = p.truth === 'sensor_fault';
      else {
        const d = diagnose(p.edge.symptoms);
        ok = !d.top || d.uncertain ? null : d.top.root === FAULT_ROOT[p.truth];
      }
      if (ok === null) continue;
      judged++;
      if (ok) agree++;
    }
    return { judged, agree };
  }, [packets]);

  // ---- report to my account (customer): each new level becomes a device event ----
  useEffect(() => {
    if (!report || user?.role !== 'customer' || !kind || kind === 'info' || runId === null) return;
    const key = `${runId}|${kind}|${cause}`;
    if (reported.current === key) return;
    reported.current = key;
    api<EventResult>('/customer/simulate', {
      body: {
        kind,
        cause,
        source: 'replay',
        confidence: diag.top?.confidence,
        evidence: `Replay of ${run?.source_ref ?? `run ${runId}`}: ${tripped ? `controller trip (${cause})` : evidenceSentence(diag)}`,
      },
    })
      .then(r => {
        const d = r.decision;
        setReportMsg(
          [`Reported ${kind}`, d.showPopup && 'popup', d.notifyHavells && 'Havells notified', r.call ? `call ${r.call.mode === 'dry-run' ? '(dry run)' : r.call.ok ? 'placed' : 'failed'}` : d.callSkipped && `no call: ${d.callSkipped}`]
            .filter(Boolean)
            .join(' · '),
        );
      })
      .catch(e => setReportMsg(e instanceof ApiError ? e.message : 'Report failed'));
  }, [report, user, kind, cause, runId]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = () => {
    if (status === 'live') {
      stop();
      setStatus('paused');
    } else if (status === 'ended') {
      setPackets([]);
      reported.current = '';
      play(0);
    } else play(last ? last.i + 1 : 0);
  };
  const changeSpeed = (s: number) => {
    setSpeed(s);
    if (status === 'live') play(last ? last.i + 1 : 0, s);
  };

  const f = last?.f ?? {};
  const target = f.target_rpm_mean ?? 0;

  return (
    <Section id="live" tone="light" labelledBy="live-title">
      <SectionHeader
        id="live-title"
        eyebrow="Live data · recorded fleet"
        title={<>Real recordings,<br />streamed live</>}
        intro={
          <>
            Fault runs from the project's SQLite database, replayed window by window as a device gateway would stream them. Edge rules flag symptoms,
            Loop 1 trips come from the recorded controller, and the same root-cause agent as the simulator ranks causes. Compare it with the simulator's
            ground truth.
          </>
        }
      />

      {error && (
        <p role="alert" className="mb-6 rounded-xl bg-[#E31E24]/10 px-4 py-3 text-sm text-[#B3171C]">
          {error}
        </p>
      )}

      {summary && (
        <Reveal className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" stagger={50}>
          {(
            [
              ['Motors', summary.devices],
              ['Fault runs', summary.runs],
              ['Feature windows', summary.windows],
              ['Features / window', summary.features],
              ['Waveform files', summary.waveforms],
            ] as const
          ).map(([l, v]) => (
            <div key={l} className="h-full rounded-2xl border border-black/10 bg-white p-4">
              <p className="font-display text-3xl sm:text-4xl">{v.toLocaleString('en-IN')}</p>
              <p className="mt-1 text-xs font-semibold uppercase tracking-wider opacity-60">{l}</p>
            </div>
          ))}
        </Reveal>
      )}

      <div className="rounded-[28px] bg-[#111114] p-3 text-[#F6F4EF] shadow-2xl sm:p-6">
        <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-white/10 pb-4">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-current px-2.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[#8FB0F5]">
            <Database aria-hidden className="h-3 w-3" /> {summary?.dataset ?? 'synthetic_v1'} · simulated motors, recorded data
          </span>
          <CalibrateBadge label="thresholds from this dataset" />
          {user?.role === 'customer' ? (
            <label className="flex items-center gap-2 rounded-full border border-white/15 px-3 py-1 text-xs">
              <input
                type="checkbox"
                checked={report}
                onChange={e => {
                  setReport(e.target.checked);
                  reported.current = '';
                }}
                className="h-3.5 w-3.5 accent-[#E31E24]"
              />
              Report to my account
            </label>
          ) : (
            <a href={href('/login')} className="rounded-full border border-white/15 px-3 py-1 text-xs opacity-70 hover:opacity-100">
              Log in to send alerts to your account
            </a>
          )}
          <span className="ml-auto flex items-center gap-2 font-mono text-xs" aria-live="polite">
            <Radio aria-hidden className={`h-3.5 w-3.5 ${status === 'live' ? 'blink text-[#22C55E]' : 'opacity-50'}`} />
            {status === 'live' ? 'Streaming' : status === 'paused' ? 'Paused' : status === 'ended' ? 'End of recording' : status === 'error' ? 'Stream error' : 'Idle'}
            {last && ` · window ${last.i + 1}/${total} · t = ${last.ts.toFixed(2)} s`}
          </span>
        </div>
        {report && reportMsg && (
          <p className="-mt-2 mb-4 rounded-xl bg-white/[0.06] px-3 py-2 font-mono text-[11px]" aria-live="polite">
            {reportMsg} · <a href={href('/customer')} className="underline">open my dashboard</a>
          </p>
        )}

        <div className="grid gap-5 lg:grid-cols-[270px,1fr]">
          {/* run picker */}
          <div className="flex min-w-0 flex-col gap-3">
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-1">
              <label className="flex flex-col gap-1 text-xs">
                <span className="opacity-70">Fault</span>
                <select value={fault} onChange={e => setFault(e.target.value)} className="rounded-xl border border-white/15 bg-[#17171A] px-3 py-2 text-sm">
                  <option value="">All faults</option>
                  {summary?.faults.map(x => (
                    <option key={x.code} value={x.code}>
                      {faultName(x.code)} ({x.runs})
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs">
                <span className="opacity-70">Severity</span>
                <select value={severity} onChange={e => setSeverity(e.target.value)} className="rounded-xl border border-white/15 bg-[#17171A] px-3 py-2 text-sm">
                  <option value="">Any</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                </select>
              </label>
            </div>
            <ul className="flex max-h-[220px] flex-col gap-1.5 overflow-y-auto pr-1 lg:max-h-[520px]" aria-label="Recorded runs">
              {runs.map(r => {
                const on = r.run_id === runId;
                return (
                  <li key={r.run_id}>
                    <button
                      type="button"
                      onClick={() => setRunId(r.run_id)}
                      aria-pressed={on}
                      className={`w-full rounded-xl border px-3 py-2 text-left transition-colors ${on ? 'border-[#E31E24] bg-[#E31E24]/15' : 'border-white/10 bg-white/[0.03] hover:border-white/30'}`}
                    >
                      <span className="flex items-baseline justify-between gap-2 text-sm font-semibold">
                        {r.source_ref?.split('/').pop() ?? `Run ${r.run_id}`}
                        <span className="font-mono text-[10px] font-normal opacity-60">{r.duration_s.toFixed(1)} s</span>
                      </span>
                      <span className="mt-0.5 block text-[11px] opacity-65">
                        {r.device_id} · {r.jar_type ?? '—'} · {Number(r.speed_setting ?? 0).toLocaleString('en-IN')} rpm
                      </span>
                      <span className="mt-0.5 block text-[11px]">
                        {r.faults.split(',').map(faultName).join(' + ')}
                        {r.severity && <span className="opacity-60"> · {r.severity}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
              {runs.length === 0 && <li className="text-sm opacity-60">No runs match.</li>}
            </ul>
          </div>

          {/* player */}
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={toggle}
                disabled={runId === null}
                className="inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {status === 'live' ? <Pause aria-hidden className="h-4 w-4" /> : status === 'ended' ? <RotateCcw aria-hidden className="h-4 w-4" /> : <Play aria-hidden className="h-4 w-4" />}
                {status === 'live' ? 'Pause' : status === 'ended' ? 'Replay' : 'Play'}
              </button>
              <div role="group" aria-label="Playback speed" className="flex rounded-full border border-white/15 p-0.5">
                {SPEEDS.map(s => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => changeSpeed(s)}
                    aria-pressed={speed === s}
                    className={`rounded-full px-3 py-1 font-mono text-xs ${speed === s ? 'bg-white text-[#111]' : 'opacity-70 hover:opacity-100'}`}
                  >
                    {s}×
                  </button>
                ))}
              </div>
              <div className="h-1.5 min-w-[120px] flex-1 overflow-hidden rounded-full bg-white/10" aria-hidden>
                <div className="h-full origin-left rounded-full bg-[#E31E24]" style={{ transform: `scaleX(${total ? (last ? (last.i + 1) / total : 0) : 0})`, transition: 'transform 200ms linear' }} />
              </div>
            </div>

            {/* truth vs agent */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
                <p className="text-[11px] font-semibold uppercase tracking-wider opacity-60">Simulator truth (label)</p>
                <p className="mt-1 text-lg font-semibold">{last?.truth ? faultName(last.truth) : last ? 'No fault label in this window' : '—'}</p>
                {last?.truthSeverity && <p className="text-xs opacity-60">severity {last.truthSeverity}</p>}
              </div>
              <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
                <p className="text-[11px] font-semibold uppercase tracking-wider opacity-60">Agent says</p>
                <p className="mt-1 text-lg font-semibold">
                  {!last
                    ? '—'
                    : tripped
                      ? `Loop 1 stop: ${last.edge.tripRule}`
                      : !last.edge.sensorOk
                        ? 'Sensor unhealthy: diagnosis suspended'
                        : diag.top && !diag.uncertain
                          ? `${GRAPH_LABELS[diag.top.root as GraphNode]} · ${Math.round(diag.top.confidence * 100)}%`
                          : diag.observed.length
                            ? 'Uncertain, service inspection needed'
                            : 'No symptoms'}
                </p>
                <p className="text-xs opacity-60">
                  Agreement so far: {agreement.agree}/{agreement.judged} judged windows{kind && ` · severity ${kind === 'stop' ? 'emergency' : kind}`}
                </p>
              </div>
            </div>

            {tripped && (
              <div role="alert" className="flex items-center gap-3 rounded-2xl border-2 border-[#E31E24] bg-[#E31E24]/15 p-3">
                <AlertOctagon aria-hidden className="h-7 w-7 shrink-0 text-[#FF5A5F]" />
                <div>
                  <p className="font-display text-2xl uppercase tracking-tight text-[#FF6B70]">Loop 1 tripped</p>
                  <p className="text-sm opacity-85">
                    {last!.edge.tripRule}: the recorded controller cut the motor locally. Restart only by hand.
                  </p>
                </div>
              </div>
            )}
            {last && !last.edge.sensorOk && (
              <p className="flex items-center gap-2 rounded-2xl border border-[#F2A900]/50 bg-[#F2A900]/10 p-3 text-sm text-[#F5C542]">
                <ShieldAlert aria-hidden className="h-5 w-5 shrink-0" /> Sensor health: <strong>{last.edge.quality.replace(/_/g, ' ')}</strong>. Never trust a model's
                output if its sensor is unhealthy.
              </p>
            )}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Gauge label="Current RMS" value={f.i_rms_mean_a ?? 0} min={0} max={6} unit="A" decimals={2} color={(f.i_rms_mean_a ?? 0) >= 2.4 ? '#F2A900' : '#22C55E'} marks={[{ value: 2.4, color: '#F2A900' }]} />
              <Gauge
                label="RPM"
                value={f.rpm_mean ?? 0}
                min={0}
                max={24000}
                unit={target ? `of ${Math.round(target).toLocaleString('en-IN')}` : 'rpm'}
                color={target && (f.rpm_deviation_frac ?? 0) >= 0.3 ? '#E31E24' : '#22C55E'}
                marks={target ? [{ value: target * 0.3, color: '#E31E24' }] : []}
              />
              <Gauge
                label="Winding temp"
                value={f.winding_temp_c ?? 0}
                min={20}
                max={130}
                unit="°C"
                color={(f.winding_temp_c ?? 0) >= 110 ? '#E31E24' : (f.winding_temp_c ?? 0) >= 90 ? '#F2A900' : '#22C55E'}
                marks={[
                  { value: 90, color: '#F2A900' },
                  { value: 110, color: '#E31E24' },
                ]}
              />
              <Gauge label="Vibration RMS" value={f.vib_overall_rms_g ?? 0} min={0} max={1.5} unit="g" decimals={2} color={(f.vib_overall_rms_g ?? 0) >= 0.9 ? '#E31E24' : '#22C55E'} marks={[{ value: 0.9, color: '#E31E24' }]} />
            </div>

            <TrendChart packets={packets} total={total} />

            <div className="flex flex-wrap gap-2" aria-label="Edge symptoms">
              {(Object.keys(SYMPTOM_LABEL) as Symptom[]).map(s => {
                const v = last?.edge.symptoms[s];
                return (
                  <span
                    key={s}
                    className="rounded-full border px-3 py-1 font-mono text-[11px] uppercase tracking-wider"
                    style={v ? { borderColor: '#F2A900', background: '#F2A90026', color: '#F5C542' } : { borderColor: 'rgba(255,255,255,0.12)', color: 'rgba(246,244,239,0.45)' }}
                  >
                    {SYMPTOM_LABEL[s]}
                    {v ? ` ${Math.round(v * 100)}%` : ''}
                  </span>
                );
              })}
            </div>
          </div>
        </div>

        <div className="mt-8 grid gap-5 lg:grid-cols-[1.65fr,1fr]">
          <div className="min-w-0">
            <h3 className="mb-3 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">Root-cause agent · knowledge graph</h3>
            {/* the graph's stop node is "overheat risk"; only light it for heat/current trips */}
            <RootCauseGraph diag={diag} tripped={tripped && ['Winding over-temperature', 'Sustained overload'].includes(last?.edge.tripRule ?? '')} />
          </div>
          <div className="flex min-w-0 flex-col gap-3">
            <h3 className="text-sm font-semibold uppercase tracking-[0.16em] opacity-80">Raw waveform around the fault</h3>
            {runId !== null && <WaveformPanel runId={runId} playheadTs={last?.ts ?? null} />}
            <p className="text-[11px] leading-relaxed opacity-50">
              Stored only because a fault happened: the database keeps signal data around fault events and never normal running (fault-only storage).
            </p>
          </div>
        </div>
      </div>

      {scores && (
        <Reveal className="mt-12">
          <div>
            <h3 className="font-display text-3xl uppercase sm:text-4xl">How often does the agent agree?</h3>
            <p className="mt-2 max-w-3xl text-sm opacity-75">
              Every labelled window in the database, scored against the simulator's ground truth. "Uncertain" means the agent declined to name a cause (below
              60% confidence), as designed. Thresholds are rule-based starting values, not a trained model.
            </p>
            <div className="scroll-x mt-6 rounded-2xl border border-black/10 bg-white">
              <table className="w-full min-w-[640px] text-left text-sm">
                <caption className="sr-only">Agreement with ground truth per fault</caption>
                <thead className="text-xs uppercase tracking-wider opacity-70">
                  <tr>
                    <th scope="col" className="px-4 py-3">Fault</th>
                    <th scope="col" className="px-4 py-3">Windows</th>
                    <th scope="col" className="w-[40%] px-4 py-3">Correct · uncertain · no symptom · wrong</th>
                    <th scope="col" className="px-4 py-3">Runs caught</th>
                  </tr>
                </thead>
                <tbody>
                  {scores.map(s => {
                    const seg = [
                      [s.correct, '#22C55E'],
                      [s.uncertain, '#F2A900'],
                      [s.missed, '#D4D4D8'],
                      [s.wrong, '#E31E24'],
                    ] as const;
                    return (
                      <tr key={s.fault} className="border-t border-black/10">
                        <th scope="row" className="px-4 py-3 font-semibold">{faultName(s.fault)}</th>
                        <td className="px-4 py-3 font-mono text-xs">{s.windows.toLocaleString('en-IN')}</td>
                        <td className="px-4 py-3">
                          <div className="flex h-3 overflow-hidden rounded-full" title={seg.map(([n]) => `${Math.round((100 * n) / s.windows)}%`).join(' · ')}>
                            {seg.map(([n, c], i) => (
                              <span key={i} style={{ width: `${(100 * n) / s.windows}%`, background: c }} />
                            ))}
                          </div>
                          <p className="mt-1 font-mono text-[11px] opacity-70">
                            {seg.map(([n]) => `${Math.round((100 * n) / s.windows)}%`).join(' · ')}
                          </p>
                        </td>
                        <td className="px-4 py-3 font-mono text-xs">
                          {s.runsCaught}/{s.runs}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-3 flex items-center gap-2 text-xs opacity-70">
              <ShieldCheck aria-hidden className="h-4 w-4 text-[#16A34A]" /> Runs caught: at least one window of the run was attributed to the right fault or Loop 1
              rule.
            </p>
          </div>
        </Reveal>
      )}
    </Section>
  );
}
