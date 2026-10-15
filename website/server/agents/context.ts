/**
 * Read-side tools the agents use: one fault event with the windows recorded around it,
 * the fault knowledge graph, a motor's recent history, and the same fault elsewhere in the fleet.
 * Everything comes from the live fault database (data/mixer/live.db).
 */
import { liveDb } from '../liveDb.ts';

const KEY_FEATURES = [
  'rpm_mean',
  'target_rpm_mean',
  'rpm_deviation_frac',
  'i_rms_mean_a',
  'i_rms_max_a',
  'iph_crest',
  'winding_temp_c',
  'winding_temp_slope_c_min',
  'controller_temp_c',
  'vdc_mean_v',
  'vib_overall_rms_g',
  'vib_1x_g',
  'vib_2x_g',
  'vib_hf_residual_g',
  'vib_x_kurtosis',
  'run_time_s',
] as const;

type Row = Record<string, unknown>;

export interface EventContext {
  event: { id: number; device: string; ts: number; loop: number; kind: string; severity: string; rule: string | null; motorStopped: boolean; details: Row };
  device: { id: string; model: string; synthetic: boolean } | null;
  recording: number; // event whose windows hold the recording (a fault during a recording extends it)
  windows: { ts: number; phase: string; quality: string; mode: string | null; speed: string | null; features: Record<string, number> }[];
  featureSummary: Record<string, { first: number; last: number; min: number; max: number; mean: number }>;
  ruleDiagnosis: { faultCode: string; confidence: number; evidence: unknown } | null;
  ruleRootCauses: { node: string; label: string; p: number; explained: string[] }[];
  kg: { nodes: { id: string; label: string; kind: string; faultCode: string | null }[]; edges: { src: string; dst: string; relation: string }[] };
  faultTypes: { code: string; name: string; category: string; signature: string | null }[];
}

const parse = (s: unknown) => {
  try {
    return typeof s === 'string' ? JSON.parse(s) : s;
  } catch {
    return s;
  }
};

export function eventExists(id: number) {
  return !!liveDb().prepare('SELECT 1 FROM events WHERE event_id = ?').get(id);
}

