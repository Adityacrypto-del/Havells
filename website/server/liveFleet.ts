/**
 * Live fleet: virtual mixer-grinder motors generating feature windows in real time (every 0.25 s).
 *
 * Mostly healthy running; faults start at random (auto mode) or on demand. Each motor plays its own MCU:
 * Loop 1 rules (README §5.2) trip the motor, which then stays stopped until a manual restart.
 * Loop 2 uses the same edge thresholds and root-cause agent as the recorded-fleet page.
 *
 * Storage follows database/fault_capture.py: the last PRE_S seconds of windows live in memory only;
 * when a fault event fires, they are written to live.db linked to that event, and recording continues
 * POST_S seconds past the last sign of the fault. Healthy running is never stored.
 *
 * Healthy levels come from the dataset's sensor-fault runs (motor itself normal); fault signatures
 * follow the per-fault feature statistics of data/mixer/mixer.db. All values are synthetic.
 */
import { diagnose, type Diagnosis } from '../src/sim/engine.ts';
import { describe } from './policy.ts';
import { edgeFor, type Edge } from './fleet.ts';
import * as L from './liveDb.ts';

const TICK_MS = 250;
const WINDOW_MS = 500;
const PRE_S = 10;
const POST_S = 5;
const MOTORS = ['LIVE_001', 'LIVE_002', 'LIVE_003', 'LIVE_004'];
const SPEEDS = [15000, 18500, 22000];
const JARS = [
  { jar: 'dry', mode: 'dry_grinding', load: 1.0 },
  { jar: 'wet', mode: 'wet_grinding', load: 0.8 },
  { jar: 'chutney', mode: 'chutney', load: 0.9 },
  { jar: 'blender', mode: 'blending', load: 0.7 },
];

export const FAULTS = ['bearing_wear', 'blocked_ventilation', 'imbalance', 'overload', 'jar_jam', 'sensor_fault'] as const;
export type FaultCode = (typeof FAULTS)[number];
type Sev = 'low' | 'medium' | 'high';
type Phase = 'off' | 'startup' | 'steady' | 'shutdown' | 'tripped';

// 🔧 Loop 1 limits (README §5.2 starting values, in this simulator's units)
const LIMIT = { tempStopC: 110, stallFrac: 0.3, stallPeakA: 4.5, severeVibG: 0.9, overloadA: 2.6 };
const DEBOUNCE = { temp: 2, stall: 2, vib: 4, overload: 20, sensor: 4 }; // windows of 0.25 s
const AUTO_FAULT_P = 0.25; // chance that a run develops a fault in auto mode (most runs stay healthy)
const AUTO_RESTART_S = 20; // simulated customer presses restart after a trip (auto mode only)
const ROOT_TO_FAULT: Record<string, string> = { BRG: 'bearing_wear', VENT: 'blocked_ventilation', IMB: 'imbalance', OVL: 'overload', SUPP: 'supply_problem' };
const TRIP_TO_FAULT: Record<string, string> = {
  'Stall / jam': 'jar_jam',
  'Severe vibration': 'imbalance',
  'Sustained overload': 'overload',
  'Sensor critical failure': 'sensor_fault',
};

interface Fault {
  code: FaultCode;
  sev: Sev;
  t: number; // seconds since onset (negative = scheduled)
  sensorKind?: 'stuck_sensor' | 'sensor_disconnect' | 'noise_burst';
  scenario: string;
}

interface Win {
  ts: number;
  f: Record<string, number>;
  phase: Phase;
  quality: string;
  truth: { code: string; sev: Sev; scenario: string } | null;
  mode: string;
  speed: number;
  runtime: number;
}

interface Motor {
  id: string;
  jar: (typeof JARS)[number];
  speed: number;
  phase: Phase;
  phaseT: number;
  phaseLen: number;
  rpm: number;
  temp: number;
  runtime: number;
  fault: Fault | null;
  trip: { rule: string; ts: number } | null;
  counters: Record<keyof typeof DEBOUNCE, number>;
  buffer: Win[];
  capture: { eventId: number; until: number; stored: number } | null;
  streak: { root: string | null; n: number };
  raised: Set<string>;
  lastDiag: Diagnosis | null;
  lastWin: Win | null;
  lastEdge: Edge | null;
  lastEvent: { id: number; kind: string; severity: string; rule: string | null; ts: number } | null;
  lastDiagBeforeTrip: Diagnosis | null;
  badStreak: number;
  stats: { discarded: number; stored: number; events: number; trips: number };
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(Math.random() * xs.length)];
const gauss = (s: number) => (Math.random() + Math.random() + Math.random() - 1.5) * s * 1.4;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

