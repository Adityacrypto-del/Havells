/**
 * Illustrative fault simulator. NOT real device data.
 *
 * Every constant marked 🔧 is a starting value from the README and must be replaced
 * with values calibrated on a healthy motor (see website/README.md). Time is compressed
 * for the slow scenarios so they play out in seconds instead of minutes/weeks.
 */
import { GRAPH_EDGES, GRAPH_LABELS, type GraphNode } from '../data/project.ts';

export type Scenario = 'normal' | 'jam' | 'vent' | 'bearing';

// 🔧 illustrative operating point and limits
export const RATED_A = 4; // A RMS, inside the assumed 3.5–4.5 A band
export const CMD_RPM = 20000; // inside the assumed 15,000–22,000 RPM band
export const TEMP_INFO = 75; // °C, "temp rising" symptom for the graph
export const TEMP_WARN = 90; // °C
export const TEMP_WARN_CLEAR = 85; // hysteresis
export const TEMP_STOP = 110; // °C
export const JAM_RPM_FRAC = 0.3; // RPM < 30% of commanded…
export const JAM_CURRENT = 1.5 * RATED_A; // …AND current high
export const JAM_DEBOUNCE_S = 0.15; // held for > 100–200 ms
export const TEMP_DEBOUNCE_S = 0.5;
export const VIB_SEVERE = 3; // × baseline
export const SIM_CUT_MS = 38; // simulated detection → motor-cut time, < 50 ms budget
export const CONFIDENCE_FLOOR = 0.6;

export type Severity = -1 | 0 | 1 | 2 | 3; // none | Info | Warning | Critical | Emergency

export interface Trip {
  rule: string;
  heldMs: number;
  cutMs: number;
}

export interface SimState {
  scenario: Scenario;
  t: number;
  current: number;
  rpm: number;
  temp: number;
  tempSlope: number; // °C per sim-second, smoothed
  vib: number; // × baseline
  vibTrend: number; // smoothed vibration, used for routing so noise cannot flip severity
  iAvg: number; // windowed (smoothed) features used for symptom detection
  kurtAvg: number;
  kurt: number;
  hf: number; // 0..1 high-frequency band energy (normalised)
  running: boolean;
  trip: Trip | null;
  jamHeld: number;
  hotHeld: number;
  warnLatched: boolean;
  severity: Severity;
  /** evidence frozen at the moment of a trip, so diagnosis reflects pre-stop signals */
  frozen: Evidence | null;
  /** noise-free current / RPM for scenarios with dynamics; noise is added on top each step */
  iBase: number;
  rpmBase: number;
  // waveform state
  phaseC: number;
  phaseV: number;
  angle: number;
}

export function initState(scenario: Scenario): SimState {
  return {
    scenario,
    t: 0,
    current: RATED_A,
    rpm: CMD_RPM,
    temp: scenario === 'vent' ? 60 : 45,
    tempSlope: 0,
    vib: 1,
    vibTrend: 1,
    iAvg: RATED_A,
    kurtAvg: 3,
    kurt: 3,
    hf: 0.1,
    running: true,
    trip: null,
    jamHeld: 0,
    hotHeld: 0,
    warnLatched: false,
    severity: -1,
    frozen: null,
    iBase: RATED_A,
    rpmBase: CMD_RPM,
    phaseC: 0,
    phaseV: 0,
    angle: 0,
  };
}

const approach = (v: number, target: number, rate: number, dt: number) => v + (target - v) * Math.min(1, rate * dt);

