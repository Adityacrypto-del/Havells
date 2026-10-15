/**
 * Bridge to the Python monitoring backend (havells_monitor, :8020): its two simulated motors stream raw
 * signals through the data pipeline into the trained Isolation Forest + XGBoost models.
 *
 *   - monitorEvents / importMonitorEvent: a backend event (protective stop, alert, data-quality fault) is
 *     copied into the shared fault database (data/mixer/live.db) so Agent Ops can investigate it like a
 *     live-fleet event.
 *   - mlEvidence: what the models said in the seconds around an event, plus their test metrics from
 *     reports/ml/training_report.json, for the ML-model agent.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit, liveDb } from '../liveDb.ts';

export const PY_API = process.env.PY_API_URL ?? 'http://127.0.0.1:8020';
const REPO = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const TRAINING_REPORT = join(REPO, 'reports', 'ml', 'training_report.json');

/** XGBoost motor-condition classes → fault_types codes in the fault database. */
export const CLASS_TO_FAULT: Record<string, string> = {
  normal: 'healthy',
  overload: 'overload',
  imbalance: 'imbalance',
  overheating: 'blocked_ventilation',
  jar_jam: 'jar_jam',
  bearing_degradation: 'bearing_wear',
};

export class MonitorUnavailable extends Error {}

