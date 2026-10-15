/**
 * Edge logic on one feature window, shared by the API server (recorded + live fleet) and the
 * browser (live Simulator page). Pure TypeScript: no Node-only imports, so Vite can bundle it.
 * Symptom thresholds were chosen from the synthetic_v1 dataset's per-fault feature distributions
 * (🔧 starting values; recalibrate on real hardware).
 */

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