export function loadEvent(id: number): EventContext {
  const d = liveDb();
  const e = d.prepare('SELECT * FROM events WHERE event_id = ?').get(id) as Row | undefined;
  if (!e) throw new Error(`event ${id} not found`);
  const device = d.prepare('SELECT device_id, model, synthetic FROM devices WHERE device_id = ?').get(e.device_id as string) as Row | undefined;

  const own = (d.prepare('SELECT COUNT(*) AS n FROM feature_windows WHERE event_id = ?').get(id) as { n: number }).n;
  const recording = own
    ? id
    : ((d
        .prepare('SELECT event_id FROM feature_windows WHERE device_id = ? AND ts <= ? AND event_id IS NOT NULL ORDER BY ts DESC LIMIT 1')
        .get(e.device_id as string, (e.ts as number) + 0.001) as { event_id: number } | undefined)?.event_id ?? id);

  const wins = d
    .prepare('SELECT window_id, ts, operating_phase, quality_label, operating_mode, speed_setting FROM feature_windows WHERE event_id = ? ORDER BY ts')
    .all(recording) as Row[];
  const vals = d
    .prepare(
      `SELECT window_id, name, value FROM feature_values
       WHERE window_id IN (SELECT window_id FROM feature_windows WHERE event_id = ?) AND name IN (${KEY_FEATURES.map(() => '?').join(',')})`,
    )
    .all(recording, ...KEY_FEATURES) as { window_id: number; name: string; value: number }[];
  const byW = new Map<number, Record<string, number>>();
  for (const v of vals) (byW.get(v.window_id) ?? byW.set(v.window_id, {}).get(v.window_id)!)[v.name] = v.value;
  const windows = wins.map(w => ({
    ts: w.ts as number,
    phase: String(w.operating_phase ?? ''),
    quality: String(w.quality_label ?? 'valid'),
    mode: (w.operating_mode as string) ?? null,
    speed: (w.speed_setting as string) ?? null,
    features: byW.get(w.window_id as number) ?? {},
  }));

  const featureSummary: EventContext['featureSummary'] = {};
  for (const k of KEY_FEATURES) {
    const xs = windows.map(w => w.features[k]).filter((x): x is number => Number.isFinite(x));
    if (!xs.length) continue;
    const r = (x: number) => Number(x.toPrecision(4));
    featureSummary[k] = { first: r(xs[0]), last: r(xs.at(-1)!), min: r(Math.min(...xs)), max: r(Math.max(...xs)), mean: r(xs.reduce((a, b) => a + b, 0) / xs.length) };
  }

  const diag = d
    .prepare("SELECT fault_code, confidence, evidence FROM diagnoses WHERE event_id = ? AND model_name = 'kg-root-cause-agent' ORDER BY confidence DESC LIMIT 1")
    .get(id) as Row | undefined;
  const roots = d.prepare('SELECT r.node_id, n.label, r.probability, r.explained FROM root_causes r JOIN kg_nodes n USING (node_id) WHERE event_id = ? ORDER BY rank').all(id) as Row[];

  return {
    event: {
      id,
      device: e.device_id as string,
      ts: e.ts as number,
      loop: e.loop as number,
      kind: e.kind as string,
      severity: e.severity as string,
      rule: (e.rule as string) ?? null,
      motorStopped: !!e.motor_stopped,
      details: (parse(e.details) as Row) ?? {},
    },
    device: device ? { id: device.device_id as string, model: device.model as string, synthetic: !!device.synthetic } : null,
    recording,
    windows,
    featureSummary,
    ruleDiagnosis: diag ? { faultCode: diag.fault_code as string, confidence: diag.confidence as number, evidence: parse(diag.evidence) } : null,
    ruleRootCauses: roots.map(r => ({ node: r.node_id as string, label: r.label as string, p: r.probability as number, explained: (parse(r.explained) as string[]) ?? [] })),
    ...knowledge(),
  };
}

export function knowledge(): Pick<EventContext, 'kg' | 'faultTypes'> {
  const d = liveDb();
  return {
    kg: {
      nodes: (d.prepare('SELECT node_id, label, kind, fault_code FROM kg_nodes').all() as Row[]).map(n => ({
        id: n.node_id as string,
        label: n.label as string,
        kind: n.kind as string,
        faultCode: (n.fault_code as string) ?? null,
      })),
      edges: d.prepare('SELECT src, dst, relation FROM kg_edges').all() as EventContext['kg']['edges'],
    },
    faultTypes: d.prepare('SELECT code, name, category, signature FROM fault_types').all() as EventContext['faultTypes'],
  };
}

/** This motor's events in the hours before the investigated one. */
export function deviceHistory(device: string, beforeTs: number, hours = 24) {
  const d = liveDb();
  const rows = d
    .prepare(
      `SELECT e.event_id, e.ts, e.kind, e.severity, e.rule, e.motor_stopped,
              (SELECT fault_code FROM diagnoses g WHERE g.event_id = e.event_id ORDER BY confidence DESC LIMIT 1) AS diagnosis
       FROM events e WHERE e.device_id = ? AND e.ts < ? AND e.ts >= ? ORDER BY e.ts DESC LIMIT 100`,
    )
    .all(device, beforeTs, beforeTs - hours * 3600) as Row[];
  return rows.map(r => ({
    id: r.event_id as number,
    agoMin: Math.round((beforeTs - (r.ts as number)) / 60),
    kind: r.kind as string,
    severity: r.severity as string,
    rule: (r.rule as string) ?? null,
    stopped: !!r.motor_stopped,
    diagnosis: (r.diagnosis as string) ?? null,
  }));
}

