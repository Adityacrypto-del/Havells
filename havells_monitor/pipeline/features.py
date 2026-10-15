"""Versioned window-level feature extraction (Module 1.6 / 1.7).

``extract_window_features`` is the ONE function used by offline dataset building, the
online stream processor and model inference, so training and serving cannot drift.
It reuses ``processing.feature_extraction.extract_features`` (the generator's edge
feature set) and adds statistical, spectral, band-energy, current, temperature, voltage
and context features.

Not features (never model inputs): motor_id, run_id, scenario_id, labels, seeds and the
simulator's load setting (load_level is not observable on a real device and would reveal
the overload label). Frequency features whose frequency exceeds 0.9 x Nyquist, or that need
more cycles than the window holds, are NaN by design (policy: "unsupported -> NaN").
"""
from __future__ import annotations

import math
from typing import Any, Mapping

import numpy as np

from ..processing.feature_extraction import FEATURE_COLUMNS as EDGE_FEATURES
from ..processing.feature_extraction import extract_features
from ..schema import VIBRATION_SIGNALS, OperatingMode, assert_no_ground_truth

FEATURE_VERSION = "fx-2.0.0"
MODES = [m.value for m in OperatingMode]
BANDS_HZ = ((10.0, 250.0), (250.0, 600.0), (600.0, 1000.0), (1000.0, 1600.0))
NOMINAL_VDC = 318.0     # assumption (config/safety_rules.yaml)

# quality metadata produced by the edge extractor: kept in the record, excluded from model inputs
QUALITY_ONLY = ("missing_fraction_fast", "missing_fraction_slow")


def _band_power(x: np.ndarray, fs: float) -> tuple[np.ndarray, np.ndarray]:
    n = len(x)
    w = np.hanning(n)
    X = np.fft.rfft((x - x.mean()) * w)
    p = (np.abs(X) ** 2) / (np.sum(w ** 2) * n) * 2.0
    return np.fft.rfftfreq(n, 1.0 / fs), p


def _fill(x: np.ndarray) -> np.ndarray | None:
    ok = np.isfinite(x)
    if len(x) < 32 or ok.mean() < 0.8:
        return None
    if ok.all():
        return x
    idx = np.arange(len(x))
    return np.interp(idx, idx[ok], x[ok])


def _stats(prefix: str, x: np.ndarray, fs: float, out: dict[str, float]) -> None:
    xf = _fill(x)
    for k in ("std", "ptp", "var", "spec_centroid_hz", "spec_energy", *[f"band{i}_energy" for i in range(len(BANDS_HZ))]):
        out[f"{prefix}_{k}"] = math.nan
    if xf is None:
        return
    out[f"{prefix}_std"] = float(np.std(xf))
    out[f"{prefix}_ptp"] = float(np.ptp(xf))
    out[f"{prefix}_var"] = float(np.var(xf))
    fr, p = _band_power(xf, fs)
    tot = float(p.sum())
    out[f"{prefix}_spec_energy"] = tot
    out[f"{prefix}_spec_centroid_hz"] = float((fr * p).sum() / tot) if tot > 0 else math.nan
    nyq = fs / 2
    for i, (lo, hi) in enumerate(BANDS_HZ):
        if lo >= nyq:
            continue
        m = (fr >= lo) & (fr < min(hi, nyq))
        out[f"{prefix}_band{i}_energy"] = float(p[m].sum())


def extract_window_features(slow: Mapping[str, Any], fast: Mapping[str, Any], *, fast_rate_hz: float,
                            slow_rate_hz: float, pole_pairs: int = 2, blade_count: int = 4,
                            bpfo_order: float = 3.05, operating_mode: str | None = None) -> dict[str, float]:
    assert_no_ground_truth(list(slow.keys()) + list(fast.keys()))
    f = dict(extract_features(slow, fast, fast_rate_hz=fast_rate_hz, pole_pairs=pole_pairs,
                              blade_count=blade_count, bpfo_order=bpfo_order))
    fs = float(fast_rate_hz)
    nyq = fs / 2
    # rotation features only where the sampling supports them
    rpm = f.get("rpm_mean", math.nan)
    f1 = rpm / 60.0 if math.isfinite(rpm) else math.nan
    dur = len(fast.get("t_s", [])) / fs if len(fast.get("t_s", [])) else 0.0
    for name, order in (("vib_1x_g", 1), ("vib_2x_g", 2), ("vib_3x_g", 3), ("vib_blade_pass_g", blade_count)):
        if not math.isfinite(f1) or f1 <= 0 or order * f1 >= 0.9 * nyq or dur * f1 < 5:
            f[name] = math.nan
    if not math.isfinite(f1) or bpfo_order * f1 >= 0.9 * nyq:
        f["vib_env_bpfo_g"] = math.nan
    if not math.isfinite(f1) or pole_pairs * f1 * 1.05 >= 0.9 * nyq:
        f["iph_fundamental_a"] = math.nan
        f["iph_sideband_ratio"] = math.nan

    for ax, sig in zip(("x", "y", "z"), VIBRATION_SIGNALS):
        _stats(f"vib_{ax}", np.asarray(fast.get(sig, []), dtype=float), fs, f)
    ip = np.asarray(fast.get("phase_current_a", []), dtype=float)
    _stats("iph", ip, fs, f)
    ipf = _fill(ip)
    f["iph_rate_max_a_s"] = float(np.max(np.abs(np.diff(ipf))) * fs) if ipf is not None else math.nan

    g = lambda k: np.asarray(slow.get(k, []), dtype=float)  # noqa: E731
    fin = lambda a: a[np.isfinite(a)]  # noqa: E731
    tw = fin(g("winding_temp_c"))
    f["winding_temp_max_c"] = float(tw.max()) if len(tw) else math.nan
    f["winding_temp_delta_c"] = float(tw[-1] - tw[0]) if len(tw) >= 2 else math.nan
    vdc = fin(g("dc_bus_voltage_v"))
    f["vdc_max_v"] = float(vdc.max()) if len(vdc) else math.nan
    f["vdc_sag_v"] = float(max(0.0, NOMINAL_VDC - vdc.min())) if len(vdc) else math.nan
    f["vdc_ripple_v"] = float(np.ptp(vdc)) if len(vdc) else math.nan       # 10 ms averages: low-frequency ripple only
    mv = fin(g("mains_voltage_v"))
    f["mains_v_min"] = float(mv.min()) if len(mv) else math.nan
    f["mains_v_max"] = float(mv.max()) if len(mv) else math.nan
    rpm_s = fin(g("rpm"))
    f["rpm_max"] = float(rpm_s.max()) if len(rpm_s) else math.nan

    modes = list(slow.get("operating_mode", []))
    mode = operating_mode or (max(set(modes), key=modes.count) if modes else None)
    for m in MODES:
        f[f"mode_{m}"] = 1.0 if mode == m else 0.0
    return {k: (float(v) if v is not None else math.nan) for k, v in f.items()}


