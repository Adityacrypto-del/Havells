/**
 * Live data for the Simulator page: polls the Python monitoring backend (continuous synthetic
 * simulator -> ingestion -> data quality -> windows -> features -> Isolation Forest + XGBoost)
 * through the same-origin proxy at /api/v1 (Vite dev proxy / API server proxy -> :8020).
 *
 * All values are SYNTHETIC (simulated motor with assumed parameters), not a real device.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { diagnose, type Diagnosis, type Severity, type Trip } from './engine';
import { edgeFor, THRESHOLDS } from './edge';

export const VIB_BASELINE_G = 0.3; // config/safety_rules.yaml vibration_severe.baseline_rms_g (🔧)

export type LiveScenario = 'normal' | 'jam' | 'vent' | 'bearing';

// UI scenario buttons -> backend scenario names (config/scenario_profiles.yaml)
export const SCENARIO_TO_BACKEND: Record<LiveScenario, string> = {
  normal: 'healthy',
  jam: 'jar_jam',
  vent: 'overheating',
  bearing: 'bearing_degradation',
};
const BACKEND_TO_SCENARIO: Record<string, LiveScenario> = {
  healthy: 'normal',
  variable_load: 'normal',
  idle: 'normal',
  jar_jam: 'jam',
  overheating: 'vent',
  heavy_load_restricted_cooling: 'vent',
  bearing_degradation: 'bearing',
  imbalance: 'bearing',
  imbalance_with_noise_burst: 'bearing',
};

// debounce each reflex rule must hold before the simulated cut (config/safety_rules.yaml, 🔧)
const TRIP_HOLD_MS: Record<string, number> = {
  stall_jam: 150, rpm_collapse: 100, winding_overtemp: 500, controller_overtemp: 500, sustained_overload: 8000,
  vibration_severe: 1000, dc_bus_voltage: 50, sensor_critical_failure: 300, duty_cycle: 0, manual_emergency: 0,
};
// the simulated controller acts on its next 10 ms (100 Hz) sample after a rule fires
const SIM_CUT_MS = 10;

const TRIP_RULE_LABEL: Record<string, string> = {
  stall_jam: 'Stall / jam',
  rpm_collapse: 'Sudden RPM collapse',
  winding_overtemp: 'Winding over-temperature',
  controller_overtemp: 'Controller over-temperature',
  sustained_overload: 'Sustained overload',
  vibration_severe: 'Severe vibration',
  dc_bus_voltage: 'DC-bus voltage',
  duty_cycle: 'Duty cycle exceeded',
  sensor_critical_failure: 'Sensor critical failure',
  manual_emergency: 'Manual emergency trip',
};

export interface MlAnomaly {
  model: string;
  status: string;
  reason?: string | null;
  version?: string;
  anomaly_score?: number;
  threshold?: number;
  is_anomaly?: boolean;
  degraded_input?: boolean;
}

export interface MlClassification {
  model: string;
  status: string;
  reason?: string | null;
  version?: string;
  predicted_class?: string;
  top_class?: string;
  confidence?: number;
  margin?: number;
  probabilities?: Record<string, number>;
  uncertain?: boolean;
  uncertainty_reasons?: string[];
  out_of_distribution?: boolean;
  top_features?: { feature: string; value: number | null; contribution: number }[];
}

export interface Prediction {
  window_id: string;
  timestamp: string | null;
  data_quality: 'valid' | 'degraded' | 'invalid';
  data_quality_label: string;
  data_quality_flags: { code: string; channel: string | null; explanation: string }[];
  anomaly_detection: MlAnomaly;
  fault_classification: MlClassification;
  tsfm_challenger?: MlClassification;
  model_versions: Record<string, string>;
  status: string;
}

export interface LatestResponse {
  motor_id: string;
  simulator: {
    state: string;
    paused?: boolean;
    sim_time_s?: number;
    phase?: string;
    tripped?: boolean;
    trip_rule?: string | null;
    scenario?: string;
    scenario_id?: string;
    pending_reset_s?: number | null;
    configured_motors?: string[];
  };
  reading: Record<string, number | string | null> | null;
  edge_features: Record<string, number | null> | null;
  edge_quality: string | null;
  waveform: { rate_hz: number; t_s?: number[]; phase_current_a?: (number | null)[]; vibration_x_g?: (number | null)[] };
  prediction: Prediction | null;
  data_quality: { state: string; label: string } | null;
  ground_truth: { motor_condition: string; sensor_condition: string; scenario_name?: string } | null;
  models: Record<string, { loaded: boolean; version?: string }>;
}

/** The fields the Simulator view reads, filled from live data instead of the local illustrative engine. */
export interface LiveView {
  connected: boolean;
  error: string | null;
  motorId: string;
  motors: string[];
  t: number;
  scenario: LiveScenario;
  backendScenario: string;
  running: boolean;
  trip: Trip | null;
  current: number;
  rpm: number;
  target: number;
  temp: number;
  vib: number; // x baseline
  kurt: number;
  severity: Severity;
  diag: Diagnosis;
  waveCurrent: number[];
  waveVib: number[];
  prediction: Prediction | null;
  quality: string;
  models: LatestResponse['models'];
  pendingResetS: number | null;
}

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function severityOf(trip: Trip | null, tempWarn: boolean, p: Prediction | null, streak: number): Severity {
  if (trip) return 3;
  const cls = p?.fault_classification;
  const faulty = cls?.status === 'ok' && !cls.uncertain && cls.predicted_class && cls.predicted_class !== 'normal';
  const anomalous = p?.anomaly_detection?.status === 'ok' && p.anomaly_detection.is_anomaly;
  if (faulty && anomalous && streak >= 8) return 2;
  if (tempWarn || (faulty && anomalous)) return 1;
  if (faulty || anomalous) return 0;
  return -1;
}

