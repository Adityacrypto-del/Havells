"""Sensor-health / data-quality checks (README section 4). Run BEFORE any model.

A bad sensor must raise a sensor/data fault, never a motor fault. The same
``DataQualityMonitor`` is used by the real-time simulator (edge side), by the
offline dataset feature builder and - in reduced form - by the ingestion backend.

Checks per channel: missing samples, timestamp gaps, flat-line/stuck (stateful
across windows), disconnection, clipping/saturation, common-mode noise bursts,
rate-of-change spikes, range, and cross-sensor plausibility.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Mapping

import numpy as np

from ..config import SensorProfile
from ..schema import FAST_SIGNALS, SLOW_SIGNALS, VIBRATION_SIGNALS, DataQuality, SensorState

RUNNING_PHASES = {"startup", "steady", "speed_change"}

# Label precedence when several issues are present in one window.
PRECEDENCE = [
    DataQuality.SENSOR_DISCONNECT, DataQuality.TIMESTAMP_GAP, DataQuality.CLIPPING, DataQuality.STUCK_SENSOR,
    DataQuality.NOISE_BURST, DataQuality.MISSING_SAMPLES, DataQuality.OUT_OF_RANGE, DataQuality.IMPLAUSIBLE,
]

DEFAULT_SETTINGS: dict[str, Any] = {
    "stuck_s": {"fast": 0.15, "slow": 1.0, "winding_temp_c": 2.5, "controller_temp_c": 2.5},
    "stuck_ignore": ["target_rpm"],
    "clip_min_fraction": 0.01,
    "clip_min_count": 4,
    "clip_min_ptp_res": 50,                 # waveform must span >= 50 LSB to judge a few flat tops
    "clip_pinned_fraction": 0.2,            # ... or >= 20% of samples pinned at the extreme
    "clip_pinned_ptp_res": 10,              # ... of a waveform spanning >= 10 LSB (above the noise at rest)
    "missing_failed_fraction": 0.5,
    "emi_corr": 0.8,
    "emi_amp_ratio": 0.6,
    "emi_min_rms_g": 0.3,
    "current_hf_noise_a": 0.25,
    "slow_noise_diff": {"dc_bus_current_a": 0.6, "phase_current_rms_a": 0.6},
    "max_step": {"winding_temp_c": 5.0, "controller_temp_c": 5.0},     # degC between successive readings
    "running_rpm": 1000.0,
    "idle_vibration_floor_g": 0.01,
    "running_min_current_a": 0.05,
    "pole_pairs": 2,
}


@dataclass
class _Run:
    last_value: float = math.nan
    run_start: float = math.nan
    last_t: float = -math.inf


@dataclass
class DataQualityMonitor:
    sensors: SensorProfile
    settings: dict[str, Any] = field(default_factory=lambda: dict(DEFAULT_SETTINGS))
    _runs: dict[str, _Run] = field(default_factory=dict)

    def reset(self) -> None:
        self._runs.clear()

    # ------------------------------------------------------------------ helpers
    def _stuck_limit(self, ch: str) -> float:
        s = self.settings["stuck_s"]
        return s.get(ch, s["fast"] if ch in FAST_SIGNALS else s["slow"])

    def _longest_constant_run(self, ch: str, t: np.ndarray, x: np.ndarray, active: np.ndarray) -> float:
        """Longest run of identical readings while the motor is running (state carried across windows).
        Samples taken while not running break the run, so 'rpm = 0 while off' never counts."""
        st = self._runs.setdefault(ch, _Run())
        new = t > st.last_t
        tt, xx, aa = t[new], x[new], active[new]
        if not len(tt):
            return 0.0
        prev = np.concatenate([[st.last_value], xx[:-1]])
        prev_active = np.concatenate([[True], aa[:-1]])
        same = (xx == prev) & np.isfinite(xx) & aa & prev_active
        if math.isnan(st.run_start):
            st.run_start = tt[0]
        longest = 0.0
        run_start = st.run_start
        for i in np.nonzero(~same)[0]:
            if i > 0:
                longest = max(longest, tt[i - 1] - run_start)
            run_start = tt[i]
        longest = max(longest, tt[-1] - run_start)
        st.run_start, st.last_value, st.last_t = run_start, float(xx[-1]), float(tt[-1])
        return float(longest)

    # -------------------------------------------------------------------- check
    def check(self, slow: Mapping[str, Any], fast: Mapping[str, Any],
              window: tuple[float, float] | None = None) -> dict[str, Any]:
        """Return a QualityReport-shaped dict for one window of measurements."""
        S = self.settings
        issues: dict[str, set[DataQuality]] = {ch: set() for ch in FAST_SIGNALS + SLOW_SIGNALS}
        failed: set[str] = set()
        notes: list[str] = []

        t_slow = np.asarray(slow.get("t_s", []), dtype=float)
        t_fast = np.asarray(fast.get("t_s", []), dtype=float)
        phases = list(slow.get("operating_phase", []))
        running = bool(phases) and (sum(p in RUNNING_PHASES for p in phases) / len(phases)) > 0.5
        rpm = np.asarray(slow.get("rpm", []), dtype=float)
        rpm_med = float(np.nanmedian(rpm)) if np.isfinite(rpm).any() else math.nan
        spinning = running and math.isfinite(rpm_med) and rpm_med > S["running_rpm"]

        # timestamp gaps (whole group affected)
        for group, tt, rate in (("fast", t_fast, self.sensors.fast_rate_hz), ("slow", t_slow, self.sensors.slow_rate_hz)):
            gap = False
            if len(tt) >= 2:
                gap = bool(np.max(np.diff(tt)) > 1.5 / rate)
            if window is not None:
                exp_first = window[0] + 1.0 / rate
                if not len(tt) or tt[0] - exp_first > 1.5 / rate or window[1] - tt[-1] > 1.5 / rate:
                    gap = True
            if gap:
                chans = FAST_SIGNALS if group == "fast" else SLOW_SIGNALS
                for ch in chans:
                    issues[ch].add(DataQuality.TIMESTAMP_GAP)
                notes.append(f"timestamp gap in {group} stream")

        for ch in FAST_SIGNALS + SLOW_SIGNALS:
            data, tt = (fast, t_fast) if ch in FAST_SIGNALS else (slow, t_slow)
            if ch not in data:
                continue
            x = np.asarray(data[ch], dtype=float)
            if not len(x):
                continue
            spec = self.sensors.signals[ch]
            lo, hi = spec.range
            finite = np.isfinite(x)
            miss = 1.0 - finite.mean()
            if miss > 0:
                issues[ch].add(DataQuality.MISSING_SAMPLES)
                if miss >= S["missing_failed_fraction"]:
                    failed.add(ch)
            xf = x[finite]
            if not len(xf):
                continue
            res = max(spec.resolution, 1e-9)
            # range (values beyond the physical limits cannot come from a healthy ADC)
            if (xf < lo - res).any() or (xf > hi + res).any():
                issues[ch].add(DataQuality.OUT_OF_RANGE)
            # disconnection signatures
            if ch in ("winding_temp_c", "controller_temp_c") and (np.abs(xf - lo) <= res / 2).mean() > 0.5:
                issues[ch].add(DataQuality.SENSOR_DISCONNECT)
                failed.add(ch)
            if ch in VIBRATION_SIGNALS and (np.abs(xf) <= res / 2).mean() > 0.9:
                # a live MEMS axis is never exactly 0 g (noise; gravity on Z)
                issues[ch].add(DataQuality.SENSOR_DISCONNECT)
                failed.add(ch)
            if ch == "phase_current_a" and spinning and (np.abs(xf) <= res / 2).mean() > 0.9:
                issues[ch].add(DataQuality.SENSOR_DISCONNECT)
                failed.add(ch)
            # clipping / saturation
            if ch in FAST_SIGNALS:
                # flat tops: consecutive samples sitting exactly at the window extreme of a
                # waveform that has real dynamic range
                # (a) a few flat tops on a large waveform, or (b) a large share of samples pinned at
                # the extreme of a smaller one (e.g. the gravity axis sitting on a reduced range limit)
                ptp = np.ptp(xf) if len(xf) else 0.0
                if len(xf) >= 50 and ptp > S["clip_pinned_ptp_res"] * res:
                    need = max(S["clip_min_count"], S["clip_min_fraction"] * len(xf))
                    for ext in (xf.max(), xf.min()):
                        at = np.abs(xf - ext) <= res / 2
                        flat = int((at[1:] & at[:-1]).sum())
                        big = ptp > S["clip_min_ptp_res"] * res and flat + 1 >= need and flat > 0
                        pinned = (flat + 1) / len(xf) >= S["clip_pinned_fraction"]
                        if big or pinned:
                            issues[ch].add(DataQuality.CLIPPING)
                            break
            else:
                # slow channels: saturated at the end of the measurement range
                sat_hi = (xf >= hi - res / 2).sum()
                sat_lo = (xf <= lo + res / 2).sum() if lo < 0 else 0
                if max(sat_hi, sat_lo) >= S["clip_min_count"]:
                    issues[ch].add(DataQuality.CLIPPING)
            # flat-line / stuck while running (stateful across windows)
            if ch not in S["stuck_ignore"]:
                if ch in FAST_SIGNALS or len(phases) != len(x):
                    active = np.full(len(x), running)
                else:
                    active = np.array([p in RUNNING_PHASES for p in phases])
                longest = self._longest_constant_run(ch, tt, x, active)
                if running and longest >= self._stuck_limit(ch) and DataQuality.SENSOR_DISCONNECT not in issues[ch] \
                        and DataQuality.CLIPPING not in issues[ch]:
                    grav = spec.gravity_g
                    if grav and len(xf) and 0.05 < abs(float(xf[-1])) < 0.9 * grav:
                        # gravity axis pinned below 1 g: saturation of a reduced range, not a frozen sensor
                        issues[ch].add(DataQuality.CLIPPING)
                    else:
                        issues[ch].add(DataQuality.STUCK_SENSOR)
                        failed.add(ch)
            # rate-of-change spikes: largest jump between successive readings
            if ch in S["max_step"] and len(xf) >= 2:
                if np.max(np.abs(np.diff(xf))) > S["max_step"][ch]:
                    issues[ch].add(DataQuality.IMPLAUSIBLE)
            # slow-channel noise bursts (successive-difference noise estimate)
            if ch in S["slow_noise_diff"] and len(xf) >= 6:
                if float(np.median(np.abs(np.diff(xf)))) > S["slow_noise_diff"][ch]:
                    issues[ch].add(DataQuality.NOISE_BURST)

        # common-mode (EMI) burst on the accelerometer: equal, correlated bursts on all axes
        vib = [np.asarray(fast.get(a, []), dtype=float) for a in VIBRATION_SIGNALS]
        if all(len(v) >= 64 for v in vib) and all(np.isfinite(v).mean() > 0.8 for v in vib):
            X = np.stack([np.where(np.isfinite(v), v, np.nanmean(v)) for v in vib])
            X = X - X.mean(axis=1, keepdims=True)
            sub = max(int(0.1 * self.sensors.fast_rate_hz), 32)
            for s0 in range(0, X.shape[1] - sub + 1, sub // 2):
                seg = X[:, s0:s0 + sub]
                sd = seg.std(axis=1)
                if (sd < 1e-9).any():
                    continue
                c = np.corrcoef(seg)
                if (min(c[0, 1], c[0, 2], c[1, 2]) > S["emi_corr"] and sd.min() / sd.max() > S["emi_amp_ratio"]
                        and sd.max() > S["emi_min_rms_g"]):
                    for a in VIBRATION_SIGNALS:
                        issues[a].add(DataQuality.NOISE_BURST)
                    notes.append("common-mode burst on all accelerometer axes (EMI signature)")
                    break
        # broadband noise on the phase current above the electrical fundamental
        ip = np.asarray(fast.get("phase_current_a", []), dtype=float)
        if len(ip) >= 64 and np.isfinite(ip).mean() > 0.8:
            ipf = np.where(np.isfinite(ip), ip, 0.0)
            fs = self.sensors.fast_rate_hz
            sub = max(int(0.1 * fs), 64)
            rpm_max = float(np.nanmax(rpm)) if np.isfinite(rpm).any() else 0.0
            fe = S["pole_pairs"] * rpm_max / 60.0
            lo_hz = max(1.25 * fe, 200.0)
            for s0 in range(0, len(ipf) - sub + 1, sub // 2):
                seg = ipf[s0:s0 + sub] - ipf[s0:s0 + sub].mean()
                spec = np.abs(np.fft.rfft(seg * np.hanning(sub))) ** 2
                fr = np.fft.rfftfreq(sub, 1.0 / fs)
                hf = math.sqrt(spec[fr >= lo_hz].sum() * 2.0 / (np.sum(np.hanning(sub) ** 2) * sub)) if lo_hz < fs / 2 else 0.0
                if hf > S["current_hf_noise_a"]:
                    issues["phase_current_a"].add(DataQuality.NOISE_BURST)
                    break

        # cross-sensor plausibility (README 4.2)
        if spinning:
            vr = [np.nanstd(v) for v in vib if len(v) and np.isfinite(v).any()]
            if vr and max(vr) < S["idle_vibration_floor_g"]:
                for a in VIBRATION_SIGNALS:
                    issues[a].add(DataQuality.IMPLAUSIBLE)
                notes.append("motor spinning but accelerometer below idle floor")
            irms = np.asarray(slow.get("phase_current_rms_a", []), dtype=float)
            if len(irms) and np.isfinite(irms).any() and np.nanmax(irms) < S["running_min_current_a"]:
                issues["phase_current_rms_a"].add(DataQuality.IMPLAUSIBLE)
                notes.append("motor spinning but phase current ~0")

        channels: dict[str, dict[str, Any]] = {}
        for ch, iss in issues.items():
            if ch in failed:
                state, score = SensorState.FAILED, 0.0
            elif iss:
                state, score = SensorState.DEGRADED, 0.5
            else:
                state, score = SensorState.OK, 1.0
            channels[ch] = {"state": state.value, "score": score, "issues": sorted(i.value for i in iss)}
        present = set().union(*issues.values())
        label = next((q for q in PRECEDENCE if q in present), DataQuality.VALID)
        return {"label": label.value, "channels": channels, "issues": notes}


def check_stream_readings(readings: list[Mapping[str, Any]], sensors: SensorProfile | None,
                          expected_rate_hz: float | None) -> list[str]:
    """Light backend-side checks on decimated streamed readings (range, missing, gaps)."""
    problems: list[str] = []
    for r in readings:
        for ch in SLOW_SIGNALS:
            v = r.get(ch)
            if v is None:
                problems.append(f"missing:{ch}")
            elif sensors is not None and ch in sensors.signals:
                lo, hi = sensors.signals[ch].range
                if not (lo <= v <= hi):
                    problems.append(f"out_of_range:{ch}")
    if expected_rate_hz and len(readings) >= 2:
        ts = [r["timestamp"].timestamp() if hasattr(r["timestamp"], "timestamp") else float(r["timestamp"]) for r in readings]
        if max(np.diff(ts)) > 1.5 / expected_rate_hz:
            problems.append("timestamp_gap")
    return sorted(set(problems))
