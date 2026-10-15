"""Operating-condition normalisation for the anomaly detector ("compare like with like", README §6).

Vibration and current features scale strongly with speed and jar mode, so a single healthy
baseline is very wide. Each feature is expressed relative to the TRAINING healthy median and
IQR of its operating condition = (jar mode, speed setting). The speed setting comes from the
observable controller request (target_rpm_mean), never from simulator labels. Conditions with
too few training windows fall back to the global statistics.
"""
from __future__ import annotations

from typing import Any, Mapping, Sequence

import numpy as np
import pandas as pd

GLOBAL = "__global__"


def condition_key(mode: Any, target_rpm: Any, settings: Sequence[float]) -> str:
    try:
        t = float(target_rpm)
    except (TypeError, ValueError):
        t = float("nan")
    band = "transient"
    if np.isfinite(t):
        near = min(settings, key=lambda s: abs(s - t))
        if abs(near - t) <= 0.03 * near:
            band = str(int(near))
    return f"{mode}|{band}"


def fit_condition_stats(X: np.ndarray, keys: Sequence[str], min_samples: int) -> dict[str, Any]:
    def stats(M: np.ndarray) -> dict[str, list[float]]:
        med = np.median(M, axis=0)
        iqr = np.quantile(M, 0.75, axis=0) - np.quantile(M, 0.25, axis=0)
        scale = np.where(iqr > 1e-9, iqr, np.maximum(np.abs(med) * 0.05, 1e-6))
        return {"median": med.tolist(), "scale": scale.tolist()}
    keys = np.asarray(keys)
    out = {GLOBAL: stats(X)}
    for k in np.unique(keys):
        m = keys == k
        if m.sum() >= min_samples:
            out[str(k)] = stats(X[m])
    return out


def apply_condition_stats(X: np.ndarray, keys: Sequence[str], st: Mapping[str, Any]) -> np.ndarray:
    out = np.empty_like(X, dtype=float)
    for i, k in enumerate(keys):
        s = st.get(k, st[GLOBAL])
        out[i] = (X[i] - np.asarray(s["median"])) / np.asarray(s["scale"])
    return np.clip(out, -50, 50)


def keys_for(df: pd.DataFrame, settings: Sequence[float]) -> list[str]:
    return [condition_key(m, t, settings) for m, t in zip(df["operating_mode"], df["f__target_rpm_mean"])]