let motors: Motor[] = [];
let timer: NodeJS.Timeout | null = null;
let autoFaults = true;
let listeners = new Set<(snap: unknown) => void>();

function newMotor(id: string): Motor {
  return {
    id,
    jar: pick(JARS),
    speed: pick(SPEEDS),
    phase: 'off',
    phaseT: 0,
    phaseLen: rnd(1, 4),
    rpm: 0,
    temp: rnd(31, 36),
    runtime: 0,
    fault: null,
    trip: null,
    counters: { temp: 0, stall: 0, vib: 0, overload: 0, sensor: 0 },
    buffer: [],
    capture: null,
    streak: { root: null, n: 0 },
    raised: new Set(),
    lastDiag: null,
    lastWin: null,
    lastEdge: null,
    lastEvent: null,
    lastDiagBeforeTrip: null,
    badStreak: 0,
    stats: { discarded: 0, stored: 0, events: 0, trips: 0 },
  };
}

const severityDuration: Record<Sev, number> = { high: 14, medium: 26, low: 45 };

function scheduleFault(m: Motor, code?: FaultCode, sev?: Sev, inS = 0) {
  const c = code ?? pick(['bearing_wear', 'bearing_wear', 'blocked_ventilation', 'imbalance', 'overload', 'jar_jam', 'sensor_fault'] as const);
  const s = sev ?? pick(['low', 'medium', 'high', 'high'] as const);
  m.fault = {
    code: c,
    sev: s,
    t: -inS,
    scenario: `LIVE_${c.toUpperCase()}_${s.toUpperCase()}`,
    sensorKind: c === 'sensor_fault' ? pick(['stuck_sensor', 'sensor_disconnect', 'noise_burst'] as const) : undefined,
  };
}

function setPhase(m: Motor, p: Phase, len = 0) {
  m.phase = p;
  m.phaseT = 0;
  m.phaseLen = len;
}

// ---------------------------------------------------------------------------
// one 0.25 s window of physics + features
// ---------------------------------------------------------------------------