export function toView(d: LatestResponse, streak: number, motors: string[]): LiveView {
  const sim = d.simulator ?? { state: 'not_started' };
  const r = d.reading ?? {};
  const f = (d.edge_features ?? {}) as Record<string, number>;
  const phase = String(r.operating_phase ?? sim.phase ?? 'off');
  const tripped = !!sim.tripped || phase === 'tripped';
  const trip: Trip | null = tripped
    ? { rule: TRIP_RULE_LABEL[sim.trip_rule ?? ''] ?? (sim.trip_rule ?? 'Protective trip'), heldMs: TRIP_HOLD_MS[sim.trip_rule ?? ''] ?? 0, cutMs: SIM_CUT_MS }
    : null;
  const quality = d.edge_quality ?? 'valid';
  const edge = edgeFor(
    Object.fromEntries(Object.entries(f).map(([k, v]) => [k, num(v, NaN)])),
    phase,
    quality,
    trip?.rule ?? null,
  );
  const diag = diagnose(edge.sensorOk && !edge.tripped ? edge.symptoms : {});
  const cur = (d.waveform.phase_current_a ?? []).map(v => num(v) / 8);
  const vx = (d.waveform.vibration_x_g ?? []).map(v => num(v));
  const mean = vx.length ? vx.reduce((a, b) => a + b, 0) / vx.length : 0;
  return {
    connected: true,
    error: null,
    motorId: d.motor_id,
    motors,
    t: num(sim.sim_time_s),
    scenario: BACKEND_TO_SCENARIO[sim.scenario ?? 'idle'] ?? 'normal',
    backendScenario: sim.scenario ?? 'idle',
    running: ['startup', 'steady', 'speed_change'].includes(phase),
    trip,
    current: num(r.phase_current_rms_a),
    rpm: num(r.rpm),
    target: num(r.target_rpm),
    temp: num(r.winding_temp_c, 25),
    vib: num(f.vib_overall_rms_g) / VIB_BASELINE_G,
    kurt: num(f.vib_x_kurtosis, 3),
    severity: severityOf(trip, edge.tempWarn, d.prediction, streak),
    diag,
    waveCurrent: cur,
    waveVib: vx.map(v => (v - mean) / 2),
    prediction: d.prediction,
    quality: d.data_quality?.state ?? quality,
    models: d.models ?? {},
    pendingResetS: sim.pending_reset_s ?? null,
  };
}

export function emptyView(motorId: string, error: string | null): LiveView {
  return {
    connected: false, error, motorId, motors: [motorId], t: 0, scenario: 'normal', backendScenario: 'idle', running: false,
    trip: null, current: 0, rpm: 0, target: 0, temp: 25, vib: 0, kurt: 3, severity: -1, diag: diagnose({}),
    waveCurrent: [], waveVib: [], prediction: null, quality: 'valid', models: {}, pendingResetS: null,
  };
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { detail?: string }).detail ?? `Request failed (${res.status})`);
  return data as T;
}

/** Poll the live motor every `periodMs`; returns the view plus control actions. */
export function useLiveMotor(periodMs = 250) {
  const [motorId, setMotorId] = useState('MOTOR_001');
  const [view, setView] = useState<LiveView>(() => emptyView('MOTOR_001', null));
  const streak = useRef<{ cls: string | null; n: number }>({ cls: null, n: 0 });
  const motors = useRef<string[]>(['MOTOR_001']);
  const lastWindow = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const d = await call<LatestResponse>(`/motors/${motorId}/latest`);
      if (d.simulator?.configured_motors?.length) motors.current = d.simulator.configured_motors;
      const w = d.prediction?.window_id ?? null;
      if (w && w !== lastWindow.current) {
        lastWindow.current = w;
        const c = d.prediction?.fault_classification;
        const cls = c?.status === 'ok' && !c.uncertain ? c.predicted_class ?? null : null;
        streak.current = cls && cls !== 'normal' && cls === streak.current.cls ? { cls, n: streak.current.n + 1 } : { cls, n: cls && cls !== 'normal' ? 1 : 0 };
      }
      setView(toView(d, streak.current.n, motors.current));
    } catch (e) {
      setView(v => ({ ...v, connected: false, error: e instanceof Error ? e.message : 'Cannot reach the monitoring backend' }));
    }
  }, [motorId]);

  useEffect(() => {
    streak.current = { cls: null, n: 0 };
    lastWindow.current = null;
    refresh();
    const h = setInterval(refresh, periodMs);
    return () => clearInterval(h);
  }, [refresh, periodMs]);

  const q = `?motor_id=${encodeURIComponent(motorId)}`;
  const actions = {
    selectScenario: (s: LiveScenario) => call(`/simulator/scenario${q}`, { scenario: SCENARIO_TO_BACKEND[s], immediate: true }).then(refresh),
    reset: () => call(`/simulator/reset${q}`, {}).then(refresh),
    refresh,
    setMotor: (m: string) => setMotorId(m),
  };
  return { view, actions };
}

export { THRESHOLDS };
