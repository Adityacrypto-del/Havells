/**
 * Read-only access to the fault-only mixer-grinder database (data/mixer/mixer.db, built from the
 * synthetic_v1 dataset by database/import_synthetic.py) and a replay "device gateway" that streams
 * recorded fault runs window by window, as a live device would.
 *
 * Symptom thresholds below were chosen from this dataset's per-fault feature distributions
 * (🔧 starting values; recalibrate on real hardware). Root-cause ranking happens in the browser
 * with the same knowledge-graph engine the simulator uses.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNpz } from './npz.ts';

const REPO = resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const MIXER_DB = process.env.MIXER_DB ?? join(REPO, 'data', 'mixer', 'mixer.db');
export const WAVEFORM_ROOT = process.env.MIXER_WAVEFORMS ?? join(REPO, 'data', 'mixer', 'waveforms');

let conn: DatabaseSync | null = null;
export function fleetDb(): DatabaseSync | null {
  if (conn) return conn;
  if (!existsSync(MIXER_DB)) return null;
  conn = new DatabaseSync(MIXER_DB, { readOnly: true });
  return conn;
}

// fault_types.code → knowledge-graph root (src/data/project.ts GRAPH_NODES)
export const FAULT_TO_ROOT: Record<string, string | null> = {
  bearing_wear: 'BRG',
  blocked_ventilation: 'VENT',
  imbalance: 'IMB',
  overload: 'OVL',
  supply_problem: 'SUPP',
  jar_jam: null, // handled by the Loop 1 stall rule, not the graph
  sensor_fault: null, // handled by sensor health, never diagnosed as a motor fault
};

// ---------------------------------------------------------------------------
// Edge logic on one feature window
// ---------------------------------------------------------------------------

export const THRESHOLDS = {
  tempSymptomC: 75,
  tempWarnC: 90,
  tempStopC: 110,
  currentRmsA: 2.4,
  hfResidualG: 0.075,
  vib1xG: 0.4,
  rpmDropFrac: 0.3,
  stallCurrentPeakA: 4.5,
  overloadCurrentPeakA: 3.2,
  severeVibG: 0.9,
};

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export interface Edge {
  symptoms: Partial<Record<'TEMP' | 'CUR' | 'VIB' | 'VIB1' | 'RPMD', number>>;
  sensorOk: boolean;
  quality: string;
  tripped: boolean;
  tripRule: string | null;
  tempWarn: boolean;
}

const PEAK_KEYS = ['winding_temp_c', 'vib_overall_rms_g', 'rpm_deviation_frac', 'i_rms_max_a'];
const peak = (a: Record<string, number>, b: Record<string, number>) => {
  const out = { ...b };
  for (const k of PEAK_KEYS) out[k] = Math.max(a[k] ?? -Infinity, b[k] ?? -Infinity);
  return out;
};

/**
 * Loop 1 rule that explains a controller trip (README §5.2). Physical limits are checked before
 * blaming a sensor: a stop is the safe direction, and a violent stall can itself make the
 * data-quality check flag the window (e.g. "noise_burst").
 */
export function tripRuleFor(f: Record<string, number>, sensorOk: boolean): string {
  const imax = f.i_rms_max_a ?? 0;
  const dev = f.rpm_deviation_frac ?? 0;
  if ((f.winding_temp_c ?? 0) >= THRESHOLDS.tempStopC) return 'Winding over-temperature';
  if ((dev >= THRESHOLDS.rpmDropFrac && imax >= THRESHOLDS.stallCurrentPeakA) || dev >= 0.7) return 'Stall / jam';
  if ((f.vib_overall_rms_g ?? 0) >= THRESHOLDS.severeVibG) return 'Severe vibration';
  if (imax >= THRESHOLDS.overloadCurrentPeakA) return 'Sustained overload';
  if (!sensorOk) return 'Sensor critical failure';
  return 'Protective trip';
}

/**
 * Edge view of one feature window. `latchedTrip` carries the rule from the window where the
 * controller tripped: the motor stays stopped for the same reason until a manual restart.
 */
