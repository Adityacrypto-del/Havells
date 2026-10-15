import { useMemo, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  Brain,
  CircleDot,
  Gauge as GaugeIcon,
  ListChecks,
  Pause,
  Play,
  Power,
  Radio,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  type LucideIcon,
} from 'lucide-react';
import { HISTORY_S, ms, useMonitorFeed, type MonitorState, type Prediction, type Reading } from '../lib/monitor';
import LiveChart, { type ChartSeries } from './LiveChart';
import { CalibrateBadge, Section, SectionHeader, SimBadge } from './ui';

const C = { ok: '#22C55E', warn: '#F2A900', anom: '#F97316', fault: '#E31E24', idle: 'rgba(246,244,239,0.55)' };
const SEV_COLOR: Record<string, string> = { info: '#8FB0F5', warning: C.warn, critical: C.anom, emergency: C.fault };

const label = (s?: string | null) => (s ? s.replace(/_/g, ' ') : '—');
const num = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);
const clock = (iso?: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '—');

interface Verdict {
  level: keyof typeof C;
  title: string;
  detail: string;
  icon: LucideIcon;
}

/** Overall state from backend outputs only. Loop 1 (deterministic trip) is kept separate from ML results. */
function verdict(s: MonitorState, last: Prediction | undefined): Verdict {
  const sim = s.simulator;
  // data may also come from an external simulator process (backend started with --no-simulator)
  const fresh = s.lastUpdate !== null && s.readings.length > 0 && ms(s.readings[s.readings.length - 1].timestamp) > ms(s.readings[0].timestamp);
  if ((!sim || sim.state === 'not_started' || sim.state === 'stopped') && !(sim?.state === 'not_started' && fresh && last))
    return { level: 'idle', title: 'Simulator stopped', detail: 'Press Start to stream synthetic data.', icon: CircleDot };
  if (sim?.tripped)
    return {
      level: 'fault',
      title: `Protective stop · ${label(sim.trip_rule)}`,
      detail: `Deterministic Loop 1 rule cut the (simulated) drive. No ML in the stop path. Manual reset required${
        sim.pending_reset_s != null ? ` (simulated user resets in ${Math.max(0, sim.pending_reset_s).toFixed(0)} s)` : ''
      }.`,
      icon: AlertOctagon,
    };
  if (!last) return { level: 'idle', title: 'Waiting for the first 1 s window', detail: 'Models run on complete windows.', icon: CircleDot };
  const a = last.anomaly;
  const c = last.classification;
  if (last.data_quality === 'invalid')
    return { level: 'warn', title: 'Invalid sensor data', detail: 'Models were not run on this window. ' + (last.data_quality_flags[0]?.explanation ?? ''), icon: ShieldAlert };
  if (c.status === 'not_run' && a.status === 'not_run')
    return { level: 'idle', title: `Motor not running (${label(last.operating_phase)})`, detail: 'Models only assess a running motor.', icon: CircleDot };
  if (c.status === 'ok' && !c.uncertain && c.predicted_class && c.predicted_class !== 'normal')
    return {
      level: 'fault',
      title: `Fault predicted · ${label(c.predicted_class)} ${pct(c.confidence)}`,
      detail: `XGBoost classification${a.is_anomaly ? ', confirmed anomalous by Isolation Forest' : ''}. Evidence: ${(c.top_features ?? []).join(', ') || '—'}. Diagnostic only, the motor keeps running.`,
      icon: AlertTriangle,
    };
  if (a.status === 'ok' && a.is_anomaly)
    return { level: 'anom', title: 'Anomalous behaviour', detail: `Isolation Forest score ${num(a.score, 3)} above threshold ${num(a.threshold, 3)}; no confident fault class.`, icon: ShieldAlert };
  if (last.data_quality === 'degraded' || c.uncertain)
    return {
      level: 'warn',
      title: c.uncertain ? `Uncertain · top guess ${label(c.top_class)}` : 'Degraded sensor data',
      detail: c.uncertain ? (c.uncertainty_reasons ?? []).join('; ') : last.data_quality_flags.map(f => f.explanation).slice(0, 2).join('; '),
      icon: ShieldAlert,
    };
  return { level: 'ok', title: 'Normal', detail: `Isolation Forest normal, XGBoost: normal ${pct(c.confidence)}.`, icon: ShieldCheck };
}