function step(m: Motor, dt: number): Win {
  m.phaseT += dt;
  const f = m.fault && m.fault.t >= 0 ? m.fault : null;
  if (m.fault) m.fault.t += dt;
  const p = f ? clamp(f.t / severityDuration[f.sev], 0, 1) : 0; // fault progress
  const sevMult = f ? { low: 0.6, medium: 0.85, high: 1.1 }[f.sev] : 0;

  // healthy duty cycle: off → startup → steady → shutdown → off
  if (m.phase === 'off' && m.phaseT >= m.phaseLen) {
    m.jar = pick(JARS);
    m.speed = pick(SPEEDS);
    m.runtime = 0;
    setPhase(m, 'startup', 1);
    if (autoFaults && !m.fault && Math.random() < AUTO_FAULT_P) scheduleFault(m, undefined, undefined, rnd(4, 16));
  } else if (m.phase === 'startup' && m.phaseT >= m.phaseLen) setPhase(m, 'steady', rnd(20, 45));
  else if (m.phase === 'steady' && m.phaseT >= m.phaseLen && !(f && f.code !== 'jar_jam' && p < 1 && f.t < 60)) {
    setPhase(m, 'shutdown', 1);
  } else if (m.phase === 'shutdown' && m.phaseT >= m.phaseLen) {
    setPhase(m, 'off', rnd(3, 7));
    m.fault = null; // a fault episode ends with the run
    m.raised.clear();
  } else if (m.phase === 'tripped' && autoFaults && m.phaseT >= AUTO_RESTART_S) {
    restart(m, 'customer (simulated)');
  }

  const running = m.phase === 'startup' || m.phase === 'steady' || m.phase === 'shutdown';
  const target = m.phase === 'steady' ? m.speed : m.phase === 'startup' ? m.speed * clamp(m.phaseT / 1, 0, 1) : m.phase === 'shutdown' ? m.speed * clamp(1 - m.phaseT, 0, 1) : 0;
  let load = m.jar.load;
  let runFrac = running ? 1 : 0;

  // rpm
  let rpmTarget = target * (1 - 0.004 * load);
  if (f?.code === 'jar_jam' && m.phase === 'steady') rpmTarget = target * clamp(1 - f.t / 0.6, 0.05, 1) * 0.25 + target * clamp(1 - f.t / 0.3, 0, 0.75);
  if (m.phase === 'tripped') rpmTarget = 0;
  m.rpm += (rpmTarget - m.rpm) * (m.phase === 'tripped' ? 0.85 : 0.7);
  if (m.rpm < 30) m.rpm = 0;
  const rpm = Math.max(0, m.rpm + (m.rpm > 0 ? gauss(45) : 0));

  // current
  let irms = running ? 0.55 + 0.55 * (m.speed / 22000) + 0.25 * load + gauss(0.03) : 0.04 + Math.abs(gauss(0.01));
  if (f?.code === 'bearing_wear') irms *= 1 + 0.12 * p;
  if (f?.code === 'overload' && running) {
    load *= 1 + 0.8 * p;
    irms += 1.7 * p * sevMult;
  }
  let imax = irms * 1.25 + Math.abs(gauss(0.05));
  if (f?.code === 'jar_jam' && m.phase === 'steady') {
    irms = 1.6 + gauss(0.05);
    imax = 5.33 + gauss(0.02);
  }
  if (f?.code === 'overload' && running) imax = irms * (1.25 + 0.2 * p);
  if (m.phase === 'tripped') {
    irms = 0.04 + Math.abs(gauss(0.01));
    imax = irms * 1.2;
    runFrac = 0;
  }

  // winding temperature: I²R heating vs cooling (time-compressed)
  let heat = 0.42 * irms * irms;
  let cool = 0.02;
  if (f?.code === 'bearing_wear') heat *= 1 + 0.4 * p;
  if (f?.code === 'blocked_ventilation' && running) {
    cool *= 1 - 0.85 * p;
    heat += (0.4 + 1.9 * p) * sevMult;
  }
  if (f?.code === 'overload' && running) heat *= 1 + 0.6 * p;
  const prevTemp = m.temp;
  m.temp += (heat - cool * (m.temp - 30)) * dt;
  const ctemp = 30 + 0.45 * (m.temp - 30) + gauss(0.3);

  // vibration
  const sp = rpm / 22000;
  let v1x = running ? 0.06 + 0.04 * sp + Math.abs(gauss(0.008)) : 0.005;
  let hf = running ? 0.03 + Math.abs(gauss(0.004)) : 0.003;
  let kurt = 3 + gauss(0.15);
  let vib = running ? 0.12 + 0.05 * sp + Math.abs(gauss(0.01)) : 0.01;
  if (f?.code === 'bearing_wear' && running) {
    hf += 0.095 * p * sevMult;
    kurt += 2.5 * p;
    vib += 0.08 * p;
  }
  if (f?.code === 'imbalance' && running) {
    v1x += 0.65 * p * sevMult;
    vib += 0.95 * p * sevMult;
  }
  if (f?.code === 'jar_jam' && m.phase === 'steady') {
    vib = 0.05;
    v1x = 0.03;
    kurt = 6.8;
  }
  if (m.phase === 'tripped') {
    vib = 0.01;
    v1x = 0.004;
    hf = 0.003;
  }

  const vdc = 320 + gauss(1.5);
  const feats: Record<string, number> = {
    rpm_mean: rpm,
    rpm_min: Math.max(0, rpm - Math.abs(gauss(80))),
    rpm_std: rpm > 0 ? 40 + Math.abs(gauss(15)) : 0,
    target_rpm_mean: target,
    rpm_deviation_frac: target > 0 ? (target - rpm) / target : 0,
    rpm_drop_rate_rpm_s: Math.max(0, ((m.lastWin?.f.rpm_mean ?? rpm) - rpm) / dt),
    i_rms_mean_a: irms,
    i_rms_max_a: imax,
    i_rms_rise_rate_a_s: Math.max(0, (irms - (m.lastWin?.f.i_rms_mean_a ?? irms)) / dt),
    iph_rms_a: irms,
    iph_peak_a: imax * Math.SQRT2,
    iph_crest: 1.41 + Math.abs(gauss(0.05)),
    i_dc_mean_a: irms * 0.9,
    i_dc_max_a: imax * 0.9,
    input_power_w: vdc * irms * 0.9 * (running ? 1 : 0.1),
    vdc_mean_v: vdc,
    vdc_min_v: vdc - Math.abs(gauss(3)),
    vdc_std_v: 1 + Math.abs(gauss(0.3)),
    mains_v_mean: 230 + gauss(1),
    mains_i_mean_a: irms * 1.4,
    winding_temp_c: m.temp,
    winding_temp_slope_c_min: ((m.temp - prevTemp) / dt) * 60,
    controller_temp_c: ctemp,
    vib_overall_rms_g: vib,
    vib_x_rms: vib * 0.6,
    vib_y_rms: vib * 0.55,
    vib_z_rms: vib * 0.58,
    vib_x_kurtosis: kurt,
    vib_y_kurtosis: kurt + gauss(0.1),
    vib_z_kurtosis: kurt + gauss(0.1),
    vib_x_crest: 3 + (kurt - 3) * 0.4,
    vib_x_peak: vib * (3 + (kurt - 3) * 0.4),
    vib_1x_g: v1x,
    vib_2x_g: v1x * 0.35,
    vib_3x_g: v1x * 0.15,
    vib_hf_residual_g: hf,
    vib_env_bpfo_g: (hf - 0.03) * 0.01 + 0.0004,
    vib_blade_pass_g: running ? 0.08 + gauss(0.01) : 0.005,
    running_fraction: runFrac,
    run_time_s: m.runtime,
    missing_fraction_fast: 0,
    missing_fraction_slow: 0,
  };

  // sensor faults corrupt readings, not the motor
  let quality = 'valid';
  if (f?.code === 'sensor_fault' && running && f.t < 3 + 4 * sevMult) {
    quality = f.sensorKind!;
    if (f.sensorKind === 'stuck_sensor') feats.winding_temp_c = m.lastWin?.f.winding_temp_c ?? m.temp;
    if (f.sensorKind === 'sensor_disconnect') {
      feats.winding_temp_c = -20;
      feats.missing_fraction_slow = 1;
    }
    if (f.sensorKind === 'noise_burst') {
      feats.vib_overall_rms_g += Math.abs(gauss(1.2));
      feats.vib_x_kurtosis += 4;
      feats.missing_fraction_fast = 0.02;
    }
  }

  if (running) m.runtime += dt;
  const truth = f && (running || m.phase === 'tripped') ? { code: f.code, sev: f.sev, scenario: f.scenario } : null;
  return { ts: Date.now() / 1000, f: feats, phase: m.phase, quality, truth, mode: m.jar.mode, speed: m.speed, runtime: m.runtime };
}

