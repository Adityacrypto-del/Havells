/**
 * Live fault database: data/mixer/live.db.
 *
 * Same schema as the model branch (database/schema.sql) and the same reference data
 * (fault_types, kg_nodes, kg_edges copied from mixer.db), so the Python tools in database/
 * can open it too: `db.connect("data/mixer/live.db")`.
 *
 * Writers mirror database/db.py (log_event, add_feature_window, add_label, add_diagnosis,
 * add_root_causes, notify, audit): Unix-second timestamps, the same audit actions and targets.
 * Fault-only: the schema rejects feature windows that belong to no fault event.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIXER_DB } from './fleet.ts';

const REPO = resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const LIVE_DB = process.env.LIVE_DB ?? join(REPO, 'data', 'mixer', 'live.db');
const SCHEMA = join(REPO, 'database', 'schema.sql');

let conn: DatabaseSync | null = null;

export function liveDb(): DatabaseSync {
  if (conn) return conn;
  if (!existsSync(SCHEMA)) throw new Error(`schema not found: ${SCHEMA}`);
  conn = new DatabaseSync(LIVE_DB);
  conn.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  conn.exec(readFileSync(SCHEMA, 'utf8'));
  // reference data: copy from the dataset database so codes stay identical to database/db.py
  const empty = (conn.prepare('SELECT COUNT(*) AS n FROM fault_types').get() as { n: number }).n === 0;
  if (empty && existsSync(MIXER_DB)) {
    conn.exec(`ATTACH DATABASE '${MIXER_DB.replace(/'/g, "''")}' AS ref`);
    conn.exec(`
      INSERT OR IGNORE INTO fault_types SELECT * FROM ref.fault_types;
      INSERT OR IGNORE INTO kg_nodes SELECT * FROM ref.kg_nodes;
      INSERT OR IGNORE INTO kg_edges SELECT * FROM ref.kg_edges;`);
    conn.exec('DETACH DATABASE ref');
  }
  return conn;
}

const now = () => Date.now() / 1000;
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

export function tx<T>(fn: () => T): T {
  const d = liveDb();
  d.exec('BEGIN');
  try {
    const r = fn();
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

export function audit(actor: string, action: string, target: string | null = null, evidence: unknown = null) {
  liveDb().prepare('INSERT INTO audit_log (ts, actor, action, target, evidence) VALUES (?, ?, ?, ?, ?)').run(now(), actor, action, target, json(evidence));
}

export function addDevice(id: string, fields: { model: string; serial?: string; notes?: string }) {
  liveDb()
    .prepare(
      `INSERT OR IGNORE INTO devices (device_id, model, serial, role, rated_power_w, synthetic, notes, created_ts)
       VALUES (?, ?, ?, 'field', 800, 1, ?, ?)`,
    )
    .run(id, fields.model, fields.serial ?? null, fields.notes ?? null, now());
}

export function logEvent(e: {
  device: string;
  ts: number;
  loop: 1 | 2 | 3;
  kind: 'reflex_stop' | 'reflex_warning' | 'anomaly' | 'diagnosis' | 'sensor_fault';
  severity: 'info' | 'warning' | 'critical' | 'emergency';
  actor: string;
  rule?: string | null;
  motorStopped?: boolean;
  details?: unknown;
}): number {
  const r = liveDb()
    .prepare('INSERT INTO events (device_id, ts, loop, kind, severity, rule, window_id, motor_stopped, details) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
    .run(e.device, e.ts, e.loop, e.kind, e.severity, e.rule ?? null, e.motorStopped ? 1 : 0, json(e.details));
  const id = Number(r.lastInsertRowid);
  audit(e.actor, `event.${e.kind}`, `event:${id}`, e.details);
  return id;
}

export function setEventWindow(eventId: number, windowId: number) {
  liveDb().prepare('UPDATE events SET window_id = ? WHERE event_id = ? AND window_id IS NULL').run(windowId, eventId);
}

export function addFeatureWindow(w: {
  device: string;
  eventId: number;
  ts: number;
  windowMs: number;
  features: Record<string, number>;
  phase: string;
  quality: string;
  rpmCommanded: number;
  runtimeS: number;
  mode: string;
  speedSetting: string;
}): number {
  const d = liveDb();
  const r = d
    .prepare(
      `INSERT INTO feature_windows (device_id, event_id, ts, window_ms, operating_mode, operating_phase, speed_setting, rpm_commanded, runtime_s, quality_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(w.device, w.eventId, w.ts, w.windowMs, w.mode, w.phase, w.speedSetting, w.rpmCommanded, w.runtimeS, w.quality);
  const id = Number(r.lastInsertRowid);
  const ins = d.prepare('INSERT INTO feature_values VALUES (?, ?, ?)');
  for (const [name, value] of Object.entries(w.features)) if (Number.isFinite(value)) ins.run(id, name, value);
  return id;
}

/** Simulator truth for one stored window (like FaultCapture: the label covers exactly that window). */
export function addLabel(device: string, faultCode: string, ts: number, severity: string | null, notes: unknown) {
  liveDb()
    .prepare(
      `INSERT INTO labels (device_id, fault_code, severity, start_ts, end_ts, source, labelled_by, notes, created_ts)
       VALUES (?, ?, ?, ?, ?, 'synthetic', 'live_simulator', ?, ?)`,
    )
    .run(device, faultCode, severity, ts, ts + 1e-6, json(notes), now());
}

export function addDiagnosis(eventId: number, faultCode: string, confidence: number, evidence: unknown) {
  liveDb()
    .prepare('INSERT INTO diagnoses (event_id, fault_code, confidence, model_name, model_version, evidence, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(eventId, faultCode, Math.min(1, Math.max(0, confidence)), 'kg-root-cause-agent', 'rules-v1', json(evidence), now());
  audit('diagnostic_agent', 'diagnosis.create', `event:${eventId}`, { fault_code: faultCode, confidence, evidence });
}

export function addRootCauses(eventId: number, ranked: { node: string; p: number; explained: string[] }[]) {
  const ins = liveDb().prepare('INSERT INTO root_causes VALUES (?, ?, ?, ?, ?)');
  ranked.forEach((r, i) => ins.run(eventId, i + 1, r.node, Math.min(1, Math.max(0, r.p)), JSON.stringify(r.explained)));
  audit('root_cause_agent', 'root_cause.rank', `event:${eventId}`, ranked.map(r => r.node));
}

export function notify(eventId: number, audience: 'customer' | 'service', channel: string, message: string) {
  liveDb().prepare('INSERT INTO notifications (event_id, audience, channel, message, sent_ts) VALUES (?, ?, ?, ?, ?)').run(eventId, audience, channel, message, now());
  audit('notification_agent', `notify.${audience}`, `event:${eventId}`, { channel });
}