export function edgeFor(f: Record<string, number>, phase: string, quality: string, latchedTrip: string | null = null): Edge {
  const sensorOk = quality === 'valid';
  const symptoms: Edge['symptoms'] = {};
  const tripped = phase === 'tripped';
  const tripRule = tripped ? latchedTrip ?? tripRuleFor(f, sensorOk) : null;
  // Never derive motor symptoms from an unhealthy sensor window (README §4)
  if (sensorOk && !tripped) {
    if (f.winding_temp_c >= THRESHOLDS.tempSymptomC) symptoms.TEMP = clamp01((f.winding_temp_c - 60) / 40);
    if (f.i_rms_mean_a >= THRESHOLDS.currentRmsA) symptoms.CUR = clamp01((f.i_rms_mean_a - 2.0) / 1.5);
    if (f.vib_hf_residual_g >= THRESHOLDS.hfResidualG) symptoms.VIB = clamp01((f.vib_hf_residual_g - 0.05) / 0.06);
    if (f.vib_1x_g >= THRESHOLDS.vib1xG) symptoms.VIB1 = clamp01((f.vib_1x_g - 0.3) / 0.4);
    if (f.rpm_deviation_frac >= THRESHOLDS.rpmDropFrac && f.target_rpm_mean > 0) symptoms.RPMD = clamp01(f.rpm_deviation_frac);
  }
  return { symptoms, sensorOk, quality, tripped, tripRule, tempWarn: sensorOk && f.winding_temp_c >= THRESHOLDS.tempWarnC };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

export function summary() {
  const d = fleetDb();
  if (!d) return null;
  const one = (sql: string) => Number((d.prepare(sql).get() as Row).n);
  const faults = d
    .prepare(
      `SELECT l.fault_code AS code, ft.name, ft.category, COUNT(DISTINCT l.run_id) AS runs,
              (SELECT COUNT(*) FROM labelled_windows lw WHERE lw.fault_code = l.fault_code) AS windows
       FROM labels l JOIN fault_types ft ON ft.code = l.fault_code GROUP BY l.fault_code ORDER BY windows DESC`,
    )
    .all();
  return {
    dataset: 'synthetic_v1',
    synthetic: true,
    devices: one('SELECT COUNT(*) n FROM devices'),
    runs: one('SELECT COUNT(*) n FROM runs'),
    windows: one('SELECT COUNT(*) n FROM feature_windows'),
    features: one('SELECT COUNT(DISTINCT name) n FROM feature_values'),
    waveforms: one('SELECT COUNT(*) n FROM waveforms'),
    splits: d.prepare('SELECT split, COUNT(*) AS runs FROM runs GROUP BY split').all(),
    faults,
    thresholds: THRESHOLDS,
  };
}

export function listRuns(fault?: string | null, severity?: string | null) {
  const d = fleetDb();
  if (!d) return [];
  const where: string[] = [];
  const params: string[] = [];
  if (fault) {
    where.push('EXISTS (SELECT 1 FROM labels x WHERE x.run_id = r.run_id AND x.fault_code = ?)');
    params.push(fault);
  }
  if (severity) {
    where.push('EXISTS (SELECT 1 FROM labels x WHERE x.run_id = r.run_id AND x.severity = ?)');
    params.push(severity);
  }
  return d
    .prepare(
      `SELECT r.run_id, r.device_id, r.jar_type, r.speed_setting, r.split, r.source_ref,
              (SELECT group_concat(DISTINCT fault_code) FROM labels l WHERE l.run_id = r.run_id) AS faults,
              (SELECT l.severity FROM labels l WHERE l.run_id = r.run_id AND l.fault_code != 'sensor_fault' LIMIT 1) AS severity,
              (SELECT COUNT(*) FROM feature_windows w WHERE w.run_id = r.run_id) AS windows,
              (SELECT MAX(ts) - MIN(ts) FROM feature_windows w WHERE w.run_id = r.run_id) AS duration_s,
              (SELECT COUNT(*) FROM waveforms v WHERE v.run_id = r.run_id) AS waveforms
       FROM runs r ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY r.run_id LIMIT 400`,
    )
    .all(...params);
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

export function runPackets(runId: number): { run: Row; labels: Row[]; packets: Packet[] } | null {
  const d = fleetDb();
  if (!d) return null;
  const run = d.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as Row | undefined;
  if (!run) return null;
  const labels = d.prepare('SELECT fault_code, severity, source, notes, start_ts, end_ts FROM labels WHERE run_id = ?').all(runId) as Row[];
  const windows = d
    .prepare('SELECT window_id, ts, window_ms, operating_phase, quality_label FROM feature_windows WHERE run_id = ? ORDER BY ts')
    .all(runId) as Row[];
  const values = d
    .prepare('SELECT window_id, name, value FROM feature_values WHERE window_id IN (SELECT window_id FROM feature_windows WHERE run_id = ?)')
    .all(runId) as { window_id: number; name: string; value: number | null }[];
  const byWindow = new Map<number, Record<string, number>>();
  for (const v of values) {
    let m = byWindow.get(v.window_id);
    if (!m) byWindow.set(v.window_id, (m = {}));
    if (v.value !== null) m[v.name] = v.value;
  }
  // Same rule as the labelled_windows view, without scanning the whole database:
  // a run label covers [start_ts, end_ts) (NULL = open); windows with conflicting labels are ambiguous.
  const truthAt = (ts: number) => {
    const hits = labels.filter(l => (l.start_ts == null || ts >= Number(l.start_ts)) && (l.end_ts == null || ts < Number(l.end_ts)));
    const codes = new Set(hits.map(h => h.fault_code));
    return codes.size === 1 ? hits[0] : null;
  };
  let latched: string | null = null;
  let prevF: Record<string, number> = {};
  const packets = windows.map((w, i) => {
    const f = byWindow.get(w.window_id as number) ?? {};
    const phase = String(w.operating_phase ?? 'unknown');
    const quality = String(w.quality_label ?? 'valid');
    // the event that trips the controller often peaks in the window just before the trip is recorded
    const onset = phase === 'tripped' && !latched ? tripRuleFor(peak(prevF, f), quality === 'valid') : null;
    const edge = edgeFor(f, phase, quality, latched ?? onset);
    latched = edge.tripped ? edge.tripRule : null;
    prevF = f;
    const truth = truthAt(Number(w.ts));
    return {
      i,
      n: windows.length,
      ts: Number(w.ts),
      windowMs: Number(w.window_ms),
      phase,
      truth: (truth?.fault_code as string) ?? null,
      truthSeverity: (truth?.severity as string) ?? null,
      f,
      edge,
    };
  });
  for (const l of labels) {
    delete l.start_ts;
    delete l.end_ts;
  }
  return { run, labels, packets };
}

/** Waveforms for a run, decimated with a min/max envelope so spikes survive. */
export async function runWaveform(runId: number, kind: 'fast' | 'slow', maxPoints = 1200) {
  const d = fleetDb();
  if (!d) return null;
  const rows = d.prepare('SELECT path, start_ts, sample_rate_hz, n_samples, channels FROM waveforms WHERE run_id = ?').all(runId) as {
    path: string;
    start_ts: number;
    sample_rate_hz: number;
    n_samples: number;
    channels: string;
  }[];
  const row = rows.find(r => r.path.includes(`_${kind}_`)) ?? null;
  if (!row) return null;
  const file = resolve(WAVEFORM_ROOT, row.path);
  if (!file.startsWith(resolve(WAVEFORM_ROOT)) || !existsSync(file)) return null;
  const arrays = await readNpz(file);
  const n = row.n_samples;
  const buckets = Math.max(1, Math.min(Math.floor(maxPoints / 2), n));
  const per = n / buckets;
  const channels: Record<string, number[]> = {};
  for (const [name, a] of Object.entries(arrays)) {
    const out: number[] = [];
    for (let b = 0; b < buckets; b++) {
      const s = Math.floor(b * per);
      const e = Math.max(s + 1, Math.floor((b + 1) * per));
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = s; k < e && k < a.length; k++) {
        const v = a[k];
        if (Number.isFinite(v)) {
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (lo === Infinity) out.push(0, 0);
      else out.push(Number(lo.toFixed(4)), Number(hi.toFixed(4)));
    }
    channels[name] = out;
  }
  return { startTs: row.start_ts, sampleRateHz: row.sample_rate_hz, nSamples: n, durationS: n / row.sample_rate_hz, channels };
}
