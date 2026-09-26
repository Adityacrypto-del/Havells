"""
Data Quality Agent
------------------
Runs first in the pipeline. Isolates bad windows (dropout, clipping, noise,
time-skew) before anything downstream touches them. This is deliberately
simple, fast, deterministic code — quality gating must never depend on a
learned model, or a broken sensor could fool the very check meant to catch it.
"""
from __future__ import annotations
import numpy as np
from dataclasses import dataclass


@dataclass
class QualityReport:
    ok: bool
    quality_score: float          # 0-1, feeds into the confidence budget downstream
    issues: list[str]


def check_window(
    x: np.ndarray,
    sample_rate: float,
    expected_range: tuple[float, float] = (-10, 10),
    is_slow_signal: bool = False,
    min_window_seconds: float = 0.05,
) -> QualityReport:
    """
    x: 1D or (channels, samples) array for a single time window.
    is_slow_signal: set True for channels like temperature that are
    physically expected to be near-constant over a short window -- the
    dropout/clipping heuristics below are tuned for dynamic signals
    (vibration/current/voltage) and would misfire on a legitimately flat
    slow signal otherwise.
    """
    issues = []
    x = np.atleast_2d(x)
    dropout_frac = 0.0
    clip_frac = 0.0

    if not is_slow_signal:
        # 1. Dropout: long runs of exactly-repeated values (dead sensor / stuck ADC)
        dropout_frac = np.mean([_max_flat_run(ch) for ch in x]) / x.shape[1]
        if dropout_frac > 0.05:
            issues.append("dropout")

        # 2. Clipping: values pinned at the sensor's rated range
        clip_frac = np.mean(np.abs(x) >= 0.98 * expected_range[1])
        if clip_frac > 0.01:
            issues.append("clipping")

        # 3. Noise floor: unrealistically high high-frequency energy vs. total energy
        diffs = np.diff(x, axis=1)
        noise_ratio = np.mean(np.abs(diffs)) / (np.mean(np.abs(x)) + 1e-9)
        if noise_ratio > 2.5:
            issues.append("excess_noise")

    # 4. NaN / Inf / all-zero
    if not np.all(np.isfinite(x)):
        issues.append("non_finite")
    if not is_slow_signal and np.allclose(x, 0):
        issues.append("all_zero")

    # 5. Sample-rate sanity (time-skew proxy): too few samples for the
    # minimum window duration this deployment requires, not for a full
    # second -- windows are typically sub-second (see feature_engineering.py).
    if x.shape[1] < sample_rate * min_window_seconds:
        issues.append("short_window")

    penalty = min(1.0, 0.25 * len(issues) + dropout_frac + clip_frac)
    quality_score = round(max(0.0, 1.0 - penalty), 3)
    ok = len(issues) == 0

    return QualityReport(ok=ok, quality_score=quality_score, issues=issues)


def _max_flat_run(channel: np.ndarray) -> int:
    if len(channel) == 0:
        return 0
    equal = np.diff(channel) == 0
    if not equal.any():
        return 0
    # length of longest run of consecutive True
    runs = np.diff(np.where(np.concatenate(([equal[0]], equal[:-1] != equal[1:], [True])))[0])
    return int(runs.max()) if len(runs) else 0
