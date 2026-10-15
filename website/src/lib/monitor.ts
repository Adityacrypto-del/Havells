/**
 * Live monitoring feed: polls GET /api/v1/monitor/{motor} (Python monitoring backend, proxied at /api/v1)
 * with cursors, so each reply only carries what is new. Keeps bounded rolling buffers, reconnects with
 * backoff, and resets when the simulator session changes. Everything shown comes from the backend:
 * simulated sensor readings, data-quality results and model outputs. Nothing is generated here.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const HISTORY_S = 120; // rolling window kept for charts (seconds of simulated time)
const POLL_MS = 1000;
const MAX_BACKOFF_MS = 10000;

export interface Reading {
  timestamp: string;
  rpm: number | null;
  target_rpm: number | null;
  dc_bus_voltage_v: number | null;
  dc_bus_current_a: number | null;
  phase_current_rms_a: number | null;
  mains_voltage_v: number | null;
  mains_current_a: number | null;
  winding_temp_c: number | null;
  controller_temp_c: number | null;
  operating_phase: string;
  operating_mode: string;
  run_time_s: number;
}

export interface EdgeWindow {
  t: string;
  quality: string;
  vib_overall_rms_g: number | null;
  vib_x_rms: number | null;
  vib_y_rms: number | null;
  vib_z_rms: number | null;
  vib_1x_g: number | null;
  vib_x_kurtosis: number | null;
  [k: string]: number | string | null;
}

export interface Prediction {
  motor_id: string;
  run_id: string;
  window_id: string;
  timestamp: string | null;
  data_quality: 'valid' | 'degraded' | 'invalid' | null;
  data_quality_label: string | null;
  data_quality_flags: { code: string; channel: string | null; explanation: string }[];
  operating_phase: string | null;
  operating_mode: string | null;
  anomaly: { status: string | null; is_anomaly: boolean | null; score: number | null; threshold: number | null; reason?: string | null };
  classification: {
    status: string | null;
    predicted_class: string | null;
    top_class: string | null;
    confidence: number | null;
    uncertain: boolean | null;
    reason?: string | null;
    uncertainty_reasons?: string[] | null;
    top_features?: string[];
  };
  tsfm: { status: string | null; predicted_class: string | null; confidence: number | null } | null;
  model_versions: Record<string, string> | null;
}

export interface MonitorEvent {
  id: number;
  ts: string;
  type: string;
  severity: 'info' | 'warning' | 'critical' | 'emergency';
  message: string;
  run_id: string | null;
}

export interface Alert {
  timestamp: string;
  type: string;
  severity: string;
  message: string;
  kind: string;
}

export interface SimStatus {
  state: string;
  paused?: boolean | null;
  session_id?: string | null;
  run_id?: string | null;
  sim_time_s?: number | null;
  phase?: string | null;
  tripped?: boolean | null;
  trip_rule?: string | null;
  scenario?: string | null;
  scenario_id?: string | null;
  time_scale?: number | null;
  pending_reset_s?: number | null;
}

interface MonitorReply {
  motor_id: string;
  server_time: string;
  configured_motors: string[];
  simulator: SimStatus;
  readings: Reading[];
  windows: EdgeWindow[];
  predictions: Prediction[];
  events: MonitorEvent[];
  alerts: Alert[];
  latest_reading: Reading | null;
  edge_quality: string | null;
  waveform: { rate_hz: number; t_s?: number[]; vibration_x_g?: (number | null)[]; vibration_y_g?: (number | null)[]; vibration_z_g?: (number | null)[]; phase_current_a?: (number | null)[] };
  models: Record<string, { loaded: boolean | null; version: string | null; error: string | null }>;
  units: Record<string, string>;
  cursors: { since_reading: string | null; since_window: string | null; since_prediction: string | null; since_event: number };
}

export type Connection = 'connecting' | 'live' | 'reconnecting';

export interface MonitorState {
  connection: Connection;
  error: string | null;
  lastUpdate: number | null; // wall-clock ms of the last successful poll
  motors: string[];
  simulator: SimStatus | null;
  readings: Reading[];
  windows: EdgeWindow[];
  predictions: Prediction[];
  events: MonitorEvent[];
  alerts: Alert[];
  latest: Reading | null;
  edgeQuality: string | null;
  waveform: MonitorReply['waveform'] | null;
  models: MonitorReply['models'];
  units: Record<string, string>;
  version: number; // bumps on every applied update (memo key for charts)
}

const EMPTY: MonitorState = {
  connection: 'connecting', error: null, lastUpdate: null, motors: [], simulator: null, readings: [], windows: [],
  predictions: [], events: [], alerts: [], latest: null, edgeQuality: null, waveform: null, models: {}, units: {}, version: 0,
};

export const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

/** Keep only the last HISTORY_S seconds (by data timestamp) and never more than `cap` items; drop duplicates. */
export function merge<T>(old: T[], add: T[], ts: (x: T) => string | null, cap: number): T[] {
  if (!add.length) return old;
  const last = old.length ? ts(old[old.length - 1]) ?? '' : '';
  const fresh = add.filter(x => (ts(x) ?? '') > last); // cursor overlap / duplicate replies are ignored
  if (!fresh.length) return old;
  const all = old.concat(fresh);
  const end = ms(ts(all[all.length - 1]));
  let i = 0;
  while (i < all.length && ms(ts(all[i])) < end - HISTORY_S * 1000) i++;
  return all.slice(Math.max(i, all.length - cap));
}