// ---------------------------------------------------------------------------
// Loop 1 (MCU rules), Loop 2 (diagnosis), capture
// ---------------------------------------------------------------------------

function loop1(m: Motor, w: Win): string | null {
  if (m.phase !== 'steady' && m.phase !== 'startup') return null;
  const c = m.counters;
  const f = w.f;
  c.temp = w.quality === 'valid' && f.winding_temp_c >= LIMIT.tempStopC ? c.temp + 1 : 0;
  c.stall = f.target_rpm_mean > 0 && f.rpm_mean < LIMIT.stallFrac * f.target_rpm_mean && f.i_rms_max_a >= LIMIT.stallPeakA ? c.stall + 1 : 0;
  c.vib = w.quality === 'valid' && f.vib_overall_rms_g >= LIMIT.severeVibG ? c.vib + 1 : 0;
  c.overload = f.i_rms_mean_a >= LIMIT.overloadA ? c.overload + 1 : 0;
  c.sensor = w.quality === 'sensor_disconnect' ? c.sensor + 1 : 0; // winding-temp sensor is safety-critical
  if (c.stall >= DEBOUNCE.stall) return 'Stall / jam';
  if (c.temp >= DEBOUNCE.temp) return 'Winding over-temperature';
  if (c.vib >= DEBOUNCE.vib) return 'Severe vibration';
  if (c.overload >= DEBOUNCE.overload) return 'Sustained overload';
  if (c.sensor >= DEBOUNCE.sensor) return 'Sensor critical failure';
  return null;
}

