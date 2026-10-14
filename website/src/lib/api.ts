export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Is `npm run server` running?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}

export type Role = 'customer' | 'service';
export type Severity = 'info' | 'warning' | 'critical' | 'emergency';

export interface CustomerProfile {
  address: string;
  city: string;
  state: string;
  pincode: string;
  lat: number | null;
  lng: number | null;
  device_serial: string | null;
  consent_calls: number;
  assignment_match: 'pincode' | 'area' | 'city' | null;
  has_device_key: number;
  center_id: number | null;
  center_name: string | null;
  center_city: string | null;
  center_phone: string | null;
}

export interface ServiceCenter {
  id: number;
  name: string;
  city: string;
  state: string;
  phone: string;
  pincodes: string;
}

export interface User {
  id: number;
  role: Role;
  name: string;
  email: string;
  phone: string;
  profile?: CustomerProfile;
  center?: ServiceCenter;
}

export interface LogEntry {
  actor: string;
  action: string;
  detail: string | null;
  created_at: string;
}

export interface Incident {
  id: number;
  ticket: string;
  cause: string;
  severity: Severity;
  motor_stopped: number;
  warn_count: number;
  event_count: number;
  confidence: number | null;
  evidence: string | null;
  source: 'device' | 'simulator' | 'replay';
  status: 'open' | 'acknowledged' | 'scheduled' | 'resolved';
  havells_notified: number;
  popup_shown_at: string | null;
  popup_acked_at: string | null;
  last_call_at: string | null;
  visit_at: string | null;
  resolution: string | null;
  created_at: string;
  updated_at: string;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  address: string;
  city: string;
  pincode: string;
  lat: number | null;
  lng: number | null;
  device_serial: string | null;
  center_name: string | null;
  message: { title: string; whatToDo: string; popup: string };
  log: LogEntry[];
}

export interface PolicyDecision {
  severity: Severity;
  showPopup: boolean;
  notifyHavells: boolean;
  call: { reason: string } | null;
  callSkipped: string | null;
  logOnly: boolean;
  reasons: string[];
}

export interface EventResult {
  incidentId: number | null;
  decision: PolicyDecision;
  call: { mode: 'live' | 'dry-run'; ok: boolean; message: string } | null;
}

/** SQLite `datetime('now')` strings are UTC without a zone marker. */
export const parseUtc = (s: string) => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
export const fmtTime = (s: string) => parseUtc(s).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

export const SEVERITY_STYLE: Record<Severity, { color: string; bg: string; label: string }> = {
  info: { color: '#15803D', bg: '#22C55E', label: 'Info' },
  warning: { color: '#7A5500', bg: '#F2A900', label: 'Warning' },
  critical: { color: '#9A3412', bg: '#F97316', label: 'Critical' },
  emergency: { color: '#B3171C', bg: '#E31E24', label: 'Emergency' },
};

export const CAUSE_LABEL: Record<string, string> = {
  VENT: 'Blocked ventilation / dust',
  OVL: 'Heavy / overfilled load',
  BRG: 'Bearing wear',
  IMB: 'Blade / jar imbalance',
  SUPP: 'Low bus voltage',
};
export const causeLabel = (c: string) => CAUSE_LABEL[c] ?? c;

// ---- recorded fleet (data/mixer/mixer.db) ----
export type Symptom = 'TEMP' | 'CUR' | 'VIB' | 'VIB1' | 'RPMD';

export interface FleetSummary {
  dataset: string;
  synthetic: boolean;
  devices: number;
  runs: number;
  windows: number;
  features: number;
  waveforms: number;
  splits: { split: string; runs: number }[];
  faults: { code: string; name: string; category: string; runs: number; windows: number }[];
  thresholds: Record<string, number>;
}

export interface FleetRun {
  run_id: number;
  device_id: string;
  jar_type: string | null;
  speed_setting: string | null;
  split: string | null;
  source_ref: string | null;
  faults: string;
  severity: string | null;
  windows: number;
  duration_s: number;
  waveforms: number;
}

export interface Edge {
  symptoms: Partial<Record<Symptom, number>>;
  sensorOk: boolean;
  quality: string;
  tripped: boolean;
  tripRule: string | null;
  tempWarn: boolean;
}

export interface Packet {
  i: number;
  n: number;
  ts: number;
  windowMs: number;
  phase: string;
  truth: string | null;
  truthSeverity: string | null;
  f: Record<string, number>;
  edge: Edge;
}

export interface Waveform {
  startTs: number;
  sampleRateHz: number;
  nSamples: number;
  durationS: number;
  /** min/max envelope pairs: [lo0, hi0, lo1, hi1, …] */
  channels: Record<string, number[]>;
}

export interface FaultScore {
  fault: string;
  windows: number;
  correct: number;
  uncertain: number;
  missed: number;
  wrong: number;
  runs: number;
  runsCaught: number;
}

export const FAULT_NAME: Record<string, string> = {
  bearing_wear: 'Bearing wear',
  blocked_ventilation: 'Blocked ventilation',
  imbalance: 'Imbalance / blade damage',
  jar_jam: 'Jar jam',
  overload: 'Overload',
  sensor_fault: 'Monitoring sensor fault',
};
/** dataset fault code → knowledge-graph root */
export const FAULT_ROOT: Record<string, string> = { bearing_wear: 'BRG', blocked_ventilation: 'VENT', imbalance: 'IMB', overload: 'OVL' };
export const faultName = (c: string) => FAULT_NAME[c] ?? c.replace(/_/g, ' ');
