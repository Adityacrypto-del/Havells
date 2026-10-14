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
  source: 'device' | 'simulator';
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
