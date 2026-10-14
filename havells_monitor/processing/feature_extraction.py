"""Window-level feature extraction (README section 5.1).

Inputs are MEASUREMENTS only: slow readings and fast waveforms for one window,
plus static, known configuration such as pole pairs and assumed bearing geometry.
Ground-truth columns are rejected. Missing samples are tolerated: features that
cannot be computed become NaN instead of raising.
"""
from __future__ import annotations

import math
from typing import Any, Mapping

import numpy as np

from ..schema import VIBRATION_SIGNALS, assert_no_ground_truth

RUNNING_PHASES = {"startup", "steady", "speed_change"}

VIB_AXIS_FEATURES = ("rms", "peak", "crest", "kurtosis", "skew")
FEATURE_COLUMNS: tuple[str, ...] = (
    *(f"vib_{ax}_{f}" for ax in ("x", "y", "z") for f in VIB_AXIS_FEATURES),
    "vib_overall_rms_g", "vib_1x_g", "vib_2x_g", "vib_3x_g", "vib_blade_pass_g", "vib_hf_residual_g",
    "vib_env_bpfo_g", "vib_axis_corr_max",
    "iph_rms_a", "iph_peak_a", "iph_crest", "iph_fundamental_a", "iph_sideband_ratio", "iph_hf_noise_a",
    "rpm_mean", "rpm_std", "rpm_min", "target_rpm_mean", "rpm_deviation_frac", "rpm_drop_rate_rpm_s",
    "i_rms_mean_a", "i_rms_max_a", "i_rms_rise_rate_a_s", "i_dc_mean_a", "i_dc_max_a",
    "vdc_mean_v", "vdc_min_v", "vdc_std_v", "mains_v_mean", "mains_i_mean_a", "input_power_w",
    "winding_temp_c", "winding_temp_slope_c_min", "controller_temp_c", "controller_temp_slope_c_min",
    "run_time_s", "running_fraction",
    "missing_fraction_fast", "missing_fraction_slow",
)


def _fill_nan(x: np.ndarray, max_missing: float = 0.2) -> np.ndarray | None:
    ok = np.isfinite(x)
    if ok.all():
        return x
    if ok.mean() < 1 - max_missing or ok.sum() < 4:
        return None
    idx = np.arange(len(x))
    return np.interp(idx, idx[ok], x[ok])


def _moments(x: np.ndarray) -> dict[str, float]:
    x = x[np.isfinite(x)]
    if len(x) < 8:
        return {k: math.nan for k in VIB_AXIS_FEATURES}
    ac = x - x.mean()
    rms = float(np.sqrt(np.mean(ac ** 2)))
    peak = float(np.max(np.abs(ac)))
    if rms < 1e-12:
        return {"rms": rms, "peak": peak, "crest": math.nan, "kurtosis": math.nan, "skew": math.nan}
    return {"rms": rms, "peak": peak, "crest": peak / rms,
            "kurtosis": float(np.mean(ac ** 4) / rms ** 4), "skew": float(np.mean(ac ** 3) / rms ** 3)}


def _band_rms(spec_pow: np.ndarray, freqs: np.ndarray, f0: float, rel: float = 0.04, min_hz: float = 6.0) -> float:
    if not (f0 > 0) or f0 >= freqs[-1]:
        return math.nan
    half = max(rel * f0, min_hz)
    m = (freqs >= f0 - half) & (freqs <= f0 + half)
    return float(np.sqrt(spec_pow[m].sum())) if m.any() else math.nan


def _power_spectrum(x: np.ndarray, fs: float) -> tuple[np.ndarray, np.ndarray]:
    """One-sided power spectrum scaled so that sum over a band = mean-square of that band."""
    n = len(x)
    w = np.hanning(n)
    X = np.fft.rfft((x - x.mean()) * w)
    p = (np.abs(X) ** 2) / (np.sum(w ** 2) * n) * 2.0
    p[0] /= 2.0
    return np.fft.rfftfreq(n, 1.0 / fs), p


def _slope_per_min(t: np.ndarray, y: np.ndarray) -> float:
    ok = np.isfinite(y)
    if ok.sum() < 3 or np.ptp(t[ok]) <= 0:
        return math.nan
    return float(np.polyfit(t[ok], y[ok], 1)[0] * 60.0)


def _nanstat(fn, x: np.ndarray) -> float:
    x = x[np.isfinite(x)] if len(x) else x
    return float(fn(x)) if len(x) else math.nan