# ----------------------------------------------------------------- schema
_DEF = {
    "rms": ("AC RMS (mean removed)", "g"), "peak": ("max |x - mean|", "g"), "crest": ("peak / RMS", "-"),
    "kurtosis": ("4th standardised moment (normal = 3)", "-"), "skew": ("3rd standardised moment", "-"),
    "std": ("standard deviation", None), "ptp": ("peak-to-peak", None), "var": ("variance", None),
    "spec_centroid_hz": ("power-weighted mean frequency (Hann FFT)", "Hz"), "spec_energy": ("total AC power (Hann FFT)", None),
}


def feature_schema() -> list[dict[str, Any]]:
    """Machine-readable feature schema (name, definition, unit, source, sampling, missing policy)."""
    sample = extract_window_features(
        {"t_s": np.arange(1, 101) / 100, "rpm": np.full(100, 18000.0), "operating_phase": ["steady"] * 100},
        {"t_s": np.arange(1, 3201) / 3200, **{c: np.sin(np.arange(3200)) for c in ("vibration_x_g", "vibration_y_g", "vibration_z_g", "phase_current_a")}},
        fast_rate_hz=3200, slow_rate_hz=100, operating_mode="wet_grinding")
    out = []
    for name in sorted(sample):
        unit, src, defin, samp = None, None, name, "any"
        policy = "median_impute (training medians)"
        if name.startswith("vib_"):
            src = "vibration_x/y/z_g (3200 Hz)"
            unit = "g"
            samp = "fast waveform"
            last = name.split("_", 2)[-1]
            for k, (d, u) in _DEF.items():
                if name.endswith(k):
                    defin, unit = d, (u or ("g^2" if k in ("var", "spec_energy") else "g"))
            if any(t in name for t in ("_1x", "_2x", "_3x", "blade_pass", "env_bpfo")):
                samp = "k x rotation frequency < 0.9 x Nyquist and >= 5 cycles in the window"
                policy = "NaN when unsupported, then median_impute"
                defin = f"spectral amplitude around the {last.replace('_g','')} rotation order (radial axes)"
            if "band" in name:
                defin, unit = "power in band " + str(BANDS_HZ[int(name.split("band")[1][0])]) + " Hz", "g^2"
            if name == "vib_hf_residual_g":
                defin = "energy 1050-1500 Hz excluding rotation harmonics"
            if name == "vib_axis_corr_max":
                defin, unit = "max over 0.1 s sub-windows of the min pairwise axis correlation", "-"
        elif name.startswith("iph"):
            src, unit, samp = "phase_current_a (3200 Hz)", "A", "fast waveform"
        elif name.startswith(("rpm", "target_rpm")):
            src, unit = "rpm / target_rpm (100 Hz)", "rpm"
        elif name.startswith(("i_rms",)):
            src, unit = "phase_current_rms_a (100 Hz)", "A"
        elif name.startswith("i_dc"):
            src, unit = "dc_bus_current_a (100 Hz)", "A"
        elif name.startswith(("vdc", "input_power")):
            src, unit = "dc_bus_voltage_v (100 Hz)", "V" if name.startswith("vdc") else "W"
        elif name.startswith("mains"):
            src, unit = "mains_voltage_v / mains_current_a (100 Hz)", "V" if "_v" in name else "A"
        elif "temp" in name:
            src, unit = "winding/controller NTC (10 Hz held)", "degC" if "slope" not in name else "degC/min"
        elif name.startswith("mode_"):
            src, unit, defin, policy = "operating_mode (context)", "-", f"one-hot jar mode = {name[5:]}", "0/1, never missing"
        elif name in ("run_time_s", "running_fraction"):
            src, unit = "controller context", "s" if name == "run_time_s" else "-"
        out.append({"name": name, "definition": defin, "unit": unit, "source": src, "sampling": samp,
                    "missing_policy": policy, "model_input": name not in QUALITY_ONLY,
                    "feature_version": FEATURE_VERSION})
    return out


def model_feature_names() -> list[str]:
    return [s["name"] for s in feature_schema() if s["model_input"]]


__all__ = ["FEATURE_VERSION", "extract_window_features", "feature_schema", "model_feature_names", "EDGE_FEATURES", "MODES"]
