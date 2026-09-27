"""
Feature / Health Agent — signal -> feature vector
--------------------------------------------------
Converts a raw synchronized window (vibration/current/voltage/temperature)
into a fixed-length, physically-interpretable feature vector.

Why hand-engineered features at all, instead of feeding raw waveforms
everywhere?
  - They are what makes the Random Forest / GBDT path fast, tiny and
    explainable (a feature importance score maps directly to "bearing
    defect frequency energy went up" — something a maintenance engineer
    can act on without trusting a black box).
  - The 1D-CNN path in fault_classifier.py consumes the raw windows
    directly (it does its own representation learning) — the two paths
    are complementary, not redundant, and that's the point: an MNC-grade
    system doesn't bet the whole diagnosis on one modeling philosophy.
"""
from __future__ import annotations
import numpy as np
from scipy.stats import kurtosis, skew
from scipy.fft import rfft, rfftfreq

BEARING_DEFECT_BANDS_HZ = {
    # illustrative fixed offsets around shaft rotation; in production these
    # are computed per-motor from bearing geometry + shaft speed (BPFO/BPFI/BSF)
    "bpfo_band": (80, 120),
    "bpfi_band": (140, 180),
    "bsf_band": (40, 70),
}


def time_domain_features(x: np.ndarray) -> dict:
    x = np.asarray(x, dtype=float)
    rms = np.sqrt(np.mean(x**2))
    peak = np.max(np.abs(x))
    return {
        "rms": rms,
        "mean": np.mean(x),
        "std": np.std(x),
        "peak": peak,
        "peak_to_peak": np.max(x) - np.min(x),
        "crest_factor": peak / (rms + 1e-9),
        "kurtosis": kurtosis(x),
        "skew": skew(x),
    }


def frequency_domain_features(x: np.ndarray, fs: float) -> dict:
    x = np.asarray(x, dtype=float)
    n = len(x)
    spec = np.abs(rfft(x * np.hanning(n)))
    freqs = rfftfreq(n, d=1.0 / fs)
    total_energy = np.sum(spec**2) + 1e-9

    feats = {
        "spectral_centroid": float(np.sum(freqs * spec) / (np.sum(spec) + 1e-9)),
        "dominant_freq": float(freqs[np.argmax(spec)]),
        "spectral_kurtosis": float(kurtosis(spec)),
    }
    for name, (lo, hi) in BEARING_DEFECT_BANDS_HZ.items():
        band = spec[(freqs >= lo) & (freqs <= hi)]
        feats[f"{name}_energy_ratio"] = float(np.sum(band**2) / total_energy)
    return feats


def extract_feature_vector(channels: dict[str, np.ndarray], fs: float) -> dict:
    """
    channels: e.g. {"vibration_x": arr, "current_a": arr, "voltage_ab": arr, "temperature": arr}
    Returns a flat dict of named features ready for a tabular model (see fault_classifier.py).
    """
    features = {}
    for name, arr in channels.items():
        for k, v in time_domain_features(arr).items():
            features[f"{name}_{k}"] = v
        if name != "temperature":  # temperature is a slow trend, not a spectral signal
            for k, v in frequency_domain_features(arr, fs).items():
                features[f"{name}_{k}"] = v

    # cross-channel: 3-phase current imbalance is a classic electrical-fault indicator
    currents = [v for k, v in channels.items() if k.startswith("current")]
    if len(currents) == 3:
        rms_vals = [np.sqrt(np.mean(c**2)) for c in currents]
        features["current_imbalance_pct"] = float(
            (max(rms_vals) - min(rms_vals)) / (np.mean(rms_vals) + 1e-9) * 100
        )
    return features