async function py<T>(path: string, timeoutMs = 4000): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`${PY_API}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new MonitorUnavailable(`Monitoring backend not reachable at ${PY_API}. Start it: python -m havells_monitor.backend`);
  }
  if (!r.ok) throw new Error(`Monitoring backend ${path} returned ${r.status}`);
  return (await r.json()) as T;
}

interface PyEvent {
  id: number;
  motor_id: string;
  run_id: string | null;
  ts: string;
  type: string;
  severity: string;
  message: string | null;
  data: Record<string, unknown>;
  simulated: boolean;
}

interface PyPrediction {
  window_id: string;
  ts: string | null;
  data_quality: string | null;
  anomaly_status: string | null;
  is_anomaly: boolean | null;
  anomaly_score: number | null;
  classifier_status: string | null;
  predicted_class: string | null;
  confidence: number | null;
  model_versions: Record<string, unknown>;
  result: {
    anomaly_detection?: { threshold?: number; reason?: string };
    fault_classification?: {
      uncertain?: boolean;
      top_class?: string;
      probabilities?: Record<string, number>;
      top_features?: { feature: string; value?: number; shap?: number; contribution?: number }[];
      reason?: string;
    };
    data_quality_flags?: { code: string; channel?: string }[];
    operating_phase?: string;
    operating_mode?: string;
  };
}

const unix = (iso: string) => Date.parse(iso) / 1000;

export async function monitorStatus() {
  const [health, motors] = await Promise.all([py<Record<string, unknown>>('/api/v1/health'), py<unknown>('/api/v1/motors')]);
  return { url: PY_API, health, motors };
}

/** Recent backend events on every configured motor, newest first, with the live.db event they were imported as. */
export async function monitorEvents(limit = 40) {
  const motors = (await py<{ motors?: { motor_id: string }[] } | { motor_id: string }[] | string[]>('/api/v1/motors')) as unknown;
  const ids = (Array.isArray(motors) ? motors : ((motors as { motors?: unknown[] }).motors ?? [])).map(m => (typeof m === 'string' ? m : (m as { motor_id: string }).motor_id));
  const lists = await Promise.all(ids.map(id => py<PyEvent[]>(`/api/v1/motors/${encodeURIComponent(id)}/events?limit=${limit}`)));
  const imported = importedMap();
  return lists
    .flat()
    .filter(e => INVESTIGABLE(e))
    .sort((a, b) => unix(b.ts) - unix(a.ts))
    .slice(0, limit)
    .map(e => ({ ...e, importedAs: imported.get(`${e.motor_id}:${e.id}`) ?? null }));
}

/**
 * Events worth an investigation: detections only. Simulator bookkeeping (start/stop commands, scenario changes) and
 * `fault_injected` / `fault_cleared` (the simulator's own ground truth) are never shown as detections.
 */
const SIM_ONLY = /injected|cleared|motor_start|motor_stop|scenario|session|reset|pause|resume/i;
const INVESTIGABLE = (e: PyEvent) => !SIM_ONLY.test(e.type) && (e.severity !== 'info' || /trip|anomal|quality/i.test(e.type));

function importedMap() {
  const rows = liveDb()
    .prepare("SELECT event_id, json_extract(details, '$.source_ref') AS ref FROM events WHERE json_extract(details, '$.source') = 'monitor'")
    .all() as { event_id: number; ref: string }[];
  return new Map(rows.map(r => [r.ref, r.event_id]));
}

function mapKind(e: PyEvent): { loop: 1 | 2; kind: 'reflex_stop' | 'reflex_warning' | 'anomaly' | 'diagnosis' | 'sensor_fault'; severity: 'info' | 'warning' | 'critical' | 'emergency'; stopped: boolean } {
  const t = e.type.toLowerCase();
  const sev = (['info', 'warning', 'critical', 'emergency'].includes(e.severity) ? e.severity : e.severity === 'error' ? 'critical' : 'warning') as 'warning';
  if (/trip|protective_stop|stop/.test(t)) return { loop: 1, kind: 'reflex_stop', severity: 'emergency', stopped: true };
  if (/sensor|quality|disconnect|stuck/.test(t)) return { loop: 1, kind: 'sensor_fault', severity: sev, stopped: false };
  if (/anomal/.test(t)) return { loop: 2, kind: 'anomaly', severity: sev, stopped: false };
  if (/warn|alert/.test(t)) return { loop: 1, kind: 'reflex_warning', severity: sev, stopped: false };
  return { loop: 2, kind: 'diagnosis', severity: sev, stopped: false };
}

const RULE_FROM_DATA: Record<string, string> = {
  stall: 'Stall / jam',
  jam: 'Stall / jam',
  overtemp: 'Winding over-temperature',
  over_temperature: 'Winding over-temperature',
  overheat: 'Winding over-temperature',
  vibration: 'Severe vibration',
  overload: 'Sustained overload',
  sensor: 'Sensor critical failure',
};
function ruleOf(e: PyEvent) {
  const raw = String(e.data.rule ?? e.data.trip_rule ?? e.data.reason ?? e.type).toLowerCase();
  const hit = Object.keys(RULE_FROM_DATA).find(k => raw.includes(k));
  return hit ? RULE_FROM_DATA[hit] : String(e.data.rule ?? e.data.trip_rule ?? e.type);
}

/** Copy one backend event (and the model windows around it) into live.db; returns the live.db event id. */
export async function importMonitorEvent(motorId: string, pyEventId: number): Promise<number> {
  const ref = `${motorId}:${pyEventId}`;
  const existing = importedMap().get(ref);
  if (existing) return existing;
  const events = await py<PyEvent[]>(`/api/v1/motors/${encodeURIComponent(motorId)}/events?limit=1000`);
  const e = events.find(x => x.id === pyEventId);
  if (!e) throw new Error(`Event ${pyEventId} not found on ${motorId}`);
  const ts = unix(e.ts);
  const preds = await windowsAround(motorId, ts);
  const k = mapKind(e);
  const d = liveDb();
  d.exec('BEGIN');
  try {
    d.prepare(
      `INSERT OR IGNORE INTO devices (device_id, model, serial, role, rated_power_w, synthetic, notes, created_ts)
       VALUES (?, 'Simulated BLDC mixer-grinder (monitoring backend)', ?, 'field', 800, 1, 'havells_monitor realtime simulator: raw signals → pipeline → Isolation Forest + XGBoost', ?)`,
    ).run(motorId, motorId, Date.now() / 1000);
    const last = preds.at(-1);
    const eventId = Number(
      d
        .prepare('INSERT INTO events (device_id, ts, loop, kind, severity, rule, window_id, motor_stopped, details) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
        .run(
          motorId,
          ts,
          k.loop,
          k.kind,
          k.severity,
          k.kind === 'reflex_stop' || k.kind === 'reflex_warning' ? ruleOf(e) : k.kind === 'sensor_fault' ? String(e.data.code ?? e.type) : null,
          k.stopped ? 1 : 0,
          JSON.stringify({
            source: 'monitor',
            source_ref: ref,
            message: e.message,
            data: e.data,
            run_id: e.run_id,
            quality: last?.data_quality === 'invalid' ? 'sensor_disconnect' : 'valid',
            model_class: last?.predicted_class ?? null,
            model_confidence: last?.confidence ?? null,
          }),
        ).lastInsertRowid,
    );
    // the pipeline windows around the event become this event's stored windows (fault-only storage)
    const insW = d.prepare(
      `INSERT INTO feature_windows (device_id, event_id, ts, window_ms, operating_mode, operating_phase, speed_setting, rpm_commanded, runtime_s, quality_label)
       VALUES (?, ?, ?, 1000, ?, ?, NULL, NULL, NULL, ?)`,
    );
    const insV = d.prepare('INSERT OR IGNORE INTO feature_values VALUES (?, ?, ?)');
    for (const p of preds) {
      if (!p.ts) continue;
      const w = Number(
        insW.run(motorId, eventId, unix(p.ts), p.result.operating_mode ?? null, p.result.operating_phase ?? null, p.data_quality === 'invalid' ? 'sensor_disconnect' : p.data_quality === 'degraded' ? 'noise_burst' : 'valid').lastInsertRowid,
      );
      if (p.anomaly_score !== null) insV.run(w, 'ml_anomaly_score', p.anomaly_score);
      if (p.confidence !== null) insV.run(w, 'ml_confidence', p.confidence);
    }
    audit('monitor_bridge', 'event.import', `event:${eventId}`, { source_ref: ref, windows: preds.length });
    d.exec('COMMIT');
    return eventId;
  } catch (x) {
    d.exec('ROLLBACK');
    throw x;
  }
}

async function windowsAround(motorId: string, ts: number, beforeS = 20, afterS = 5) {
  const hist = await py<PyPrediction[]>(`/api/v1/motors/${encodeURIComponent(motorId)}/history?limit=2000`, 8000);
  return hist.filter(p => p.ts && unix(p.ts) >= ts - beforeS && unix(p.ts) <= ts + afterS).sort((a, b) => unix(a.ts!) - unix(b.ts!));
}

// ---------------------------------------------------------------------------
// evidence for the ML-model agent
// ---------------------------------------------------------------------------

let reportCache: { data: Record<string, unknown> } | null = null;
function trainingReport(): Record<string, unknown> | null {
  if (!existsSync(TRAINING_REPORT)) return null;
  try {
    if (!reportCache) reportCache = { data: JSON.parse(readFileSync(TRAINING_REPORT, 'utf8')) };
    return reportCache.data;
  } catch {
    return null;
  }
}

/** Test-split metrics of the deployed models (synthetic_v2, unseen motors). */
export function modelMetrics() {
  type Report = {
    dataset_id?: string;
    xgboost?: { version?: string; test?: { macro_f1?: number; balanced_accuracy?: number; per_class?: Record<string, { f1: number }> } };
    isolation_forest?: { version?: string; test_overall?: { false_positive_rate_healthy?: number; recall_abnormal?: number; roc_auc?: number } };
  };
  const r = trainingReport() as Report | null;
  if (!r) return null;
  const x = r.xgboost?.test;
  const f = r.isolation_forest?.test_overall;
  const r3 = (v: number | undefined) => (v === undefined ? null : Number(v.toFixed(3)));
  return {
    dataset: r.dataset_id ?? null,
    xgboost: x
      ? {
          version: r.xgboost?.version ?? null,
          macroF1: r3(x.macro_f1),
          balancedAccuracy: r3(x.balanced_accuracy),
          perClassF1: x.per_class ? Object.fromEntries(Object.entries(x.per_class).map(([k, v]) => [k, r3(v.f1)])) : null,
        }
      : null,
    isolationForest: f ? { version: r.isolation_forest?.version ?? null, fpr: r3(f.false_positive_rate_healthy), recall: r3(f.recall_abnormal), rocAuc: r3(f.roc_auc) } : null,
  };
}

const NEAR_S = 5; // 🔧 seconds either side of the event that decide the model verdict

export async function mlEvidence(motorId: string, ts: number) {
  const preds = await windowsAround(motorId, ts);
  const scored = preds.filter(p => p.classifier_status === 'ok' || p.predicted_class);
  const tally = (ps: PyPrediction[]) => {
    const v: Record<string, number> = {};
    for (const p of ps) if (p.predicted_class && !p.result.fault_classification?.uncertain) v[p.predicted_class] = (v[p.predicted_class] ?? 0) + 1;
    return v;
  };
  // the verdict comes from the seconds around the event; the earlier windows are context (healthy running before a jam)
  const near = scored.filter(p => Math.abs(unix(p.ts!) - ts) <= NEAR_S);
  const votesNear = tally(near);
  const votes = tally(scored);
  const pickTop = (v: Record<string, number>) => Object.entries(v).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const top = pickTop(votesNear) ?? pickTop(votes);
  const confs = scored.filter(p => p.predicted_class === top && p.confidence !== null).map(p => p.confidence!);
  const anomalies = preds.filter(p => p.is_anomaly).length;
  const scores = preds.map(p => p.anomaly_score).filter((s): s is number => s !== null);
  const feat: Record<string, number> = {};
  for (const p of scored.slice(-10)) for (const f of p.result.fault_classification?.top_features ?? []) feat[f.feature] = (feat[f.feature] ?? 0) + 1;
  const quality: Record<string, number> = {};
  for (const p of preds) quality[p.data_quality ?? 'unknown'] = (quality[p.data_quality ?? 'unknown'] ?? 0) + 1;
  const last = preds.at(-1);
  const withThreshold = [...preds].reverse().find(p => p.result.anomaly_detection?.threshold != null);
  return {
    windows: preds.length,
    quality,
    xgboost: {
      votesNearEvent: votesNear,
      nearWindowS: NEAR_S,
      votes,
      topClass: top,
      faultCode: top ? CLASS_TO_FAULT[top] ?? null : null,
      meanConfidence: confs.length ? Number((confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(3)) : null,
      uncertainWindows: scored.filter(p => p.result.fault_classification?.uncertain).length,
      lastProbabilities: [...scored].reverse().find(p => p.result.fault_classification?.probabilities)?.result.fault_classification?.probabilities ?? null,
      topFeatures: Object.entries(feat).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k),
    },
    isolationForest: {
      anomalousWindows: anomalies,
      maxScore: scores.length ? Number(Math.max(...scores).toFixed(4)) : null,
      threshold: withThreshold?.result.anomaly_detection?.threshold ?? null,
      anomalousNearEvent: preds.filter(p => p.is_anomaly && Math.abs(unix(p.ts!) - ts) <= NEAR_S).length,
    },
    modelVersions: last?.model_versions ?? null,
    testMetrics: modelMetrics(),
  };
}