def extract_features(slow: Mapping[str, Any], fast: Mapping[str, Any], *, fast_rate_hz: float,
                     pole_pairs: int = 2, blade_count: int = 4, bpfo_order: float = 3.05,
                     bearing_band_hz: tuple[float, float] = (1050.0, 1500.0)) -> dict[str, float]:
    assert_no_ground_truth(list(slow.keys()) + list(fast.keys()))
    f: dict[str, float] = {}
    fs = float(fast_rate_hz)

    rpm = np.asarray(slow.get("rpm", []), dtype=float)
    rpm_mean = _nanstat(np.mean, rpm)
    f1 = rpm_mean / 60.0 if math.isfinite(rpm_mean) else math.nan

    # ---------------------------------------------------------------- vibration
    filled = {}
    n_fast = 0
    n_missing_fast = 0
    for ax, sig in zip(("x", "y", "z"), VIBRATION_SIGNALS):
        x = np.asarray(fast.get(sig, []), dtype=float)
        n_fast += len(x)
        n_missing_fast += int((~np.isfinite(x)).sum())
        for k, v in _moments(x).items():
            f[f"vib_{ax}_{k}"] = v
        filled[ax] = _fill_nan(x) if len(x) >= 16 else None
    rms_axes = [f[f"vib_{a}_rms"] for a in ("x", "y", "z")]
    f["vib_overall_rms_g"] = float(np.sqrt(np.nansum(np.square(rms_axes)))) if np.isfinite(rms_axes).any() else math.nan

    # spectral features on the radial axes (x, y)
    spectra = {}
    for ax in ("x", "y", "z"):
        if filled[ax] is not None:
            spectra[ax] = _power_spectrum(filled[ax], fs)
    for name, order in (("vib_1x_g", 1), ("vib_2x_g", 2), ("vib_3x_g", 3), ("vib_blade_pass_g", blade_count)):
        vals = [_band_rms(spectra[a][1], spectra[a][0], order * f1) for a in ("x", "y") if a in spectra]
        f[name] = float(np.sqrt(np.nansum(np.square(vals)))) if vals and np.isfinite(vals).any() else math.nan
    # high-frequency residual: energy in the bearing band excluding rotation harmonics
    hf = []
    for a in ("x", "y"):
        if a not in spectra:
            continue
        fr, p = spectra[a]
        m = (fr >= bearing_band_hz[0]) & (fr <= min(bearing_band_hz[1], fs / 2))
        if math.isfinite(f1) and f1 > 0:
            for k in range(1, 9):
                m &= np.abs(fr - k * f1) > max(0.04 * k * f1, 8.0)
        hf.append(p[m].sum())
    f["vib_hf_residual_g"] = float(np.sqrt(np.sum(hf))) if hf else math.nan
    # envelope spectrum at the assumed outer-race order (bearing-impact periodicity)
    f["vib_env_bpfo_g"] = math.nan
    if "x" in spectra and math.isfinite(f1) and f1 > 1.0:
        x = filled["x"]
        X = np.fft.rfft(x - x.mean())
        fr = np.fft.rfftfreq(len(x), 1.0 / fs)
        X[(fr < bearing_band_hz[0]) | (fr > bearing_band_hz[1])] = 0.0
        band = np.fft.irfft(X, n=len(x))
        # analytic-signal envelope via FFT-based Hilbert transform
        B = np.fft.fft(band)
        h = np.zeros(len(band))
        h[0] = 1
        h[1:(len(band) + 1) // 2] = 2
        if len(band) % 2 == 0:
            h[len(band) // 2] = 1
        env = np.abs(np.fft.ifft(B * h))
        efr, ep = _power_spectrum(env, fs)
        f["vib_env_bpfo_g"] = _band_rms(ep, efr, bpfo_order * f1, rel=0.03)
    # cross-axis correlation in 0.1 s sub-windows (EMI shows up as identical bursts on all axes)
    cmax = math.nan
    if all(filled[a] is not None for a in ("x", "y", "z")):
        sub = max(int(0.1 * fs), 16)
        vals = []
        X3 = np.stack([filled[a] - filled[a].mean() for a in ("x", "y", "z")])
        for s0 in range(0, X3.shape[1] - sub + 1, sub):
            seg = X3[:, s0:s0 + sub]
            sd = seg.std(axis=1)
            if (sd < 1e-9).any():
                continue
            c = np.corrcoef(seg)
            vals.append(min(c[0, 1], c[0, 2], c[1, 2]))
        cmax = float(max(vals)) if vals else math.nan
    f["vib_axis_corr_max"] = cmax

    # ------------------------------------------------------------ phase current
    ip = np.asarray(fast.get("phase_current_a", []), dtype=float)
    n_fast += len(ip)
    n_missing_fast += int((~np.isfinite(ip)).sum())
    ipf = _fill_nan(ip) if len(ip) >= 16 else None
    if ipf is not None:
        rms = float(np.sqrt(np.mean(ipf ** 2)))
        peak = float(np.max(np.abs(ipf)))
        f.update(iph_rms_a=rms, iph_peak_a=peak, iph_crest=peak / rms if rms > 1e-9 else math.nan)
        fr, p = _power_spectrum(ipf, fs)
        fe = pole_pairs * f1
        fund = _band_rms(p, fr, fe, rel=0.03)
        side = np.nansum([_band_rms(p, fr, fe - f1, rel=0.02), _band_rms(p, fr, fe + f1, rel=0.02)])
        f["iph_fundamental_a"] = fund
        f["iph_sideband_ratio"] = float(side / fund) if math.isfinite(fund) and fund > 0.05 else math.nan
        lo = max(1.25 * fe, 200.0) if math.isfinite(fe) else 200.0
        f["iph_hf_noise_a"] = float(np.sqrt(p[fr >= lo].sum())) if lo < fs / 2 else math.nan
    else:
        for k in ("iph_rms_a", "iph_peak_a", "iph_crest", "iph_fundamental_a", "iph_sideband_ratio", "iph_hf_noise_a"):
            f[k] = math.nan

    # ------------------------------------------------------------ slow signals
    ts = np.asarray(slow.get("t_s", []), dtype=float)
    g = lambda k: np.asarray(slow.get(k, []), dtype=float)  # noqa: E731
    tgt = g("target_rpm")
    f["rpm_mean"] = rpm_mean
    f["rpm_std"] = _nanstat(np.std, rpm)
    f["rpm_min"] = _nanstat(np.min, rpm)
    f["target_rpm_mean"] = _nanstat(np.mean, tgt)
    f["rpm_deviation_frac"] = (float((f["target_rpm_mean"] - rpm_mean) / f["target_rpm_mean"])
                               if math.isfinite(f["target_rpm_mean"]) and f["target_rpm_mean"] > 1000 else 0.0)
    ok = np.isfinite(rpm)
    f["rpm_drop_rate_rpm_s"] = (float(max(0.0, -np.min(np.diff(rpm[ok]) / np.diff(ts[ok]))))
                                if ok.sum() >= 3 and np.all(np.diff(ts[ok]) > 0) else math.nan)
    irms, idc = g("phase_current_rms_a"), g("dc_bus_current_a")
    f["i_rms_mean_a"], f["i_rms_max_a"] = _nanstat(np.mean, irms), _nanstat(np.max, irms)
    ok = np.isfinite(irms)
    f["i_rms_rise_rate_a_s"] = (float(max(0.0, np.max(np.diff(irms[ok]) / np.diff(ts[ok]))))
                                if ok.sum() >= 3 and np.all(np.diff(ts[ok]) > 0) else math.nan)
    f["i_dc_mean_a"], f["i_dc_max_a"] = _nanstat(np.mean, idc), _nanstat(np.max, idc)
    vdc = g("dc_bus_voltage_v")
    f["vdc_mean_v"], f["vdc_min_v"], f["vdc_std_v"] = _nanstat(np.mean, vdc), _nanstat(np.min, vdc), _nanstat(np.std, vdc)
    f["mains_v_mean"], f["mains_i_mean_a"] = _nanstat(np.mean, g("mains_voltage_v")), _nanstat(np.mean, g("mains_current_a"))
    f["input_power_w"] = f["vdc_mean_v"] * f["i_dc_mean_a"] if math.isfinite(f["vdc_mean_v"] * f["i_dc_mean_a"]) else math.nan
    tw, tc = g("winding_temp_c"), g("controller_temp_c")
    f["winding_temp_c"], f["controller_temp_c"] = _nanstat(np.mean, tw), _nanstat(np.mean, tc)
    f["winding_temp_slope_c_min"] = _slope_per_min(ts, tw) if len(ts) == len(tw) else math.nan
    f["controller_temp_slope_c_min"] = _slope_per_min(ts, tc) if len(ts) == len(tc) else math.nan
    rt = g("run_time_s")
    f["run_time_s"] = float(rt[-1]) if len(rt) else math.nan
    phases = list(slow.get("operating_phase", []))
    f["running_fraction"] = (sum(p in RUNNING_PHASES for p in phases) / len(phases)) if phases else math.nan

    n_slow_vals = sum(len(g(k)) for k in ("rpm", "phase_current_rms_a", "dc_bus_current_a", "winding_temp_c"))
    n_slow_nan = sum(int((~np.isfinite(g(k))).sum()) for k in ("rpm", "phase_current_rms_a", "dc_bus_current_a", "winding_temp_c"))
    f["missing_fraction_fast"] = n_missing_fast / n_fast if n_fast else 1.0
    f["missing_fraction_slow"] = n_slow_nan / n_slow_vals if n_slow_vals else 1.0
    return {k: (float(f[k]) if f.get(k) is not None else math.nan) for k in FEATURE_COLUMNS}
