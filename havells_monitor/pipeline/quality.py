"""Structured sensor-health / data-quality assessment for one window (Module 1.4).

Builds on the existing rule-based checks in ``processing.data_quality.DataQualityMonitor``
(range, missing, flat-line, clipping, disconnect, EMI burst, timestamp gaps, cross-sensor
plausibility) and adds: spike detection, window completeness, sensor availability,
stream-level flags (duplicates / out-of-order / dropped batches), an overall
valid / degraded / invalid state, and an explicit per-model suitability policy.

Invalid data never reaches a model: ``model_suitability[m]["suitable"]`` is False and the
inference service refuses to run that model. Degraded data follows the configured
per-model policy (run with a ``degraded_input`` flag, or skip) - confidence is never
lowered by an arbitrary factor.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Mapping

import numpy as np

from ..config import SensorProfile
from ..processing.data_quality import DataQualityMonitor
from ..schema import FAST_SIGNALS, SLOW_SIGNALS

MODELS = ("isolation_forest", "xgboost", "tsfm")


@dataclass
class WindowQualityAssessor:
    sensors: SensorProfile
    cfg: dict[str, Any]
    window_s: float
    pole_pairs: int = 2
    monitor: DataQualityMonitor = field(init=False)

    def __post_init__(self) -> None:
        self.monitor = DataQualityMonitor(self.sensors)
        self.monitor.settings["pole_pairs"] = self.pole_pairs
        q = self.cfg["quality"]
        self.requirements: dict[str, list[str]] = q["model_requirements"]
        self.policy: dict[str, str] = q["degraded_policy"]
        self.spike: dict[str, float] = q.get("spike_max_step", {})
        self.invalid_completeness = float(q.get("invalid_completeness", 0.6))
        self.min_completeness = float(self.cfg["windowing"].get("min_completeness", 0.9))

    def reset(self) -> None:
        self.monitor.reset()

    def assess(self, slow: Mapping[str, Any], fast: Mapping[str, Any], window: tuple[float, float],
               stream_flags: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        base = self.monitor.check(slow, fast, window)
        flags: list[dict[str, Any]] = [dict(f) for f in (stream_flags or [])]
        sensors = {ch: dict(v) for ch, v in base["channels"].items()}

        # availability: a channel absent from the input is unavailable, never synthesised
        available = [c for c in FAST_SIGNALS if c in fast] + [c for c in SLOW_SIGNALS if c in slow]
        unavailable = [c for c in FAST_SIGNALS + SLOW_SIGNALS if c not in available]
        for c in unavailable:
            sensors[c] = {"state": "UNAVAILABLE", "score": 0.0, "issues": ["not_provided"]}

        # completeness per group (timestamps present vs expected for the window length)
        comp = {}
        for group, data, rate in (("fast", fast, self.sensors.fast_rate_hz), ("slow", slow, self.sensors.slow_rate_hz)):
            n = len(data.get("t_s", []))
            comp[group] = min(1.0, n / max(1.0, self.window_s * rate))
        comp["overall"] = min(comp.values())

        # spike detection on slow channels
        for ch, max_step in self.spike.items():
            x = np.asarray(slow.get(ch, []), dtype=float)
            x = x[np.isfinite(x)]
            if len(x) >= 2:
                jump = float(np.max(np.abs(np.diff(x))))
                if jump > max_step:
                    s = sensors.setdefault(ch, {"state": "OK", "score": 1.0, "issues": []})
                    if "spike" not in s["issues"]:
                        s["issues"] = sorted(set(s["issues"]) | {"spike"})
                    if s["state"] == "OK":
                        s["state"], s["score"] = "DEGRADED", 0.5
                    flags.append({"code": "spike", "channel": ch,
                                  "explanation": f"{ch} changed by {jump:.3g} between successive readings (limit {max_step})"})

        for ch, s in sensors.items():
            for issue in s["issues"]:
                if issue != "not_provided" and not any(f.get("channel") == ch and f["code"] == issue for f in flags):
                    flags.append({"code": issue, "channel": ch, "explanation": _EXPLAIN.get(issue, issue)})
        for note in base.get("issues", []):
            flags.append({"code": "note", "channel": None, "explanation": note})

        failed = {c for c, s in sensors.items() if s["state"] == "FAILED"}
        degraded = {c for c, s in sensors.items() if s["state"] == "DEGRADED"}
        required_any = set().union(*self.requirements.values())
        if comp["overall"] < self.invalid_completeness or failed & required_any:
            state = "invalid"
        elif failed or degraded or comp["overall"] < 1.0 - 1e-9 or any(f["code"] in _STREAM_DEGRADING for f in flags):
            state = "degraded"
        else:
            state = "valid"

        suit = {}
        for model in MODELS:
            req = set(self.requirements.get(model, []))
            missing = sorted(req & set(unavailable))
            bad = sorted(req & failed)
            reason, ok, deg = None, True, False
            if missing:
                ok, reason = False, f"required channels unavailable: {', '.join(missing)}"
            elif bad:
                ok, reason = False, f"required sensors FAILED: {', '.join(bad)}"
            elif comp["overall"] < self.min_completeness:
                ok, reason = False, f"incomplete window ({comp['overall']:.0%} of expected samples)"
            elif state == "degraded":
                pol = self.policy.get(model, "run_flagged")
                if pol == "skip_if_required_degraded" and req & degraded:
                    ok, reason = False, f"required sensors DEGRADED: {', '.join(sorted(req & degraded))}"
                else:
                    deg = True
            suit[model] = {"suitable": ok, "degraded_input": deg, "reason": reason}

        return {
            "state": state,
            "label": base["label"],
            "sensors": sensors,
            "flags": flags,
            "completeness": {k: round(v, 4) for k, v in comp.items()},
            "available_sensors": available,
            "unavailable_sensors": unavailable,
            "model_suitability": suit,
        }


_STREAM_DEGRADING = {"duplicate_samples", "out_of_order_samples", "late_samples_dropped", "batch_gap"}

_EXPLAIN = {
    "missing_samples": "samples missing (NaN / null) in this window",
    "stuck_sensor": "reading constant for longer than plausible while the motor runs",
    "clipping": "repeated readings at a range limit (saturation)",
    "noise_burst": "broadband burst (EMI signature: equal and correlated on all axes, or HF noise on current)",
    "timestamp_gap": "gap in the sample timestamps",
    "sensor_disconnect": "disconnection signature (exact zero / open-circuit reading)",
    "out_of_range": "values outside the configured sensor range",
    "implausible": "fails a cross-sensor plausibility rule",
    "spike": "sudden change beyond the configured plausibility step",
}


def finite_fraction(x: np.ndarray) -> float:
    return float(np.isfinite(x).mean()) if len(x) else 0.0


__all__ = ["WindowQualityAssessor", "MODELS", "finite_fraction", "math"]
