"""Deterministic reflex rules (README "Loop 1") - SOFTWARE SIMULATION ONLY.

This is not motor protection. It reproduces the configured trip logic so the
pipeline can be tested end-to-end; every action it emits is a *simulated* event.
It consumes MEASURED values only (never simulator ground truth), uses debounce
timers and hysteresis, latches trips, and never restarts the motor: a trip stays
latched until ``reset()`` is called by an explicit manual action.
"""
from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any


@dataclass
class SafetyAction:
    kind: str           # "warn" | "trip"
    rule: str
    t: float
    message: str
    value: float | None = None


@dataclass
class _Timer:
    since: float | None = None

    def update(self, cond: bool, t: float, hold_s: float) -> bool:
        if not cond:
            self.since = None
            return False
        if self.since is None:
            self.since = t
        return (t - self.since) >= hold_s - 1e-9


@dataclass
class ReflexSimulator:
    config: dict[str, Any]
    signal_ranges: dict[str, tuple[float, float]] = field(default_factory=dict)
    tripped: bool = False
    trip_rule: str | None = None
    trip_t: float | None = None
    _timers: dict[str, _Timer] = field(default_factory=dict)
    _warned: set[str] = field(default_factory=set)
    _rpm_hist: deque = field(default_factory=lambda: deque(maxlen=64))
    _overload_latched_cond: bool = False

    def __post_init__(self) -> None:
        self.rules: dict[str, dict[str, Any]] = {
            k: v for k, v in self.config.get("rules", {}).items() if v.get("enabled", True)
        }
        self.rated_i = float(self.config["rated_phase_current_rms_a"])
        self.v_nom = float(self.config["nominal_dc_bus_voltage_v"])

    def _timer(self, name: str) -> _Timer:
        return self._timers.setdefault(name, _Timer())

    def reset(self) -> None:
        """Manual reset after inspection. Clears the latch; does NOT start the motor."""
        self.tripped = False
        self.trip_rule = None
        self.trip_t = None
        self._timers.clear()
        self._warned.clear()
        self._rpm_hist.clear()
        self._overload_latched_cond = False

    def _trip(self, rule: str, t: float, msg: str, value: float | None) -> list[SafetyAction]:
        if self.tripped:
            return []
        self.tripped, self.trip_rule, self.trip_t = True, rule, t
        return [SafetyAction("trip", rule, t, "SIMULATED STOP: " + msg, value)]

    def _warn(self, rule: str, t: float, msg: str, value: float | None) -> list[SafetyAction]:
        if rule in self._warned:
            return []
        self._warned.add(rule)
        return [SafetyAction("warn", rule, t, msg, value)]

    def on_slow_sample(self, t: float, r: dict[str, float], run_time_s: float, drive_on: bool) -> list[SafetyAction]:
        """Evaluate rules on one controller-rate reading (measured values; NaN = missing)."""
        out: list[SafetyAction] = []
        if self.tripped:
            return out
        g = lambda k: r.get(k, math.nan)  # noqa: E731
        rpm, target = g("rpm"), g("target_rpm")
        i_rms, vdc = g("phase_current_rms_a"), g("dc_bus_voltage_v")
        tw, tc = g("winding_temp_c"), g("controller_temp_c")
        fin = math.isfinite

        rule = self.rules.get("stall_jam")
        if rule and drive_on:
            cond = (fin(rpm) and fin(target) and fin(i_rms) and target >= rule["min_target_rpm"]
                    and rpm < rule["rpm_ratio_below"] * target
                    and i_rms > rule["current_ratio_above"] * self.rated_i)
            if self._timer("stall_jam").update(cond, t, rule["hold_s"]):
                out += self._trip("stall_jam", t, f"stall/jam: {rpm:.0f} rpm vs {target:.0f} commanded at {i_rms:.2f} A", rpm)

        rule = self.rules.get("rpm_collapse")
        if rule and fin(rpm) and fin(target):
            self._rpm_hist.append((t, rpm, target))
            if drive_on:
                past = [(tt, rr, tg) for tt, rr, tg in self._rpm_hist if t - tt <= rule["window_s"] + 1e-9]
                if past:
                    t0, r0, tg0 = past[0]
                    if (tg0 == target and r0 >= rule["min_rpm"] and (r0 - rpm) > rule["drop_fraction"] * r0):
                        out += self._trip("rpm_collapse", t, f"RPM collapsed {r0:.0f} -> {rpm:.0f} in {t - t0:.2f} s", rpm)

        rule = self.rules.get("sustained_overload")
        if rule and fin(i_rms):
            ratio = i_rms / self.rated_i
            # hysteresis: once above current_ratio, stay "over" until below clear_ratio
            self._overload_latched_cond = ratio > rule["current_ratio"] or (
                self._overload_latched_cond and ratio > rule["clear_ratio"])
            if self._timer("sustained_overload").update(self._overload_latched_cond, t, rule["hold_s"]):
                out += self._trip("sustained_overload", t, f"current {i_rms:.2f} A > {rule['current_ratio']}x rated for {rule['hold_s']} s", i_rms)

        for name, temp in (("winding_overtemp", tw), ("controller_overtemp", tc)):
            rule = self.rules.get(name)
            if not rule or not fin(temp):
                continue
            if temp >= rule["warn_c"]:
                out += self._warn(name, t, f"{name.replace('_', ' ')}: {temp:.1f} C >= warn {rule['warn_c']} C", temp)
            elif temp < rule["warn_c"] - rule["hysteresis_c"]:
                self._warned.discard(name)
            if self._timer(name).update(temp >= rule["trip_c"], t, rule["hold_s"]):
                out += self._trip(name, t, f"{name.replace('_', ' ')}: {temp:.1f} C >= {rule['trip_c']} C", temp)

        rule = self.rules.get("dc_bus_voltage")
        if rule and drive_on and fin(vdc):
            tol = rule["tolerance_fraction"] * self.v_nom
            if self._timer("dc_bus_voltage").update(abs(vdc - self.v_nom) > tol, t, rule["hold_s"]):
                out += self._trip("dc_bus_voltage", t, f"DC bus {vdc:.0f} V outside +/-{rule['tolerance_fraction']:.0%}", vdc)

        rule = self.rules.get("duty_cycle")
        if rule and drive_on:
            if run_time_s >= rule["warn_s"]:
                out += self._warn("duty_cycle", t, f"continuous run {run_time_s:.0f} s exceeds {rule['warn_s']} s", run_time_s)
            if run_time_s >= rule["trip_s"]:
                out += self._trip("duty_cycle", t, f"continuous run {run_time_s:.0f} s exceeds rated duty", run_time_s)

        rule = self.rules.get("sensor_critical_failure")
        if rule and drive_on:
            lim = self.signal_ranges
            for sig in rule["critical_signals"]:
                v = g(sig)
                lo, hi = lim.get(sig, (-math.inf, math.inf))
                bad = (not fin(v)) or v <= lo or v >= hi
                if self._timer("sensor:" + sig).update(bad, t, rule["hold_s"]):
                    out += self._trip("sensor_critical_failure", t, f"safety-critical sensor {sig} missing/out of range", None)
        return out

    def on_vibration_block(self, t: float, overall_rms_g: float, rpm: float, drive_on: bool) -> list[SafetyAction]:
        """Evaluate the vibration rule on a short block RMS (AC magnitude over 3 axes)."""
        rule = self.rules.get("vibration_severe")
        if self.tripped or not rule or not drive_on or not math.isfinite(overall_rms_g):
            return []
        cond = overall_rms_g > rule["ratio"] * rule["baseline_rms_g"]
        if self._timer("vibration_severe").update(cond, t, rule["hold_s"]):
            return self._trip("vibration_severe", t, f"vibration {overall_rms_g:.2f} g RMS > {rule['ratio']}x baseline", overall_rms_g)
        return []