async function call<T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: init?.method ?? (init?.body !== undefined ? 'POST' : 'GET'),
    headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: init?.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = (data as { detail?: unknown; error?: string }).detail ?? (data as { error?: string }).error;
    throw new Error(typeof d === 'string' ? d : `Request failed (${res.status})`);
  }
  return data as T;
}

export function useMonitorFeed() {
  const [motorId, setMotorId] = useState('MOTOR_001');
  const [st, setSt] = useState<MonitorState>(EMPTY);
  const cursors = useRef<MonitorReply['cursors'] | null>(null);
  const session = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let backoff = POLL_MS;
    const ctl = new AbortController();
    cursors.current = null;
    session.current = null;
    setSt({ ...EMPTY });

    const tick = async () => {
      const c = cursors.current;
      const q = new URLSearchParams();
      if (c?.since_reading) q.set('since_reading', c.since_reading);
      if (c?.since_window) q.set('since_window', c.since_window);
      if (c?.since_prediction) q.set('since_prediction', c.since_prediction);
      if (c?.since_event) q.set('since_event', String(c.since_event));
      try {
        const r = await call<MonitorReply>(`/monitor/${encodeURIComponent(motorId)}?${q}`, { signal: ctl.signal });
        if (!alive) return;
        const newSession = r.simulator.session_id ?? null;
        const reset = session.current !== null && newSession !== null && newSession !== session.current;
        session.current = newSession ?? session.current;
        cursors.current = r.cursors;
        setSt(prev => {
          const base = reset ? { ...EMPTY } : prev;
          return {
            connection: 'live',
            error: null,
            lastUpdate: Date.now(),
            motors: r.configured_motors,
            simulator: r.simulator,
            readings: merge(base.readings, r.readings, x => x.timestamp, 2400),
            windows: merge(base.windows, r.windows, x => x.t, 480),
            predictions: merge(base.predictions, r.predictions, x => x.timestamp, 480),
            events: [...base.events, ...r.events.filter(e => !base.events.some(o => o.id === e.id))].slice(-150),
            alerts: r.alerts,
            latest: r.latest_reading ?? base.latest,
            edgeQuality: r.edge_quality,
            waveform: r.waveform,
            models: r.models,
            units: r.units,
            version: base.version + 1,
          };
        });
        backoff = POLL_MS;
      } catch (e) {
        if (!alive || (e instanceof DOMException && e.name === 'AbortError')) return;
        setSt(prev => ({ ...prev, connection: 'reconnecting', error: e instanceof Error ? e.message : 'Monitoring backend not reachable' }));
        backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
      }
      if (alive) timer = setTimeout(tick, backoff);
    };
    void tick();
    return () => {
      alive = false;
      ctl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [motorId]);

  const q = `?motor_id=${encodeURIComponent(motorId)}`;
  const actions = {
    setMotor: setMotorId,
    start: () => call('/simulator/start', { body: { motor_id: motorId } }),
    stop: () => call(`/simulator/stop${q}`, { body: {} }),
    pause: () => call(`/simulator/pause${q}`, { body: {} }),
    resume: () => call(`/simulator/resume${q}`, { body: {} }),
    reset: () => call(`/simulator/reset${q}`, { body: {} }),
    scenario: (scenario: string) => call(`/simulator/scenario${q}`, { body: { scenario, immediate: true } }),
  };
  const scenarios = useScenarios();
  return { motorId, state: st, actions, scenarios };
}

export interface ScenarioInfo {
  category: string;
  primary_condition: string;
  description: string;
  combined: boolean;
}

function useScenarios() {
  const [list, setList] = useState<Record<string, ScenarioInfo>>({});
  const load = useCallback((): (() => void) => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () =>
      call<Record<string, ScenarioInfo>>('/simulator/scenarios')
        .then(r => alive && setList(r))
        .catch(() => {
          if (alive) timer = setTimeout(attempt, 5000); // backend not up yet: retry
        });
    void attempt();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, []);
  useEffect(load, [load]);
  return list;
}
