/**
 * How well the edge rules + knowledge-graph root-cause engine agree with the simulator's
 * ground truth, over every labelled window in the fleet database. Computed once, cached.
 */
import { diagnose } from '../src/sim/engine.ts';
import { fleetDb, FAULT_TO_ROOT, runPackets } from './fleet.ts';

// Loop 1 trip rule → which true faults it counts as caught
const TRIP_MATCH: Record<string, string[]> = {
  'Stall / jam': ['jar_jam'],
  'Winding over-temperature': ['blocked_ventilation', 'overload'],
  'Severe vibration': ['imbalance'],
  'Sustained overload': ['overload'],
  'Sensor critical failure': ['sensor_fault'],
};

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

let cache: { scores: FaultScore[]; computedMs: number } | null = null;

export function evaluate() {
  if (cache) return cache;
  const t0 = performance.now();
  const d = fleetDb();
  if (!d) return null;
  const ids = (d.prepare('SELECT run_id FROM runs').all() as { run_id: number }[]).map(r => r.run_id);
  const acc = new Map<string, FaultScore>();
  for (const id of ids) {
    const r = runPackets(id);
    if (!r) continue;
    const seen = new Set<string>();
    const caught = new Set<string>();
    for (const p of r.packets) {
      if (!p.truth) continue;
      const s = acc.get(p.truth) ?? { fault: p.truth, windows: 0, correct: 0, uncertain: 0, missed: 0, wrong: 0, runs: 0, runsCaught: 0 };
      acc.set(p.truth, s);
      seen.add(p.truth);
      s.windows++;
      let ok = false;
      if (p.edge.tripped) ok = (TRIP_MATCH[p.edge.tripRule ?? ''] ?? []).includes(p.truth);
      else if (!p.edge.sensorOk) ok = p.truth === 'sensor_fault';
      else {
        const dg = diagnose(p.edge.symptoms);
        if (!dg.observed.length) {
          s.missed++;
          continue;
        }
        if (dg.uncertain) {
          s.uncertain++;
          continue;
        }
        ok = dg.top?.root === FAULT_TO_ROOT[p.truth];
      }
      if (ok) {
        s.correct++;
        caught.add(p.truth);
      } else s.wrong++;
    }
    for (const t of seen) {
      const s = acc.get(t)!;
      s.runs++;
      if (caught.has(t)) s.runsCaught++;
    }
  }
  cache = { scores: [...acc.values()].sort((a, b) => b.windows - a.windows), computedMs: Math.round(performance.now() - t0) };
  return cache;
}