/** Same fault (by diagnosis or reflex rule) on other motors, with any human review outcome. */
export function similarEvents(eventId: number, device: string, faultCode: string | null, rule: string | null, days = 7) {
  const d = liveDb();
  const since = Date.now() / 1000 - days * 86400;
  const rows = d
    .prepare(
      `SELECT e.event_id, e.device_id, e.ts, e.kind, e.severity, e.rule,
              (SELECT fault_code FROM diagnoses g WHERE g.event_id = e.event_id ORDER BY confidence DESC LIMIT 1) AS diagnosis,
              (SELECT t.status FROM tickets t WHERE t.event_id = e.event_id ORDER BY t.ticket_id DESC LIMIT 1) AS ticket_status,
              (SELECT h.confirmed_fault FROM hitl_reviews h JOIN tickets t USING (ticket_id) WHERE t.event_id = e.event_id ORDER BY h.review_id DESC LIMIT 1) AS confirmed
       FROM events e
       WHERE e.event_id != ? AND e.ts >= ?
         AND ((? IS NOT NULL AND e.rule = ?) OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM diagnoses g WHERE g.event_id = e.event_id AND g.fault_code = ?)))
       ORDER BY e.ts DESC LIMIT 200`,
    )
    .all(eventId, since, rule, rule, faultCode, faultCode) as Row[];
  return {
    total: rows.length,
    sameDevice: rows.filter(r => r.device_id === device).length,
    devices: [...new Set(rows.map(r => r.device_id as string))],
    reviewed: rows.filter(r => r.confirmed).map(r => ({ event: r.event_id as number, device: r.device_id as string, confirmed: r.confirmed as string })),
    recent: rows.slice(0, 8).map(r => ({ event: r.event_id as number, device: r.device_id as string, kind: r.kind as string, rule: (r.rule as string) ?? null, diagnosis: (r.diagnosis as string) ?? null })),
  };
}

/** Recent events, newest first, for the dashboard's "start an investigation" list. */
export function recentEvents(limit = 40) {
  return liveDb()
    .prepare(
      `SELECT e.event_id, e.device_id, e.ts, e.kind, e.severity, e.rule, e.motor_stopped,
              (SELECT fault_code FROM diagnoses g WHERE g.event_id = e.event_id ORDER BY confidence DESC LIMIT 1) AS diagnosis
       FROM events e ORDER BY e.event_id DESC LIMIT ?`,
    )
    .all(limit) as Row[];
}

/** Fleet-wide numbers for the fleet review workflow. */
export function fleetStats(hours: number) {
  const d = liveDb();
  const since = Date.now() / 1000 - hours * 3600;
  const devices = d
    .prepare(
      `SELECT e.device_id AS device, COUNT(*) AS events,
              SUM(e.kind = 'reflex_stop') AS trips, SUM(e.kind = 'sensor_fault') AS sensor_faults,
              SUM(e.kind = 'reflex_warning') AS warnings, SUM(e.kind = 'diagnosis') AS diagnoses,
              MAX(e.ts) AS last_ts
       FROM events e WHERE e.ts >= ? GROUP BY e.device_id ORDER BY events DESC`,
    )
    .all(since) as Row[];
  const rules = d.prepare('SELECT device_id AS device, rule, COUNT(*) AS n FROM events WHERE ts >= ? AND rule IS NOT NULL GROUP BY 1, 2 ORDER BY n DESC').all(since) as Row[];
  const diagnoses = d
    .prepare(
      `SELECT e.device_id AS device, g.fault_code, COUNT(*) AS n, ROUND(AVG(g.confidence), 3) AS avg_confidence
       FROM diagnoses g JOIN events e USING (event_id) WHERE e.ts >= ? GROUP BY 1, 2 ORDER BY n DESC`,
    )
    .all(since) as Row[];
  const tickets = d.prepare('SELECT status, COUNT(*) AS n FROM tickets WHERE created_ts >= ? GROUP BY status').all(since) as Row[];
  const reviews = d
    .prepare('SELECT action, confirmed_fault, COUNT(*) AS n FROM hitl_reviews WHERE reviewed_ts >= ? GROUP BY 1, 2')
    .all(since) as Row[];
  const plain = (rows: Row[]) => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])));
  return { hours, devices: plain(devices), rules: plain(rules), diagnoses: plain(diagnoses), tickets: plain(tickets), reviews: plain(reviews) };
}