function Kpi({ title, value, sub, color }: { title: string; value: string; sub?: string; color?: string }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider opacity-55">{title}</p>
      <p className="mt-1 font-mono text-xl leading-tight" style={{ color }}>
        {value}
      </p>
      {sub && <p className="mt-0.5 text-[11px] opacity-55">{sub}</p>}
    </div>
  );
}

const pts = (rows: Reading[], key: keyof Reading): [number, number | null][] => rows.map(r => [ms(r.timestamp), (r[key] as number | null) ?? null]);

export default function MonitorPage() {
  const { motorId, state: s, actions, scenarios } = useMonitorFeed();
  const [scenario, setScenario] = useState('jar_jam');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const last = s.predictions[s.predictions.length - 1];
  const v = verdict(s, last);
  const Icon = v.icon;
  const sim = s.simulator;
  const running = sim?.state === 'running' && !sim.paused;
  const paused = sim?.state === 'paused' || !!sim?.paused;
  const latest = s.latest;
  const endMs = useMemo(() => {
    const t = [s.readings.at(-1)?.timestamp, s.windows.at(-1)?.t, s.predictions.at(-1)?.timestamp].map(ms).filter(Number.isFinite);
    return t.length ? Math.max(...t) : Date.now();
  }, [s.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const charts = useMemo(() => {
    const r = s.readings;
    const w = s.windows;
    const p = s.predictions.filter(x => x.timestamp);
    const wp = (k: string): [number, number | null][] => w.map(x => [ms(x.t), (x[k] as number | null) ?? null]);
    const lastThr = [...p].reverse().find(x => x.anomaly.threshold !== null)?.anomaly.threshold ?? null;
    return {
      speed: [
        { label: 'RPM', color: '#F6F4EF', points: pts(r, 'rpm') },
        { label: 'Target', color: '#94A3B8', points: pts(r, 'target_rpm'), dashed: true },
      ] as ChartSeries[],
      current: [
        { label: 'Phase RMS', color: '#5EEAD4', points: pts(r, 'phase_current_rms_a') },
        { label: 'DC bus', color: '#F5C542', points: pts(r, 'dc_bus_current_a') },
        { label: 'Mains RMS', color: '#8FB0F5', points: pts(r, 'mains_current_a') },
      ] as ChartSeries[],
      temp: [
        { label: 'Winding', color: '#F97316', points: pts(r, 'winding_temp_c') },
        { label: 'Controller', color: '#F5C542', points: pts(r, 'controller_temp_c') },
      ] as ChartSeries[],
      volt: [
        { label: 'DC bus', color: '#C4B5FD', points: pts(r, 'dc_bus_voltage_v') },
        { label: 'Mains RMS', color: '#8FB0F5', points: pts(r, 'mains_voltage_v') },
      ] as ChartSeries[],
      vib: [
        { label: 'X RMS', color: '#F5C542', points: wp('vib_x_rms') },
        { label: 'Y RMS', color: '#5EEAD4', points: wp('vib_y_rms') },
        { label: 'Z RMS', color: '#C4B5FD', points: wp('vib_z_rms') },
        { label: 'Overall', color: '#F6F4EF', points: wp('vib_overall_rms_g') },
      ] as ChartSeries[],
      anomaly: [{ label: 'IF score', color: '#F97316', points: p.map(x => [ms(x.timestamp), x.anomaly.status === 'ok' ? x.anomaly.score : null]) }] as ChartSeries[],
      threshold: lastThr,
    };
  }, [s.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const wave = useMemo(() => {
    const wf = s.waveform;
    if (!wf?.t_s?.length) return null;
    const t = wf.t_s.map(x => x * 1000);
    const ser = (k: 'vibration_x_g' | 'vibration_y_g' | 'vibration_z_g' | 'phase_current_a', color: string, l: string): ChartSeries => ({
      label: l,
      color,
      points: t.map((tt, i) => [tt, wf[k]?.[i] ?? null]),
    });
    return {
      end: t[t.length - 1],
      span: Math.max(0.01, (t[t.length - 1] - t[0]) / 1000),
      vib: [ser('vibration_x_g', '#F5C542', 'X'), ser('vibration_y_g', '#5EEAD4', 'Y'), ser('vibration_z_g', '#C4B5FD', 'Z')],
      cur: [ser('phase_current_a', '#5EEAD4', 'Phase U')],
      rate: wf.rate_hz,
    };
  }, [s.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const dqWarnings = useMemo(
    () => s.predictions.filter(p => p.data_quality && p.data_quality !== 'valid').slice(-8).reverse(),
    [s.version], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const run = async (f: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await f();
      setMsg(ok);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Command failed');
    } finally {
      setBusy(false);
    }
  };

  const conn =
    s.connection === 'live'
      ? { t: 'Live', c: '#86EFAC' }
      : s.connection === 'connecting'
        ? { t: 'Connecting', c: '#F5C542' }
        : { t: 'Reconnecting', c: '#FF8A8E' };
  const cls = last?.classification;
  const an = last?.anomaly;
  const span = HISTORY_S;

  return (
    <Section id="monitor" tone="light" labelledBy="monitor-title">
      <SectionHeader
        id="monitor-title"
        eyebrow="Live monitoring"
        title={<>Every reading,<br />every model call, live</>}
        intro={
          <>
            Streams the continuous simulator through the monitoring backend: ingestion, sensor-health checks, 1 s windows, feature extraction,
            Isolation Forest and XGBoost. All values are synthetic and every result shown is the backend&apos;s actual output.{' '}
            <SimBadge className="ml-1 text-[#B3171C]" />
          </>
        }
      />

      <div className="rounded-[28px] bg-[#111114] p-3 text-[#F6F4EF] shadow-2xl sm:p-6">
        {/* status bar */}
        <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-white/10 pb-4">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-current px-2.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em]" style={{ color: conn.c }}>
            <Radio aria-hidden className={`h-3 w-3 ${s.connection === 'live' ? 'blink' : ''}`} /> {conn.t}
          </span>
          <SimBadge className="text-[#FF8A8E]" />
          <CalibrateBadge label="starting thresholds" />
          {s.motors.length > 1 && (
            <span className="flex items-center gap-1" role="group" aria-label="Motor">
              {s.motors.map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => actions.setMotor(m)}
                  aria-pressed={m === motorId}
                  className={`rounded-full border px-3 py-1 font-mono text-[11px] ${m === motorId ? 'border-[#E31E24] bg-[#E31E24]/15' : 'border-white/15 opacity-70 hover:opacity-100'}`}
                >
                  {m}
                </button>
              ))}
            </span>
          )}
          <span className="ml-auto font-mono text-[11px] opacity-60" aria-live="polite">
            simulator {label(sim?.state)}
            {paused ? ' (paused)' : ''} · updated {s.lastUpdate ? new Date(s.lastUpdate).toLocaleTimeString([], { hour12: false }) : '—'}
          </span>
        </div>

        {s.connection !== 'live' && (
          <p role="status" className="mb-4 rounded-xl border border-[#FF8A8E]/40 bg-[#E31E24]/10 px-3 py-2 text-xs">
            {s.connection === 'connecting' ? 'Connecting to the monitoring backend…' : 'Connection lost, retrying with backoff.'}
            {s.error ? ` (${s.error})` : ''} Start it with <code className="font-mono">python -m havells_monitor.backend</code>. The last data stays on screen.
          </p>
        )}

        {/* overall state + controls */}
        <div className="mb-4 grid gap-3 lg:grid-cols-[1fr,auto]">
          <div className="flex items-start gap-3 rounded-2xl border-2 p-4" style={{ borderColor: C[v.level], background: `${C[v.level]}1A` }} role={v.level === 'fault' ? 'alert' : undefined}>
            <Icon aria-hidden className={`mt-0.5 h-6 w-6 shrink-0 ${v.level === 'fault' && sim?.tripped ? 'blink' : ''}`} style={{ color: C[v.level] }} />
            <div className="min-w-0">
              <p className="font-display text-2xl uppercase leading-tight" style={{ color: C[v.level] }}>
                {v.title}
              </p>
              <p className="mt-1 text-sm opacity-80">{v.detail}</p>
              <p className="mt-2 font-mono text-[11px] opacity-60">
                {label(latest?.operating_phase ?? sim?.phase)} · jar {label(latest?.operating_mode)} · scenario {label(sim?.scenario)} · run {sim?.run_id ?? '—'} · sim t{' '}
                {num(sim?.sim_time_s, 1)} s{sim?.time_scale && sim.time_scale !== 1 ? ` · ×${sim.time_scale}` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-2xl border border-white/10 bg-white/[0.03] p-3 lg:w-[300px]" role="group" aria-label="Simulator controls">
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy || running || paused} onClick={() => run(actions.start, 'Simulator started')} className="inline-flex items-center gap-1.5 rounded-full bg-[#22C55E] px-3 py-1.5 text-xs font-semibold text-[#06210F] disabled:opacity-35">
                <Play aria-hidden className="h-3.5 w-3.5" /> Start
              </button>
              {paused ? (
                <button type="button" disabled={busy} onClick={() => run(actions.resume, 'Resumed')} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 px-3 py-1.5 text-xs font-semibold disabled:opacity-35">
                  <Play aria-hidden className="h-3.5 w-3.5" /> Resume
                </button>
              ) : (
                <button type="button" disabled={busy || !running} onClick={() => run(actions.pause, 'Paused')} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 px-3 py-1.5 text-xs font-semibold disabled:opacity-35">
                  <Pause aria-hidden className="h-3.5 w-3.5" /> Pause
                </button>
              )}
              <button type="button" disabled={busy || !(running || paused)} onClick={() => run(actions.stop, 'Simulator stopped')} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 px-3 py-1.5 text-xs font-semibold disabled:opacity-35">
                <Square aria-hidden className="h-3.5 w-3.5" /> Stop
              </button>
              <button
                type="button"
                disabled={busy || !sim?.tripped}
                onClick={() => run(actions.reset, 'Manual reset sent')}
                title="Manual reset after a simulated protective stop (the system never restarts the motor by itself)"
                className="inline-flex items-center gap-1.5 rounded-full bg-[#F6F4EF] px-3 py-1.5 text-xs font-semibold text-[#111] disabled:opacity-35"
              >
                <Power aria-hidden className="h-3.5 w-3.5" /> Reset
              </button>
            </div>
            <div className="flex gap-2">
              <label className="sr-only" htmlFor="mon-scenario">
                Scenario
              </label>
              <select id="mon-scenario" value={scenario} onChange={e => setScenario(e.target.value)} className="min-w-0 flex-1 rounded-full border border-white/15 bg-[#0E0E10] px-3 py-1.5 text-xs">
                {Object.keys(scenarios).length === 0 && <option value={scenario}>{label(scenario)}</option>}
                {Object.entries(scenarios).map(([k, sc]) => (
                  <option key={k} value={k}>
                    {label(k)}
                    {sc.combined ? ' (combined)' : ''}
                  </option>
                ))}
              </select>
              <button type="button" disabled={busy || !(running || paused) || !!sim?.tripped} onClick={() => run(() => actions.scenario(scenario), `Scenario ${label(scenario)} started`)} className="inline-flex items-center gap-1.5 rounded-full bg-[#E31E24] px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-35">
                <RotateCcw aria-hidden className="h-3.5 w-3.5" /> Run
              </button>
            </div>
            <p className="text-[11px] opacity-60" aria-live="polite">
              {msg ?? (scenarios[scenario]?.description || 'Scenario runs as the next session on this motor.')}
            </p>
          </div>
        </div>

        {/* KPI cards */}
        <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Kpi title="Speed" value={`${num(latest?.rpm, 0)} rpm`} sub={`target ${num(latest?.target_rpm, 0)} rpm`} />
          <Kpi title="Phase current RMS" value={`${num(latest?.phase_current_rms_a, 2)} A`} sub={`DC bus ${num(latest?.dc_bus_current_a, 2)} A · mains ${num(latest?.mains_current_a, 2)} A`} />
          <Kpi title="Winding temperature" value={`${num(latest?.winding_temp_c, 1)} °C`} sub={`controller ${num(latest?.controller_temp_c, 1)} °C`} color={latest?.winding_temp_c != null && latest.winding_temp_c >= 90 ? C.warn : undefined} />
          <Kpi title="DC-bus voltage" value={`${num(latest?.dc_bus_voltage_v, 0)} V`} sub={`mains ${num(latest?.mains_voltage_v, 1)} V`} />
          <Kpi title="Vibration RMS (3-axis)" value={`${num(s.windows.at(-1)?.vib_overall_rms_g as number | null, 3)} g`} sub={`1x ${num(s.windows.at(-1)?.vib_1x_g as number | null, 3)} g · kurtosis X ${num(s.windows.at(-1)?.vib_x_kurtosis as number | null, 1)}`} />
          <Kpi
            title="Anomaly (Isolation Forest)"
            value={an?.status === 'ok' ? (an.is_anomaly ? 'Anomalous' : 'Normal') : label(an?.status)}
            sub={an?.status === 'ok' ? `score ${num(an.score, 3)} / threshold ${num(an.threshold, 3)}` : an?.reason ?? undefined}
            color={an?.status === 'ok' ? (an.is_anomaly ? C.anom : C.ok) : C.idle}
          />
          <Kpi
            title="Predicted condition (XGBoost)"
            value={cls?.status === 'ok' ? label(cls.predicted_class) : label(cls?.status)}
            sub={cls?.status === 'ok' ? `confidence ${pct(cls.confidence)}${cls.uncertain ? ` · top guess ${label(cls.top_class)}` : ''}` : cls?.reason ?? undefined}
            color={cls?.status !== 'ok' ? C.idle : cls.uncertain ? C.warn : cls.predicted_class === 'normal' ? C.ok : C.fault}
          />
          <Kpi
            title="Data quality"
            value={label(last?.data_quality ?? s.edgeQuality)}
            sub={last?.data_quality_flags[0] ? `${last.data_quality_flags[0].channel ?? ''} ${label(last.data_quality_flags[0].code)}` : 'all sensors OK'}
            color={(last?.data_quality ?? 'valid') === 'valid' ? C.ok : last?.data_quality === 'degraded' ? C.warn : C.fault}
          />
        </div>

        {/* rolling charts */}
        <div className="grid gap-3 lg:grid-cols-2">
          <LiveChart title="Speed" unit="rpm" series={charts.speed} endMs={endMs} spanS={span} zeroBased />
          <LiveChart title="Current" unit="A" series={charts.current} endMs={endMs} spanS={span} zeroBased />
          <LiveChart title="Temperature" unit="°C" series={charts.temp} endMs={endMs} spanS={span} />
          <LiveChart title="Voltage" unit="V" series={charts.volt} endMs={endMs} spanS={span} />
          <LiveChart title="Vibration RMS per axis (0.5 s windows)" unit="g" series={charts.vib} endMs={endMs} spanS={span} zeroBased />
          <LiveChart
            title="Anomaly score (1 s windows)"
            unit=""
            series={charts.anomaly}
            endMs={endMs}
            spanS={span}
            threshold={charts.threshold !== null ? { value: charts.threshold, label: 'threshold' } : null}
            empty="No model results yet (motor not running or models unavailable)"
          />
        </div>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          {wave ? (
            <>
              <LiveChart title={`Raw vibration (${wave.rate} Hz, latest samples)`} unit="g" series={wave.vib} endMs={wave.end} spanS={Number(wave.span.toFixed(3))} />
              <LiveChart title="Raw phase current (latest samples)" unit="A" series={wave.cur} endMs={wave.end} spanS={Number(wave.span.toFixed(3))} />
            </>
          ) : (
            <p className="rounded-2xl border border-white/10 p-4 text-sm opacity-60 lg:col-span-2">Raw waveform not available (simulator not running in this backend).</p>
          )}
        </div>

        {/* alerts, data quality, events */}
        <div className="mt-6 grid gap-4 lg:grid-cols-3">
          <div>
            <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
              <AlertTriangle aria-hidden className="h-4 w-4" /> Recent alerts
            </h3>
            {s.alerts.length === 0 ? (
              <p className="rounded-2xl border border-white/10 p-3 text-xs opacity-60">No safety or sensor alerts.</p>
            ) : (
              <ul className="flex max-h-72 flex-col gap-1.5 overflow-auto">
                {s.alerts.map((a, i) => (
                  <li key={`${a.timestamp}-${i}`} className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs">
                    <span className="mr-2 rounded-full px-2 py-0.5 font-semibold uppercase" style={{ background: `${SEV_COLOR[a.severity] ?? C.warn}33`, color: SEV_COLOR[a.severity] ?? C.warn }}>
                      {a.severity}
                    </span>
                    <span className="font-mono opacity-60">{clock(a.timestamp)}</span>
                    <p className="mt-1">{a.message}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
              <ShieldAlert aria-hidden className="h-4 w-4" /> Data-quality warnings
            </h3>
            {dqWarnings.length === 0 ? (
              <p className="rounded-2xl border border-white/10 p-3 text-xs opacity-60">All recent windows valid.</p>
            ) : (
              <ul className="flex max-h-72 flex-col gap-1.5 overflow-auto">
                {dqWarnings.map(p => (
                  <li key={p.window_id} className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs">
                    <span className="font-semibold" style={{ color: p.data_quality === 'invalid' ? C.fault : C.warn }}>
                      {label(p.data_quality)} · {label(p.data_quality_label)}
                    </span>{' '}
                    <span className="font-mono opacity-60">{clock(p.timestamp)}</span>
                    {p.data_quality_flags.slice(0, 2).map((f, i) => (
                      <p key={i} className="mt-0.5 opacity-75">
                        {f.channel ? `${f.channel}: ` : ''}
                        {f.explanation}
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
              <ListChecks aria-hidden className="h-4 w-4" /> Event log
            </h3>
            {s.events.length === 0 ? (
              <p className="rounded-2xl border border-white/10 p-3 text-xs opacity-60">No events yet.</p>
            ) : (
              <ol className="flex max-h-72 flex-col gap-1 overflow-auto font-mono text-[11px]">
                {[...s.events].reverse().map(e => (
                  <li key={e.id} className="grid grid-cols-[64px,1fr] gap-2 border-b border-white/5 py-1">
                    <span className="opacity-55">{clock(e.ts)}</span>
                    <span style={{ color: e.severity === 'info' ? undefined : SEV_COLOR[e.severity] }}>
                      {label(e.type)} · {e.message}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>

        {/* models */}
        <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-white/10 pt-4 text-[11px]">
          <span className="flex items-center gap-1.5 font-semibold uppercase tracking-wider opacity-70">
            <Brain aria-hidden className="h-3.5 w-3.5" /> Models
          </span>
          {Object.entries(s.models).map(([k, m]) => (
            <span key={k} className="rounded-full border border-white/15 px-2.5 py-0.5 font-mono" style={{ color: m.loaded ? undefined : C.idle }} title={m.error ?? undefined}>
              {k}: {m.loaded ? m.version : 'unavailable'}
            </span>
          ))}
          {last?.tsfm?.status === 'ok' && (
            <span className="font-mono opacity-60">
              TSFM challenger (experimental): {label(last.tsfm.predicted_class)} {pct(last.tsfm.confidence)}
            </span>
          )}
          <span className="ml-auto flex items-center gap-1.5 opacity-50">
            <Activity aria-hidden className="h-3.5 w-3.5" />
            <GaugeIcon aria-hidden className="h-3.5 w-3.5" /> diagnostic results only · synthetic data · charts keep the last {HISTORY_S} s
          </span>
        </div>
      </div>
    </Section>
  );
}
