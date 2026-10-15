import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  Check,
  Fan,
  Flame,
  Pencil,
  Play,
  Power,
  RotateCcw,
  SkipForward,
  Smartphone,
  Timer,
  Waves,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { CUSTOMER_MESSAGE, GRAPH_LABELS, SEVERITY, type GraphNode } from '../data/project';
import {
  CMD_RPM,
  JAM_CURRENT,
  JAM_RPM_FRAC,
  RATED_A,
  TEMP_STOP,
  TEMP_WARN,
  VIB_SEVERE,
  evidenceSentence,
  type Scenario,
} from '../sim/engine';
import { useLiveMotor } from '../sim/live';
import { useRaf } from '../hooks/useRaf';
import { useReveal } from '../hooks/useReveal';
import { useReducedMotion } from '../hooks/useReducedMotion';
import { useAuth } from '../hooks/useAuth';
import { href } from '../hooks/useRoute';
import { api, ApiError, type EventResult } from '../lib/api';
import Gauge from './Gauge';
import MlPanel from './MlPanel';
import Scope from './Scope';
import RootCauseGraph from './RootCauseGraph';
import { CalibrateBadge, Section, SectionHeader, SimBadge } from './ui';

const SCENARIOS: { id: Scenario; label: string; hint: string; icon: LucideIcon }[] = [
  { id: 'normal', label: 'Normal run', hint: 'Healthy baseline', icon: Play },
  { id: 'jam', label: 'Jar jam', hint: 'Loop 1 instant stop', icon: AlertOctagon },
  { id: 'vent', label: 'Blocked ventilation', hint: 'Overheat warning → stop', icon: Flame },
  { id: 'bearing', label: 'Bearing wear / imbalance', hint: 'Early warning, no trip', icon: Waves },
];

const SEV_COLORS = ['#22C55E', '#F2A900', '#F97316', '#E31E24'];
const SCOPE_N = 220;

const SUGGESTED: Partial<Record<GraphNode, string>> = {
  VENT: 'Clean the ventilation path; inspect the cooling fan',
  BRG: 'Inspect motor bearing set; replace if worn',
  OVL: 'Inspect blade assembly and coupler; review load habits',
  IMB: 'Inspect blade and jar seating for imbalance',
  SUPP: 'Check supply and DC-bus capacitor',
};

type Hitl = null | 'approved' | 'rejected' | 'editing' | 'edited';

