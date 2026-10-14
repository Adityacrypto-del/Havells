"""Fault injection.

Motor faults change the PHYSICAL state (torque balance, cooling, vibration sources).
Sensor faults change only the MEASUREMENT layer: the motor underneath stays healthy.
The two never share a random stream, so adding a sensor fault does not change the
physical signals of an otherwise identical recording.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from ..schema import FAST_SIGNALS, SLOW_SIGNALS

MOTOR_FAULT_TYPES = ("overload", "imbalance", "restricted_cooling", "jam", "bearing")


@dataclass
class ActiveFault:
    type: str
    start_t: float
    ramp_s: float
    params: dict[str, float]

    def level(self, t: float) -> float:
        if t < self.start_t:
            return 0.0
        if self.ramp_s <= 0:
            return 1.0
        return min(1.0, (t - self.start_t) / self.ramp_s)

    def levels(self, t: np.ndarray) -> np.ndarray:
        if self.ramp_s <= 0:
            return (t >= self.start_t).astype(float)
        return np.clip((t - self.start_t) / self.ramp_s, 0.0, 1.0)


class MotorFaultSet:
    """Currently active physical faults and their effect on model parameters."""

    def __init__(self) -> None:
        self.active: dict[str, ActiveFault] = {}

    def on(self, fault_type: str, t: float, params: dict[str, float], ramp_s: float = 0.0) -> None:
        if fault_type not in MOTOR_FAULT_TYPES:
            raise ValueError(f"unknown motor fault {fault_type!r}")
        self.active[fault_type] = ActiveFault(fault_type, t, float(ramp_s), dict(params))

    def off(self, fault_type: str) -> bool:
        return self.active.pop(fault_type, None) is not None

    def clear(self) -> None:
        self.active.clear()

    def _lvl(self, name: str, t: float) -> tuple[float, dict[str, float]]:
        f = self.active.get(name)
        return (f.level(t), f.params) if f else (0.0, {})

    # ---- effects used by the physics loop (scalar, per physics step)
    def load_factor(self, base: float, t: float) -> float:
        lvl, p = self._lvl("overload", t)
        if lvl <= 0:
            return base
        target = max(base, float(p.get("load_factor", base)))
        return base + lvl * (target - base)

    def jam_torque(self, t: float) -> float:
        lvl, p = self._lvl("jam", t)
        return lvl * float(p.get("jam_torque_nm", 0.0))

    def cooling_factor(self, t: float) -> float:
        lvl, p = self._lvl("restricted_cooling", t)
        cf = float(p.get("cooling_factor", 1.0))
        return 1.0 - lvl * (1.0 - cf)

    def extra_friction(self, t: float) -> float:
        lvl, p = self._lvl("bearing", t)
        return lvl * float(p.get("friction_nm", 0.0))

    # ---- effects used by the fast synthesis (vectorised over fast-sample times)
    def unbalance_multiplier(self, t: np.ndarray) -> np.ndarray:
        f = self.active.get("imbalance")
        if not f:
            return np.ones_like(t)
        m = float(f.params.get("unbalance_multiplier", 1.0))
        return 1.0 + f.levels(t) * (m - 1.0)

    def bearing_impact_g(self, t: np.ndarray) -> np.ndarray:
        f = self.active.get("bearing")
        if not f:
            return np.zeros_like(t)
        return f.levels(t) * float(f.params.get("impact_g", 0.0))


# Reading a disconnected sensor: accelerometer/current read exactly 0, an open NTC
# reads the bottom of its range.
DISCONNECT_VALUE = {
    "vibration_x_g": 0.0, "vibration_y_g": 0.0, "vibration_z_g": 0.0,
    "phase_current_a": 0.0, "dc_bus_current_a": 0.0, "phase_current_rms_a": 0.0,
    "rpm": 0.0, "dc_bus_voltage_v": 0.0, "mains_voltage_v": 0.0, "mains_current_a": 0.0,
    "winding_temp_c": "range_min", "controller_temp_c": "range_min",
}

SENSOR_FAULTS = ("missing_samples", "stuck_sensor", "clipping", "noise_burst", "timestamp_gap", "sensor_disconnect")


@dataclass
class SensorFault:
    type: str
    channels: tuple[str, ...]
    start_t: float
    end_t: float = math.inf
    params: dict[str, float] = field(default_factory=dict)
    hold: dict[str, float] = field(default_factory=dict)    # stuck-at values

    def active_at(self, t: float) -> bool:
        return self.start_t <= t < self.end_t

    def mask(self, t: np.ndarray) -> np.ndarray:
        return (t >= self.start_t) & (t < self.end_t)


class SensorFaultSet:
    """Measurement-layer faults. Uses its own RNG so physics randomness is untouched."""

    def __init__(self, rng: np.random.Generator, ranges: dict[str, tuple[float, float]]) -> None:
        self.rng = rng
        self.ranges = ranges
        self.faults: list[SensorFault] = []
        self._last: dict[str, float] = {}

    def on(self, fault_type: str, channels: list[str], t: float, params: dict[str, Any] | None = None) -> SensorFault:
        if fault_type not in SENSOR_FAULTS:
            raise ValueError(f"unknown sensor fault {fault_type!r}")
        chans = tuple(FAST_SIGNALS + SLOW_SIGNALS) if list(channels) == ["all"] else tuple(channels)
        for c in chans:
            if c not in self.ranges:
                raise ValueError(f"unknown channel {c!r}")
        f = SensorFault(fault_type, chans, t, params=dict(params or {}))
        self.faults.append(f)
        return f

    def off(self, fault_type: str, t: float) -> bool:
        hit = False
        for f in self.faults:
            if f.type == fault_type and f.end_t == math.inf:
                f.end_t = t
                hit = True
        return hit

    def prune(self, t: float) -> None:
        self.faults = [f for f in self.faults if f.end_t > t]

    def gap_mask(self, t: np.ndarray) -> np.ndarray:
        """True where samples are LOST entirely (timestamp gap)."""
        m = np.zeros(len(t), dtype=bool)
        for f in self.faults:
            if f.type == "timestamp_gap":
                m |= f.mask(t)
        return m

    def in_gap(self, t: float) -> bool:
        return any(f.type == "timestamp_gap" and f.active_at(t) for f in self.faults)

    def _disconnect_value(self, ch: str) -> float:
        v = DISCONNECT_VALUE.get(ch, 0.0)
        return self.ranges[ch][0] if v == "range_min" else float(v)

    def _clip_limits(self, ch: str, frac: float) -> tuple[float, float]:
        lo, hi = self.ranges[ch]
        if lo < 0 < hi:
            lim = frac * max(abs(lo), hi)
            return -lim, lim
        return lo, lo + frac * (hi - lo)

    def apply_slow(self, ch: str, value: float, t: float) -> float:
        """Scalar measurement corruption for slow channels."""
        for f in self.faults:
            if ch not in f.channels or not f.active_at(t):
                continue
            if f.type == "missing_samples":
                if self.rng.random() < float(f.params.get("drop_probability", 1.0)):
                    value = math.nan
            elif f.type == "stuck_sensor":
                value = f.hold.setdefault(ch, self._last.get(ch, value))
            elif f.type == "clipping":
                lo, hi = self._clip_limits(ch, float(f.params.get("range_fraction", 0.1)))
                value = min(max(value, lo), hi)
            elif f.type == "noise_burst":
                value = value + self.rng.standard_normal() * float(f.params.get("noise_std", 1.0))
            elif f.type == "sensor_disconnect":
                value = self._disconnect_value(ch)
        if not math.isnan(value):
            self._last[ch] = value
        return value

    def apply_fast(self, signals: dict[str, np.ndarray], t: np.ndarray) -> None:
        """In-place vectorised corruption of fast channels for one block."""
        common_noise: np.ndarray | None = None
        for f in self.faults:
            m = f.mask(t)
            if not m.any():
                continue
            idx = np.nonzero(m)[0]
            if f.type == "noise_burst":
                # EMI is common-mode: the same disturbance on every affected channel.
                if common_noise is None:
                    common_noise = self.rng.standard_normal(len(t))
            for ch in f.channels:
                if ch not in signals:
                    continue
                x = signals[ch]
                if f.type == "missing_samples":
                    drop = self.rng.random(len(idx)) < float(f.params.get("drop_probability", 1.0))
                    x[idx[drop]] = np.nan
                elif f.type == "stuck_sensor":
                    if ch not in f.hold:
                        f.hold[ch] = float(x[idx[0] - 1]) if idx[0] > 0 else self._last.get(ch, float(x[idx[0]]))
                    x[idx] = f.hold[ch]
                elif f.type == "clipping":
                    lo, hi = self._clip_limits(ch, float(f.params.get("range_fraction", 0.1)))
                    x[idx] = np.clip(x[idx], lo, hi)
                elif f.type == "noise_burst":
                    x[idx] = x[idx] + common_noise[idx] * float(f.params.get("noise_std", 1.0))
                elif f.type == "sensor_disconnect":
                    x[idx] = self._disconnect_value(ch)
        for ch, x in signals.items():
            finite = x[np.isfinite(x)]
            if len(finite):
                self._last[ch] = float(finite[-1])

    def active_labels(self, t: float) -> list[str]:
        return [f.type for f in self.faults if f.active_at(t)]
