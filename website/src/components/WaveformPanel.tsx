import { useEffect, useState } from 'react';
import { api, ApiError, type Waveform } from '../lib/api';

const CH: { key: string; label: string; color: string }[] = [
  { key: 'vibration_x_g', label: 'Vib X (g)', color: '#F5C542' },
  { key: 'vibration_y_g', label: 'Vib Y (g)', color: '#FBBF24' },
  { key: 'vibration_z_g', label: 'Vib Z (g)', color: '#FCD34D' },
  { key: 'phase_current_a', label: 'Phase current (A)', color: '#5EEAD4' },
];
const W = 640;
const BAND = 46;

/** Raw 3.2 kHz waveform stored around the fault (min/max envelope), with a playhead at the streamed time. */
export default function WaveformPanel({ runId, playheadTs }: { runId: number; playheadTs: number | null }) {
  const [wf, setWf] = useState<Waveform | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setWf(null);
    setError(null);
    api<Waveform>(`/fleet/runs/${runId}/waveform?kind=fast`)
      .then(w => alive && setWf(w))
      .catch(e => alive && setError(e instanceof ApiError ? e.message : 'Could not load waveform'));
    return () => {
      alive = false;
    };
  }, [runId]);

  if (error) return <p className="rounded-2xl border border-white/10 p-4 text-sm opacity-60">{error}</p>;
  if (!wf) return <p className="rounded-2xl border border-white/10 p-4 text-sm opacity-60">Loading raw waveform…</p>;

  const h = BAND * CH.length;
  const head = playheadTs !== null ? (playheadTs - wf.startTs) / wf.durationS : null;

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0A0F0B] p-3">
      <svg viewBox={`0 0 ${W} ${h}`} preserveAspectRatio="none" className="block h-[184px] w-full" role="img" aria-label="Raw vibration and current waveform around the fault">
        {CH.map((c, b) => {
          const env = wf.channels[c.key];
          if (!env) return null;
          let lo = Infinity;
          let hi = -Infinity;
          for (const v of env) {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
          const span = hi - lo || 1;
          const pairs = env.length / 2;
          const yv = (v: number) => b * BAND + 3 + (1 - (v - lo) / span) * (BAND - 6);
          // filled min/max envelope
          const top: string[] = [];
          const bot: string[] = [];
          for (let k = 0; k < pairs; k++) {
            const xx = ((k / Math.max(1, pairs - 1)) * W).toFixed(1);
            top.push(`${xx},${yv(env[2 * k + 1]).toFixed(1)}`);
            bot.push(`${xx},${yv(env[2 * k]).toFixed(1)}`);
          }
          return (
            <g key={c.key}>
              {b > 0 && <line x1={0} x2={W} y1={b * BAND} y2={b * BAND} stroke="rgba(255,255,255,0.12)" />}
              <polygon points={[...top, ...bot.reverse()].join(' ')} fill={c.color} opacity={0.55} />
            </g>
          );
        })}
        {head !== null && head >= 0 && head <= 1 && <line x1={head * W} x2={head * W} y1={0} y2={h} stroke="#FF5A5F" strokeWidth={2} vectorEffect="non-scaling-stroke" />}
      </svg>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] uppercase tracking-wider">
        {CH.map(c => (
          <span key={c.key} style={{ color: c.color }}>
            {c.label}
          </span>
        ))}
        <span className="opacity-60">
          {wf.sampleRateHz.toLocaleString('en-IN')} Hz · {wf.nSamples.toLocaleString('en-IN')} samples · {wf.durationS.toFixed(1)} s from t={wf.startTs.toFixed(2)} s
        </span>
      </div>
    </div>
  );
}