function storeWindow(m: Motor, w: Win, eventId: number) {
  const id = L.addFeatureWindow({
    device: m.id,
    eventId,
    ts: w.ts,
    windowMs: WINDOW_MS,
    features: w.f,
    phase: w.phase,
    quality: w.quality,
    rpmCommanded: w.f.target_rpm_mean,
    runtimeS: w.runtime,
    mode: w.mode,
    speedSetting: String(w.speed),
  });
  if (w.truth) L.addLabel(m.id, w.truth.code, w.ts, w.truth.sev, { scenario: w.truth.scenario });
  m.stats.stored++;
  if (m.capture) m.capture.stored++;
  return id;
}

/** database/fault_capture.py FaultCapture.fault(): log the event, flush the pre-fault buffer, keep recording. */
function raise(
  m: Motor,
  w: Win,
  ev: { loop: 1 | 2; kind: 'reflex_stop' | 'reflex_warning' | 'diagnosis' | 'sensor_fault'; severity: 'warning' | 'critical' | 'emergency'; rule?: string; actor: string; stopped?: boolean },
  diag: Diagnosis | null,
  faultCode: string | null,
  messages: { customer?: string; service?: string },
) {
  L.tx(() => {
    const eventId = L.logEvent({
      device: m.id,
      ts: w.ts,
      loop: ev.loop,
      kind: ev.kind,
      severity: ev.severity,
      actor: ev.actor,
      rule: ev.rule ?? null,
      motorStopped: ev.stopped,
      details: {
        rpm: +w.f.rpm_mean.toFixed(0),
        target_rpm: +w.f.target_rpm_mean.toFixed(0),
        i_rms_a: +w.f.i_rms_mean_a.toFixed(2),
        i_peak_a: +w.f.i_rms_max_a.toFixed(2),
        winding_temp_c: +w.f.winding_temp_c.toFixed(1),
        vib_rms_g: +w.f.vib_overall_rms_g.toFixed(3),
        quality: w.quality,
        symptoms: m.lastEdge?.symptoms,
      },
    });
    if (!m.capture) {
      // flush the in-memory pre-fault buffer, linked to this event
      m.capture = { eventId, until: w.ts + POST_S, stored: 0 };
      let lastId = 0;
      for (const b of m.buffer) lastId = storeWindow(m, b, eventId);
      m.buffer = [];
      if (lastId) L.setEventWindow(eventId, lastId);
    } else {
      m.capture.until = Math.max(m.capture.until, w.ts + POST_S);
    }
    if (faultCode) L.addDiagnosis(eventId, faultCode, diag?.top?.confidence ?? 1, { rule: ev.rule ?? null, observed: diag?.observed ?? [] });
    if (diag?.ranked.length) L.addRootCauses(eventId, diag.ranked.map(r => ({ node: r.root, p: r.confidence, explained: r.explained })));
    if (messages.customer) L.notify(eventId, 'customer', 'app_popup', messages.customer);
    if (messages.service) L.notify(eventId, 'service', 'dashboard', messages.service);
    m.lastEvent = { id: eventId, kind: ev.kind, severity: ev.severity, rule: ev.rule ?? null, ts: w.ts };
    m.stats.events++;
  });
  const e = m.lastEvent!;
  for (const fn of faultListeners) fn({ eventId: e.id, device: m.id, kind: e.kind, severity: e.severity, rule: e.rule });
}

export interface RaisedEvent {
  eventId: number;
  device: string;
  kind: string;
  severity: string;
  rule: string | null;
}
const faultListeners = new Set<(e: RaisedEvent) => void>();
/** Called after each fault event is committed to live.db (Agent Ops auto-investigation listens here). */
export const onFaultEvent = (fn: (e: RaisedEvent) => void) => (faultListeners.add(fn), () => void faultListeners.delete(fn));