/** Advance the simulation by dt seconds. Mutates `s`. */
export function step(s: SimState, dt: number, rnd: () => number = Math.random): void {
  s.t += dt;
  const n = (a: number) => (rnd() - 0.5) * 2 * a;
  const prevTemp = s.temp;

  if (!s.running) {
    // motor cut: everything decays, nothing restarts on its own
    s.current = approach(s.current, 0, 40, dt);
    s.rpm = approach(s.rpm, 0, 5, dt);
    s.vib = approach(s.vib, 0, 6, dt);
    s.temp = approach(s.temp, 40, 0.05, dt);
  } else {
    switch (s.scenario) {
      case 'normal': {
        s.current = RATED_A + n(0.08);
        s.rpm = CMD_RPM + n(120);
        s.temp = approach(s.temp, 55, 0.05, dt);
        s.vib = 1 + n(0.04);
        s.kurt = 3 + n(0.1);
        s.hf = 0.1 + n(0.02);
        break;
      }
      case 'jam': {
        const jammed = s.t >= 1.5;
        s.iBase = approach(s.iBase, jammed ? 14 : RATED_A, jammed ? 45 : 10, dt);
        s.rpmBase = approach(s.rpmBase, jammed ? 2500 : CMD_RPM, jammed ? 25 : 10, dt);
        s.current = s.iBase + n(0.08);
        s.rpm = s.rpmBase + n(80);
        // vibration burst: broadband, not the HF bearing signature
        s.vib = jammed ? 2.2 + n(0.4) : 1 + n(0.04);
        s.kurt = jammed ? 3.5 : 3 + n(0.1);
        s.hf = jammed ? 0.2 : 0.1;
        s.temp = approach(s.temp, 55, 0.05, dt);
        break;
      }
      case 'vent': {
        // time compressed: blocked airflow → steady winding-temperature climb
        s.current = RATED_A + 0.2 + n(0.08);
        s.rpm = CMD_RPM + n(120);
        s.temp += 4 * dt;
        s.vib = 1 + n(0.04);
        s.kurt = 3 + n(0.1);
        s.hf = 0.1 + n(0.02);
        break;
      }
      case 'bearing': {
        // time compressed: weeks of wear in ~25 s
        const p = 1 - Math.exp(-s.t / 14);
        s.vib = 1 + 1.6 * p + n(0.05);
        s.kurt = 3 + 4.5 * p + n(0.15);
        s.hf = 0.1 + 0.7 * p;
        s.current = RATED_A + 0.6 * p + n(0.06);
        s.temp = 50 + 32 * p;
        s.rpm = CMD_RPM - 300 * p + n(120);
        break;
      }
    }
  }

  s.vibTrend = approach(s.vibTrend, s.vib, 2, dt);
  s.iAvg = approach(s.iAvg, s.current, 4, dt);
  s.kurtAvg = approach(s.kurtAvg, s.kurt, 2, dt);
  s.tempSlope = approach(s.tempSlope, (s.temp - prevTemp) / Math.max(dt, 1e-3), 3, dt);
  s.angle = (s.angle + (s.rpm / 60) * 360 * dt * 0.02) % 360; // visual rotation, slowed 50x

  if (s.running) checkReflex(s, dt);
  s.severity = severityOf(s);
}

/** Loop 1: deterministic rules with debounce. Never ML. */
function checkReflex(s: SimState, dt: number) {
  const jamCond = s.rpm < JAM_RPM_FRAC * CMD_RPM && s.current > JAM_CURRENT;
  s.jamHeld = jamCond ? s.jamHeld + dt : 0;
  if (s.jamHeld >= JAM_DEBOUNCE_S) return tripMotor(s, 'Stall / jam', s.jamHeld);

  s.hotHeld = s.temp >= TEMP_STOP ? s.hotHeld + dt : 0;
  if (s.hotHeld >= TEMP_DEBOUNCE_S) return tripMotor(s, 'Winding over-temperature', s.hotHeld);

  if (s.temp >= TEMP_WARN) s.warnLatched = true;
  else if (s.temp < TEMP_WARN_CLEAR) s.warnLatched = false;
}

function tripMotor(s: SimState, rule: string, held: number) {
  s.frozen = evidenceOf(s);
  s.running = false;
  s.trip = { rule, heldMs: Math.round(held * 1000), cutMs: SIM_CUT_MS };
}