export default function Simulator() {
  const reduced = useReducedMotion();
  const [panelRef, inView] = useReveal<HTMLDivElement>(0.05);
  // live data: continuous synthetic simulator -> ingestion -> quality -> features -> Isolation Forest + XGBoost
  const { view: s, actions } = useLiveMotor();
  const angle = useRef(0);
  const [, setFrame] = useState(0);
  const [hitl, setHitl] = useState<Hitl>(null);
  const [editText, setEditText] = useState('');
  const { user } = useAuth();
  const [report, setReport] = useState(false);
  const [reportMsg, setReportMsg] = useState<string | null>(null);
  const reported = useRef<string>('');

  // fan animation only (the signals themselves come from the live backend); paused off-screen and under reduced motion
  const advance = useCallback((dt: number) => {
    angle.current = (angle.current + (s.rpm / 60) * 360 * dt * 0.02) % 360; // visual rotation, slowed 50x
  }, [s.rpm]);
  useRaf(
    dt => {
      advance(dt);
      setFrame(f => (f + 1) % 1e6);
    },
    inView && !reduced,
  );

  const tripped = !!s.trip;
  const diag = s.diag;
  // most recent raw samples from the live simulator (3.2 kHz), normalised for the scope
  const cur = { current: s.waveCurrent.slice(-SCOPE_N) };
  const vib = { current: s.waveVib.slice(-SCOPE_N) };
  const [ctlMsg, setCtlMsg] = useState<string | null>(null);

  const start = (id: Scenario) => {
    setHitl(null);
    actions.selectScenario(id).then(() => setCtlMsg(null)).catch(e => setCtlMsg(e instanceof Error ? e.message : 'Command failed'));
  };
  const manualRestart = () => {
    actions.reset().then(() => setCtlMsg(null)).catch(e => setCtlMsg(e instanceof Error ? e.message : 'Command failed'));
  };
  const stepOnce = () => {
    actions.refresh();
  };

  // ------- derived display values -------
  const sev = s.severity;

  // "Report to my account": send each new severity level to the backend as a simulated device event
  const reportCause = tripped ? s.trip!.rule : diag.top?.root ?? 'unknown';
  useEffect(() => {
    if (!report || user?.role !== 'customer' || sev < 0) return;
    const key = `${s.scenario}|${sev}|${reportCause}`;
    if (reported.current === key) return;
    reported.current = key;
    const KINDS = ['info', 'warning', 'critical', 'stop'] as const;
    const kind = KINDS[sev as 0 | 1 | 2 | 3];
    api<EventResult>('/customer/simulate', {
      body: { kind, cause: reportCause, confidence: diag.top?.confidence, evidence: evidenceSentence(diag) },
    })
      .then(r => {
        const d = r.decision;
        setReportMsg(
          [`Reported ${kind}`, d.showPopup && 'popup', d.notifyHavells && 'Havells notified', r.call ? `call ${r.call.mode === 'dry-run' ? '(dry run)' : 'placed'}` : d.callSkipped && `no call: ${d.callSkipped}`]
            .filter(Boolean)
            .join(' · '),
        );
      })
      .catch(e => setReportMsg(e instanceof ApiError ? e.message : 'Report failed'));
  }, [report, user, sev, s.scenario, reportCause]); // eslint-disable-line react-hooks/exhaustive-deps
  const sevLabel = sev >= 0 ? SEVERITY[sev].level : 'Normal';
  const top = diag.top;
  const confPct = top ? Math.round(top.confidence * 100) : 0;

  const status = tripped
    ? `Loop 1 tripped: ${s.trip!.rule}. Motor cut. Manual restart required.`
    : sev >= 0
      ? `Severity ${sevLabel}. ${!top ? 'Minor drift, no cause identified yet.' : diag.uncertain ? 'Uncertain, service inspection needed.' : `Likely cause: ${GRAPH_LABELS[top.root]}.`}`
      : `Scenario: ${SCENARIOS.find(x => x.id === s.scenario)!.label}. All signals normal.`;

  const customerMsg = tripped
    ? s.trip!.rule === 'Stall / jam'
      ? 'Mixer stopped to protect the motor. Unplug it, clear the jar, then restart it manually.'
      : CUSTOMER_MESSAGE
    : sev < 1
      ? null
      : top?.root === 'VENT' && !diag.uncertain
        ? CUSTOMER_MESSAGE
        : top?.root === 'BRG' && !diag.uncertain
          ? 'Your mixer is showing early signs of wear. Please book the suggested service visit.'
          : 'We noticed something unusual. A service check is recommended.';

  const ampColor = s.current > JAM_CURRENT ? '#E31E24' : s.current > 1.1 * RATED_A ? '#F2A900' : '#22C55E';
  const rpmColor = s.rpm < JAM_RPM_FRAC * CMD_RPM ? '#E31E24' : s.rpm < 0.7 * CMD_RPM ? '#F2A900' : '#22C55E';
  const tempColor = s.temp >= TEMP_STOP ? '#E31E24' : s.temp >= TEMP_WARN ? '#F2A900' : '#22C55E';
  const vibColor = s.vib >= VIB_SEVERE ? '#E31E24' : s.vib > 1.6 ? '#F2A900' : '#22C55E';

  return (
    <Section id="simulator" tone="light" labelledBy="sim-title">
      <SectionHeader
        id="sim-title"
        eyebrow="Live fault simulator"
        title={<>Break it,<br />watch it protect itself</>}
        intro={
          <>
            Pick a scenario. Loop 1 stops the motor on hard limits; Loops 2 and 3 diagnose, explain and route to a human.{' '}
            <SimBadge className="ml-1 text-[#B3171C]" />
          </>
        }
      />

      <div ref={panelRef} className="rounded-[28px] bg-[#111114] p-3 text-[#F6F4EF] shadow-2xl sm:p-6">
        <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-white/10 pb-4">
          <SimBadge className="text-[#FF8A8E]" />
          {user?.role === 'customer' ? (
            <label className="flex items-center gap-2 rounded-full border border-white/15 px-3 py-1 text-xs">
              <input type="checkbox" checked={report} onChange={e => { setReport(e.target.checked); reported.current = ''; }} className="h-3.5 w-3.5 accent-[#E31E24]" />
              Report to my account
            </label>
          ) : (
            <a href={href('/login')} className="rounded-full border border-white/15 px-3 py-1 text-xs opacity-70 hover:opacity-100">
              Log in to send alerts to your account
            </a>
          )}
          <CalibrateBadge label="thresholds are starting values" />
          {s.motors.length > 1 && (
            <span className="flex items-center gap-1" role="group" aria-label="Live motor">
              {s.motors.map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => actions.setMotor(m)}
                  aria-pressed={m === s.motorId}
                  className={`rounded-full border px-3 py-1 font-mono text-[11px] ${m === s.motorId ? 'border-[#E31E24] bg-[#E31E24]/15' : 'border-white/15 opacity-70 hover:opacity-100'}`}
                >
                  {m}
                </button>
              ))}
            </span>
          )}
          <span className="ml-auto font-mono text-xs opacity-60">
            {s.connected
              ? `live · ${s.motorId} · ${s.backendScenario.replace(/_/g, ' ')} · sim t = ${s.t.toFixed(1)} s`
              : `live backend not reachable${s.error ? `: ${s.error}` : ''}`}
          </span>
        </div>

        {ctlMsg && (
          <p className="-mt-2 mb-4 rounded-xl bg-white/[0.06] px-3 py-2 font-mono text-[11px]" aria-live="polite">
            {ctlMsg}
          </p>
        )}
        {report && reportMsg && (
          <p className="-mt-2 mb-4 rounded-xl bg-white/[0.06] px-3 py-2 font-mono text-[11px]" aria-live="polite">
            {reportMsg} · <a href={href('/customer')} className="underline">open my dashboard</a>
          </p>
        )}
        <p className="sr-only" aria-live="polite">
          {status}
        </p>

        <div className="grid gap-5 lg:grid-cols-[250px,1fr]">
          {/* scenario controls */}
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-1" role="group" aria-label="Scenarios">
              {SCENARIOS.map(sc => {
                const Icon = sc.icon;
                const active = s.scenario === sc.id;
                return (
                  <button
                    key={sc.id}
                    type="button"
                    onClick={() => start(sc.id)}
                    disabled={tripped}
                    aria-pressed={active}
                    className={`flex min-h-[64px] items-center gap-3 rounded-2xl border px-3 py-3 text-left transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${
                      active ? 'border-[#E31E24] bg-[#E31E24]/15' : 'border-white/10 bg-white/[0.03] hover:border-white/30'
                    }`}
                  >
                    <Icon aria-hidden className={`h-5 w-5 shrink-0 ${active ? 'text-[#FF5A5F]' : 'opacity-70'}`} />
                    <span>
                      <span className="block text-sm font-semibold leading-tight">{sc.label}</span>
                      <span className="mt-0.5 block text-[11px] opacity-60">{sc.hint}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            {tripped && (
              <div className="rounded-2xl border border-[#E31E24]/50 bg-[#E31E24]/10 p-3 text-xs leading-relaxed">
                Scenario buttons are locked. The motor never restarts on its own
                {s.pendingResetS != null ? ` (the simulated user presses restart in ${Math.max(0, s.pendingResetS).toFixed(0)} s)` : ''}.
                <button
                  type="button"
                  onClick={manualRestart}
                  className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-[#F6F4EF] px-4 py-3 text-sm font-semibold text-[#111] transition-transform duration-150 hover:scale-[1.02]"
                >
                  <Power aria-hidden className="h-4 w-4" /> Manual restart
                </button>
              </div>
            )}

            {reduced && (
              <button
                type="button"
                onClick={stepOnce}
                className="flex items-center justify-center gap-2 rounded-xl border border-white/20 px-4 py-3 text-sm font-semibold hover:bg-white/10"
              >
                <SkipForward aria-hidden className="h-4 w-4" /> Step +1 s
              </button>
            )}

            <button
              type="button"
              onClick={() => start(s.scenario)}
              disabled={tripped}
              className="flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-xs font-medium opacity-70 hover:opacity-100 disabled:opacity-30"
            >
              <RotateCcw aria-hidden className="h-3.5 w-3.5" /> Replay scenario
            </button>
          </div>

          {/* instruments */}
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              {SEVERITY.map((x, i) => (
                <span
                  key={x.level}
                  className="rounded-full border px-3 py-1 font-mono text-[11px] uppercase tracking-wider transition-colors duration-300"
                  style={
                    sev === i
                      ? { borderColor: SEV_COLORS[i], background: `${SEV_COLORS[i]}33`, color: '#fff' }
                      : { borderColor: 'rgba(255,255,255,0.12)', color: 'rgba(246,244,239,0.45)' }
                  }
                >
                  {x.level}
                </span>
              ))}
            </div>

            {tripped && (
              <div role="alert" className="flex flex-col gap-3 rounded-2xl border-2 border-[#E31E24] bg-[#E31E24]/15 p-4 sm:flex-row sm:items-center">
                <AlertOctagon aria-hidden className="blink h-8 w-8 shrink-0 text-[#FF5A5F]" />
                <div className="flex-1">
                  <p className="font-display text-2xl uppercase tracking-tight text-[#FF6B70] sm:text-3xl">Loop 1 tripped</p>
                  <p className="text-sm opacity-85">
                    {s.trip!.rule}: rule held {s.trip!.heldMs} ms (debounce), then motor drive cut. Deterministic rule, no ML in the stop path.
                  </p>
                </div>
                <div className="flex items-center gap-2 rounded-xl bg-black/40 px-4 py-3 font-mono">
                  <Timer aria-hidden className="h-5 w-5 text-[#F2A900]" />
                  <span className="text-xs opacity-70">detected → motor cut</span>
                  <span className="text-2xl text-[#F2A900]">{s.trip!.cutMs} ms</span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-[auto,repeat(4,minmax(0,1fr))]">
              <div className="col-span-2 flex items-center justify-center gap-3 rounded-2xl border border-white/10 bg-white/[0.03] p-3 md:col-span-1 md:flex-col">
                <svg viewBox="-50 -50 100 100" className="h-20 w-20" aria-hidden>
                  <circle r={46} fill="none" stroke="rgba(255,255,255,0.15)" strokeWidth={3} />
                  <g transform={`rotate(${angle.current.toFixed(1)})`} style={{ opacity: tripped ? 0.5 : 1 }}>
                    {[0, 120, 240].map(a => (
                      <path key={a} d="M0 0 C10 -14 26 -20 38 -12 C22 -6 10 0 0 0Z" fill={tripped ? '#E31E24' : '#F6F4EF'} transform={`rotate(${a})`} />
                    ))}
                  </g>
                  <circle r={6} fill="#111114" stroke="#F6F4EF" strokeWidth={2} />
                </svg>
                <span className="font-mono text-[10px] uppercase tracking-wider opacity-70">{tripped ? 'Motor cut · frozen' : s.running ? 'Motor running' : 'Stopped'}</span>
              </div>
              <Gauge label="Current" value={s.current} min={0} max={16} unit="A" decimals={1} color={ampColor} marks={[{ value: 1.5 * RATED_A, color: '#E31E24' }]} />
              <Gauge label="RPM" value={s.rpm} min={0} max={24000} unit="rpm" color={rpmColor} marks={[{ value: JAM_RPM_FRAC * CMD_RPM, color: '#E31E24' }]} />
              <Gauge
                label="Winding temp"
                value={s.temp}
                min={20}
                max={130}
                unit="°C"
                color={tempColor}
                marks={[
                  { value: TEMP_WARN, color: '#F2A900' },
                  { value: TEMP_STOP, color: '#E31E24' },
                ]}
              />
              <Gauge label="Vibration RMS" value={s.vib} min={0} max={5} unit="× baseline" decimals={2} color={vibColor} marks={[{ value: VIB_SEVERE, color: '#E31E24' }]} />
            </div>

            <Scope
              frozen={tripped}
              traces={[
                { label: 'Phase current', color: '#5EEAD4', data: cur.current },
                { label: `Vibration · kurtosis ${s.kurt.toFixed(1)}`, color: '#F5C542', data: vib.current },
              ]}
            />
            <p className="font-mono text-[10px] leading-relaxed opacity-50">
              Illustrative: rated {RATED_A} A, commanded {CMD_RPM.toLocaleString('en-IN')} RPM, warn {TEMP_WARN} °C, stop {TEMP_STOP} °C, jam = RPM &lt; 30% and
              current &gt; 1.5× rated for 150 ms. All 🔧. Waveform time base is not to scale.
            </p>
            <MlPanel view={s} />
          </div>
        </div>

        {/* root cause */}
        <div className="mt-8 grid gap-5 lg:grid-cols-[1.65fr,1fr]">
          <div className="min-w-0">
            <h3 className="mb-3 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">Root-cause agent · knowledge graph</h3>
            <RootCauseGraph diag={diag} tripped={tripped} />
          </div>
          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold uppercase tracking-[0.16em] opacity-80">Ranked causes</h3>
            {diag.observed.length === 0 ? (
              <p className="rounded-2xl border border-white/10 p-4 text-sm opacity-70">No anomaly. Store features only.</p>
            ) : diag.ranked.length === 0 ? (
              <p className="rounded-2xl border border-[#F2A900]/60 bg-[#F2A900]/10 p-4 text-sm">
                {evidenceSentence(diag)}. <strong className="text-[#F5C542]">Uncertain, service inspection needed.</strong>
              </p>
            ) : (
              <ol className="flex flex-col gap-2">
                {diag.ranked.map((r, i) => (
                  <li key={r.root} className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
                    <div className="flex items-baseline justify-between gap-2 text-sm">
                      <span className={i === 0 ? 'font-semibold' : 'opacity-75'}>
                        {i + 1}. {GRAPH_LABELS[r.root]}
                      </span>
                      <span className="font-mono text-xs">{Math.round(r.confidence * 100)}%</span>
                    </div>
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full origin-left rounded-full"
                        style={{
                          transform: `scaleX(${r.confidence})`,
                          background: i === 0 && !diag.uncertain ? '#FF5A5F' : '#F2A900',
                          transition: 'transform 300ms var(--ease)',
                        }}
                      />
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {top && (
              <div className={`rounded-2xl border p-3 text-sm ${diag.uncertain ? 'border-[#F2A900]/60 bg-[#F2A900]/10' : 'border-white/10'}`}>
                <p className="font-mono text-xs leading-relaxed">{evidenceSentence(diag)}</p>
                {diag.uncertain && <p className="mt-2 font-semibold text-[#F5C542]">Uncertain, service inspection needed.</p>}
              </div>
            )}
            <p className="text-[11px] leading-relaxed opacity-50">
              Scoring is illustrative: a cause gains confidence for each observed symptom it explains and loses it for each predicted symptom that is absent.
              Low bus voltage is ruled out because the DC-bus sensor reads normal. Below 60% the agent declines to name a cause.
            </p>
          </div>
        </div>

        {/* messages */}
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <div>
            <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
              <Smartphone aria-hidden className="h-4 w-4" /> Customer sees
            </h3>
            <div className="relative min-h-[150px] overflow-hidden rounded-2xl border border-white/10 bg-white/[0.02] p-4">
              <div
                className="rounded-2xl bg-[#F6F4EF] p-4 text-[#111]"
                style={{
                  opacity: customerMsg ? 1 : 0,
                  transform: customerMsg ? 'translateY(0)' : 'translateY(24px)',
                  transition: 'opacity 650ms var(--ease), transform 650ms var(--ease)',
                }}
              >
                <p className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: sev >= 0 ? (sev === 0 ? '#15803D' : sev === 1 ? '#7A5500' : '#B3171C') : '#555' }}>
                  {sevLabel}
                </p>
                <p className="mt-1 text-[15px] font-medium leading-snug">{customerMsg ?? ' '}</p>
              </div>
              {!customerMsg && <p className="absolute inset-0 grid place-items-center text-sm opacity-50">No popup. Simple, only when needed.</p>}
            </div>
          </div>

          <div>
            <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
              <Wrench aria-hidden className="h-4 w-4" /> Havells service sees
            </h3>
            <div
              className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 font-mono text-xs leading-relaxed"
              style={{
                opacity: sev >= 1 ? 1 : 0.45,
                transition: 'opacity 650ms var(--ease)',
              }}
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] uppercase tracking-wider opacity-70">Ticket draft · SIM-0001</span>
                <span className="rounded-full px-2 py-0.5 text-[10px] uppercase" style={{ background: sev >= 0 ? `${SEV_COLORS[sev]}33` : 'rgba(255,255,255,0.08)' }}>
                  {sevLabel}
                </span>
              </div>
              <dl className="grid grid-cols-[88px,1fr] gap-x-2 gap-y-1">
                <dt className="opacity-55">Cause</dt>
                <dd>{top ? (diag.uncertain ? 'Uncertain' : GRAPH_LABELS[top.root]) : '—'}</dd>
                <dt className="opacity-55">Confidence</dt>
                <dd>{top ? `${confPct}%` : '—'}</dd>
                <dt className="opacity-55">Trends</dt>
                <dd>
                  I {s.current.toFixed(1)} A · {Math.round(s.rpm).toLocaleString('en-IN')} rpm · {s.temp.toFixed(0)} °C · vib {s.vib.toFixed(2)}× · kurt {s.kurt.toFixed(1)}
                </dd>
                <dt className="opacity-55">Action</dt>
                <dd>
                  {hitl === 'edited' && editText
                    ? editText
                    : tripped
                      ? 'Motor already stopped by Loop 1. Notify service immediately; restart only manually.'
                      : top && !diag.uncertain
                        ? SUGGESTED[top.root] ?? 'Inspect'
                        : 'Uncertain, service inspection needed.'}
                </dd>
              </dl>

              {sev >= 2 && (
                <div className="mt-4 border-t border-white/10 pt-3 font-sans">
                  {hitl === null && (
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Human-in-the-loop decision">
                      <button type="button" onClick={() => setHitl('approved')} className="flex items-center gap-1.5 rounded-lg bg-[#22C55E] px-3 py-2 text-xs font-semibold text-[#06210F]">
                        <Check aria-hidden className="h-3.5 w-3.5" /> Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditText(top && !diag.uncertain ? SUGGESTED[top.root] ?? '' : '');
                          setHitl('editing');
                        }}
                        className="flex items-center gap-1.5 rounded-lg border border-white/25 px-3 py-2 text-xs font-semibold"
                      >
                        <Pencil aria-hidden className="h-3.5 w-3.5" /> Edit
                      </button>
                      <button type="button" onClick={() => setHitl('rejected')} className="flex items-center gap-1.5 rounded-lg border border-[#E31E24]/60 px-3 py-2 text-xs font-semibold text-[#FF8A8E]">
                        <X aria-hidden className="h-3.5 w-3.5" /> Reject
                      </button>
                    </div>
                  )}
                  {hitl === 'editing' && (
                    <form
                      onSubmit={e => {
                        e.preventDefault();
                        setHitl('edited');
                      }}
                      className="flex flex-col gap-2"
                    >
                      <label htmlFor="hitl-edit" className="text-[11px] uppercase tracking-wider opacity-70">
                        Edit recommended action
                      </label>
                      <textarea
                        id="hitl-edit"
                        value={editText}
                        onChange={e => setEditText(e.target.value)}
                        rows={2}
                        className="rounded-lg border border-white/20 bg-black/40 p-2 font-mono text-xs text-[#F6F4EF]"
                      />
                      <button type="submit" className="self-start rounded-lg bg-[#F6F4EF] px-3 py-2 text-xs font-semibold text-[#111]">
                        Save &amp; approve
                      </button>
                    </form>
                  )}
                  {(hitl === 'approved' || hitl === 'edited' || hitl === 'rejected') && (
                    <p className="text-xs leading-relaxed">
                      <span className={hitl === 'rejected' ? 'text-[#FF8A8E]' : 'text-[#4ADE80]'}>
                        HITL · {hitl === 'rejected' ? 'rejected' : hitl === 'edited' ? 'edited and approved' : 'approved'} by service engineer.
                      </span>{' '}
                      <span className="opacity-70">Logged (who, what, evidence, time). Outcome goes back to training data.</span>
                    </p>
                  )}
                </div>
              )}
              {sev < 2 && <p className="mt-3 font-sans text-[11px] opacity-60">HITL approval appears at Critical severity.</p>}
            </div>
          </div>
        </div>

        <p className="mt-6 flex items-center gap-2 text-[11px] opacity-50">
          <Fan aria-hidden className="h-3.5 w-3.5" /> Simulation only. Values are illustrative and do not come from a real device.
        </p>
      </div>
    </Section>
  );
}