function tick(m: Motor) {
  const w = step(m, TICK_MS / 1000);
  const tripRule = loop1(m, w);
  if (tripRule) {
    // the MCU cuts the drive locally: motor stops, no internet or AI involved
    setPhase(m, 'tripped');
    m.trip = { rule: tripRule, ts: w.ts };
    m.stats.trips++;
    w.phase = 'tripped';
  }
  const edge = edgeFor(w.f, w.phase, w.quality, m.trip?.rule ?? null);
  const diag = diagnose(edge.sensorOk && !edge.tripped ? edge.symptoms : {});
  m.lastEdge = edge;
  m.lastDiag = diag;

  const confident = diag.top && !diag.uncertain ? diag.top.root : null;
  m.streak = confident && confident === m.streak.root ? { root: confident, n: m.streak.n + 1 } : { root: confident, n: confident ? 1 : 0 };
  const sensorBad = w.quality !== 'valid';
  m.badStreak = sensorBad ? m.badStreak + 1 : 0;

  // keep or flush this window per fault-capture rules
  if (m.capture && w.ts > m.capture.until) m.capture = null;
  if (m.capture) {
    storeWindow(m, w, m.capture.eventId);
    if (confident || sensorBad) m.capture.until = Math.max(m.capture.until, w.ts + POST_S); // fault still visible
  } else {
    m.buffer.push(w);
    // older than PRE_S and no fault happened: dropped from memory, never stored
    while (m.buffer.length && m.buffer[0].ts < w.ts - PRE_S) {
      m.buffer.shift();
      m.stats.discarded++;
    }
  }

  // events
  if (tripRule) {
    const diagCode = TRIP_TO_FAULT[tripRule] ?? (m.streak.root ? ROOT_TO_FAULT[m.streak.root] : null) ?? (tripRule === 'Winding over-temperature' ? 'blocked_ventilation' : null);
    const text = describe(tripRule, 'stop');
    raise(m, w, { loop: 1, kind: 'reflex_stop', severity: 'emergency', rule: tripRule, actor: 'reflex_controller', stopped: true }, m.lastDiagBeforeTrip ?? null, diagCode, {
      customer: text.popup,
      service: `${m.id}: Loop 1 ${tripRule}. Motor stopped locally; restart only by hand.`,
    });
  } else if (!edge.tripped) {
    if (m.badStreak >= 2 && !m.raised.has('sensor')) {
      m.raised.add('sensor');
      raise(m, w, { loop: 1, kind: 'sensor_fault', severity: 'warning', rule: w.quality, actor: 'sensor_health_agent' }, null, 'sensor_fault', {
        service: `${m.id}: sensor health ${w.quality.replace(/_/g, ' ')}. Diagnosis suspended for the affected windows.`,
      });
    }
    if (edge.tempWarn && !m.raised.has('tempwarn')) {
      m.raised.add('tempwarn');
      raise(m, w, { loop: 1, kind: 'reflex_warning', severity: 'warning', rule: 'winding_temp_warn', actor: 'reflex_controller' }, diag, null, {
        customer: describe('VENT', 'warning').popup,
      });
    }
    if (confident && m.streak.n >= 4 && !m.raised.has('warn')) {
      m.raised.add('warn');
      raise(m, w, { loop: 2, kind: 'diagnosis', severity: 'warning', actor: 'monitoring_agent' }, diag, ROOT_TO_FAULT[confident] ?? null, {
        customer: describe(confident, 'warning').popup,
      });
    }
    if (confident && m.streak.n >= 40 && !m.raised.has('critical')) {
      m.raised.add('critical');
      raise(m, w, { loop: 2, kind: 'diagnosis', severity: 'critical', actor: 'monitoring_agent' }, diag, ROOT_TO_FAULT[confident] ?? null, {
        customer: describe(confident, 'critical').popup,
        service: `${m.id}: ${ROOT_TO_FAULT[confident] ?? confident} persisting for ${(m.streak.n * TICK_MS) / 1000} s, likely within hours or days.`,
      });
    }
  }
  if (confident) m.lastDiagBeforeTrip = diag;
  m.lastWin = w;
}