function severityOf(s: SimState): Severity {
  if (s.trip) return 3;
  if (s.scenario === 'vent') return s.warnLatched ? 1 : s.temp >= TEMP_INFO ? 0 : -1;
  if (s.scenario === 'bearing') {
    // wear does not heal: severity only escalates
    const v = s.vibTrend;
    const next: Severity = v > 2.2 ? 2 : v > 1.6 ? 1 : v > 1.25 ? 0 : -1;
    return Math.max(s.severity, next) as Severity;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Root-cause reasoning over the fault knowledge graph (Loop 3, deterministic)
// ---------------------------------------------------------------------------

export type Evidence = Partial<Record<GraphNode, number>>; // symptom → strength 0..1

const OBSERVABLE: GraphNode[] = ['TEMP', 'CUR', 'VIB', 'VIB1', 'RPMD'];
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export function evidenceOf(s: SimState): Evidence {
  if (s.frozen) return s.frozen;
  const e: Evidence = {};
  if (s.temp > TEMP_INFO || s.tempSlope > 1.5) e.TEMP = clamp01((s.temp - 60) / 30);
  if (s.iAvg > 1.1 * RATED_A) e.CUR = clamp01((s.iAvg / RATED_A - 1) / 0.5);
  if (s.kurtAvg > 4 || s.hf > 0.3) e.VIB = clamp01((s.kurtAvg - 3) / 3);
  if (s.running && s.rpm < 0.7 * CMD_RPM) e.RPMD = clamp01((0.7 * CMD_RPM - s.rpm) / (0.4 * CMD_RPM));
  return e;
}

const CHILDREN = GRAPH_EDGES.reduce<Record<string, GraphNode[]>>((m, [a, b]) => {
  (m[a] ??= []).push(b);
  return m;
}, {});
const HAS_PARENT = new Set(GRAPH_EDGES.map(([, b]) => b));
export const ROOTS = (Object.keys(GRAPH_LABELS) as GraphNode[]).filter(k => !HAS_PARENT.has(k));

export function descendants(node: GraphNode): Set<GraphNode> {
  const out = new Set<GraphNode>();
  const stack = [...(CHILDREN[node] ?? [])];
  while (stack.length) {
    const k = stack.pop()!;
    if (out.has(k)) continue;
    out.add(k);
    stack.push(...(CHILDREN[k] ?? []));
  }
  return out;
}

export interface RankedCause {
  root: GraphNode;
  confidence: number;
  explained: GraphNode[];
}

export interface Diagnosis {
  observed: GraphNode[];
  ranked: RankedCause[];
  top: RankedCause | null;
  uncertain: boolean;
  /** edges on the traced path from the top cause to the observed symptoms */
  path: Set<string>;
  pathNodes: Set<GraphNode>;
}

/**
 * Backward trace: which root cause explains the most observed symptoms while
 * predicting the fewest symptoms we do NOT see? Low-voltage supply is ruled out
 * because the DC-bus voltage is measured directly and reads normal in every scenario.
 */
export function diagnose(ev: Evidence, busVoltageNormal = true): Diagnosis {
  const observed = (Object.keys(ev) as GraphNode[]).filter(k => (ev[k] ?? 0) > 0);
  const empty: Diagnosis = { observed, ranked: [], top: null, uncertain: false, path: new Set(), pathNodes: new Set() };
  if (!observed.length) return empty;

  const strength = observed.reduce((a, k) => a + (ev[k] ?? 0), 0) / observed.length;
  const scored = ROOTS.map(root => {
    const d = descendants(root);
    const predicted = OBSERVABLE.filter(k => d.has(k));
    const explained = observed.filter(k => d.has(k));
    const missing = predicted.filter(k => !observed.includes(k));
    let fit = explained.length / observed.length - (0.5 * missing.length) / Math.max(1, predicted.length);
    if (root === 'SUPP' && busVoltageNormal) fit = 0;
    fit = clamp01(fit);
    return { root, fit, w: Math.pow(fit, 6), explained };
  });
  const total = scored.reduce((a, s) => a + s.w, 0) || 1;
  const ranked = scored
    .map(s => ({ root: s.root, explained: s.explained, confidence: (s.w / total) * s.fit * (0.5 + 0.5 * strength) }))
    .filter(r => r.confidence > 0.005)
    .sort((a, b) => b.confidence - a.confidence);

  const top = ranked[0] ?? null;
  const path = new Set<string>();
  const pathNodes = new Set<GraphNode>();
  if (top) {
    const obs = new Set(observed);
    const sub = new Set<GraphNode>([top.root, ...descendants(top.root)]);
    // keep nodes that are observed or lead to an observed node
    const relevant = new Set<GraphNode>([...sub].filter(k => obs.has(k) || [...descendants(k)].some(x => obs.has(x))));
    for (const [a, b] of GRAPH_EDGES) {
      if (relevant.has(a) && relevant.has(b)) {
        path.add(`${a}>${b}`);
        pathNodes.add(a);
        pathNodes.add(b);
      }
    }
    pathNodes.add(top.root);
  }
  return { observed, ranked: ranked.slice(0, 3), top, uncertain: !top || top.confidence < CONFIDENCE_FLOOR, path, pathNodes };
}

const SYMPTOM_TEXT: Partial<Record<GraphNode, string>> = {
  TEMP: 'temp ↑',
  CUR: 'current ↑',
  VIB: 'HF vibration ↑',
  VIB1: '1x vibration ↑',
  RPMD: 'RPM ↓',
};

export function evidenceSentence(d: Diagnosis): string {
  const parts = d.observed.map(k => SYMPTOM_TEXT[k] ?? GRAPH_LABELS[k]).join(', ');
  if (!d.top) return d.observed.length ? `${parts} → no known cause in the graph explains this` : 'No symptoms above baseline.';
  const n = d.observed.length;
  const k = d.top.explained.length;
  const label = GRAPH_LABELS[d.top.root];
  const words = ['', 'it', 'both', 'all three', 'all four', 'all five'];
  return k === n ? `${parts} → ${label} explains ${words[n] ?? `all ${n}`}` : `${parts} → ${label} explains ${k} of ${n}`;
}
