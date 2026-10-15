import { Brain } from 'lucide-react';
import type { LiveView } from '../sim/live';

const pct = (x?: number) => (typeof x === 'number' ? `${Math.round(x * 100)}%` : '—');
const label = (s?: string) => (s ? s.replace(/_/g, ' ') : '—');

/**
 * Loop 2 output for the live window: data-quality gate, Isolation Forest anomaly score and the
 * XGBoost fault class (plus the optional TSFM challenger). Values come from the backend models
 * running on the live synthetic stream; nothing here is computed in the browser.
 */
export default function MlPanel({ view }: { view: LiveView }) {
  const p = view.prediction;
  const a = p?.anomaly_detection;
  const c = p?.fault_classification;
  const t = p?.tsfm_challenger;
  const qColor = view.quality === 'valid' ? '#4ADE80' : view.quality === 'degraded' ? '#F5C542' : '#FF8A8E';
  const loaded = (k: string) => view.models[k]?.loaded;

  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 text-sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] opacity-80">
          <Brain aria-hidden className="h-4 w-4" /> Loop 2 · ML on the live window
        </h3>
        <span className="font-mono text-[11px] opacity-60">{p?.window_id ?? 'waiting for the first 1 s window…'}</span>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <div className="rounded-xl bg-black/30 p-3">
          <p className="text-[11px] uppercase tracking-wider opacity-60">Data quality gate</p>
          <p className="mt-1 font-mono text-base" style={{ color: qColor }}>
            {p ? p.data_quality : view.quality}
          </p>
          <p className="mt-1 text-[11px] leading-relaxed opacity-70">
            {p && p.data_quality_flags.length
              ? p.data_quality_flags.slice(0, 2).map(f => `${f.channel ? `${f.channel}: ` : ''}${f.explanation}`).join(' · ')
              : 'All sensors healthy. Invalid windows never reach the models.'}
          </p>
        </div>
        <div className="rounded-xl bg-black/30 p-3">
          <p className="text-[11px] uppercase tracking-wider opacity-60">Isolation Forest · anomaly</p>
          {a?.status === 'ok' ? (
            <>
              <p className="mt-1 font-mono text-base" style={{ color: a.is_anomaly ? '#F5C542' : '#4ADE80' }}>
                {a.is_anomaly ? 'Anomalous' : 'Normal'}
              </p>
              <p className="mt-1 font-mono text-[11px] opacity-70">
                score {a.anomaly_score?.toFixed(3)} · threshold {a.threshold?.toFixed(3)} (higher = more abnormal)
              </p>
            </>
          ) : (
            <p className="mt-1 text-[12px] opacity-70">{a ? `${label(a.status)}: ${a.reason ?? ''}` : loaded('isolation_forest') === false ? 'Model not loaded' : '—'}</p>
          )}
        </div>
        <div className="rounded-xl bg-black/30 p-3">
          <p className="text-[11px] uppercase tracking-wider opacity-60">XGBoost · fault class</p>
          {c?.status === 'ok' ? (
            <>
              <p className="mt-1 font-mono text-base" style={{ color: c.uncertain ? '#F5C542' : c.predicted_class === 'normal' ? '#4ADE80' : '#FF8A8E' }}>
                {label(c.predicted_class)} {!c.uncertain && <span className="text-xs opacity-70">{pct(c.confidence)}</span>}
              </p>
              <p className="mt-1 text-[11px] leading-relaxed opacity-70">
                {c.uncertain
                  ? `Top guess ${label(c.top_class)} (${pct(c.confidence)}): ${(c.uncertainty_reasons ?? []).join('; ')}`
                  : `Evidence: ${(c.top_features ?? []).slice(0, 3).map(f => f.feature).join(', ') || '—'}`}
              </p>
            </>
          ) : (
            <p className="mt-1 text-[12px] opacity-70">{c ? `${label(c.status)}: ${c.reason ?? ''}` : loaded('xgboost') === false ? 'Model not loaded' : '—'}</p>
          )}
        </div>
      </div>
      <p className="mt-2 font-mono text-[10px] leading-relaxed opacity-50">
        {t?.status === 'ok'
          ? `TSFM challenger (experimental, non-commercial licence): ${label(t.predicted_class)} ${pct(t.confidence)} · `
          : ''}
        Models: {Object.entries(p?.model_versions ?? {}).map(([k, v]) => `${k} ${v}`).join(' · ') || 'not loaded'} · diagnostic result only,
        trained and evaluated on synthetic data.
      </p>
    </div>
  );
}