function restart(m: Motor, actor: string) {
  if (m.phase !== 'tripped') return false;
  L.audit(actor, 'motor.manual_restart', `device:${m.id}`, { after_trip: m.trip?.rule });
  m.trip = null;
  m.fault = null;
  m.raised.clear();
  m.counters = { temp: 0, stall: 0, vib: 0, overload: 0, sensor: 0 };
  m.lastDiagBeforeTrip = null;
  m.badStreak = 0;
  m.temp = Math.min(m.temp, 60);
  setPhase(m, 'off', 2);
  return true;
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

export function startLiveFleet() {
  if (timer || process.env.LIVE_FLEET === 'off') return;
  L.liveDb();
  for (const id of MOTORS)
    L.addDevice(id, { model: 'Simulated BLDC mixer-grinder (live)', serial: id, notes: 'Live fleet generator in website/server/liveFleet.ts; values are synthetic.' });
  motors = MOTORS.map(newMotor);
  timer = setInterval(() => {
    for (const m of motors) {
      try {
        tick(m);
      } catch (e) {
        console.error(`live fleet ${m.id}:`, e);
      }
    }
    const snap = snapshot();
    for (const l of listeners) l(snap);
  }, TICK_MS);
}

export function subscribe(fn: (snap: unknown) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setAuto(on: boolean) {
  autoFaults = on;
  L.audit('operator', on ? 'live.auto_faults_on' : 'live.auto_faults_off');
}

export function inject(id: string, code: FaultCode, sev: Sev) {
  const m = motors.find(x => x.id === id);
  if (!m) return 'Unknown motor';
  if (m.phase === 'tripped') return 'Motor is tripped. Restart it first.';
  scheduleFault(m, code, sev, 0);
  m.fault!.scenario = `INJECTED_${code.toUpperCase()}_${sev.toUpperCase()}`;
  if (m.phase === 'off' || m.phase === 'shutdown') {
    m.jar = pick(JARS);
    m.speed = pick(SPEEDS);
    setPhase(m, 'startup', 1);
    m.fault!.t = -1.5; // start once the motor is up to speed
  } else if (m.phase === 'steady') m.phaseLen = Math.max(m.phaseLen, m.phaseT + 30);
  L.audit('operator', 'live.inject_fault', `device:${id}`, { fault: code, severity: sev });
  return null;
}

export function manualRestart(id: string) {
  const m = motors.find(x => x.id === id);
  if (!m) return 'Unknown motor';
  return restart(m, 'customer') ? null : 'Motor is not tripped';
}

const r2 = (x: number | undefined, d = 2) => (x === undefined ? null : Number(x.toFixed(d)));

export function snapshot() {
  return {
    ts: Date.now() / 1000,
    autoFaults,
    motors: motors.map(m => {
      const w = m.lastWin;
      return {
        id: m.id,
        jar: m.jar.jar,
        speed: m.speed,
        phase: m.phase,
        runtime: r2(m.runtime, 1),
        truth: m.fault && m.fault.t >= 0 && m.phase !== 'off' ? { code: m.fault.code, severity: m.fault.sev } : null,
        trip: m.trip,
        quality: w?.quality ?? 'valid',
        f: w
          ? {
              rpm: r2(w.f.rpm_mean, 0),
              target: r2(w.f.target_rpm_mean, 0),
              irms: r2(w.f.i_rms_mean_a),
              ipeak: r2(w.f.i_rms_max_a),
              temp: r2(w.f.winding_temp_c, 1),
              vib: r2(w.f.vib_overall_rms_g, 3),
              v1x: r2(w.f.vib_1x_g, 3),
              hf: r2(w.f.vib_hf_residual_g, 3),
            }
          : null,
        symptoms: m.lastEdge?.symptoms ?? {},
        diagnosis: m.lastDiag?.top ? { root: m.lastDiag.top.root, confidence: r2(m.lastDiag.top.confidence), uncertain: m.lastDiag.uncertain } : null,
        capturing: m.capture ? { eventId: m.capture.eventId, stored: m.capture.stored } : null,
        buffered: m.buffer.length,
        lastEvent: m.lastEvent,
        stats: m.stats,
      };
    }),
  };
}
