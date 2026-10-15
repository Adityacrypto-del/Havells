"""Scenario planning and scheduling.

A ``RecordingPlan`` is sampled from the scenario config with a seeded RNG. It holds
the timed command list the engine executes AND the ground-truth intervals. Labels
are therefore defined by the scenario configuration, never inferred from the
generated signals.
"""
from __future__ import annotations

import copy
import json
import math
from dataclasses import asdict, dataclass, field
from typing import Any, Optional

import numpy as np

from ..config import MotorInstance
from ..schema import FAULT_TYPE_TO_CONDITION, DataQuality, MotorCondition, Severity
from .motor_state import Command


@dataclass
class FaultInterval:
    type: str
    condition: str
    start_s: float
    end_s: float
    ramp_s: float
    params: dict[str, float]


@dataclass
class SensorFaultInterval:
    type: str
    channels: list[str]
    start_s: float
    end_s: float
    params: dict[str, float]


@dataclass
class RecordingPlan:
    scenario_name: str
    scenario_id: str
    category: str
    primary_condition: str
    secondary_condition: str
    severity: str
    mode: str
    speed_setting_rpm: float
    load_level: str
    ambient_c: float
    initial_winding_temp_c: float
    duration_s: float
    start_s: float
    startup_ramp_s: float
    commands: list[Command] = field(default_factory=list)
    faults: list[FaultInterval] = field(default_factory=list)
    sensor_faults: list[SensorFaultInterval] = field(default_factory=list)

    # ---- ground truth (from the plan only)
    def motor_condition_at(self, t: float) -> str:
        for f in self.faults:
            if f.start_s <= t < f.end_s:
                return f.condition
        return MotorCondition.NORMAL.value

    def sensor_condition_at(self, t: float) -> str:
        for f in self.sensor_faults:
            if f.start_s <= t < f.end_s:
                return f.type
        return DataQuality.VALID.value

    def data_quality_label(self) -> str:
        return self.sensor_faults[0].type if self.sensor_faults else DataQuality.VALID.value

    def fault_interval(self, condition: str) -> Optional[FaultInterval]:
        return next((f for f in self.faults if f.condition == condition), None)

    def to_json(self) -> dict[str, Any]:
        d = asdict(self)
        d["commands"] = [{"t": c.t, "kind": c.kind, "args": c.args} for c in self.commands]
        return d

    def shifted(self, offset_s: float) -> "RecordingPlan":
        """Copy with every time moved by `offset_s` (used by the continuous simulator)."""
        p = copy.deepcopy(self)
        p.start_s += offset_s
        p.commands = [Command(c.t + offset_s, c.kind, c.args) for c in p.commands]
        for f in p.faults:
            f.start_s += offset_s
            f.end_s += offset_s
        for f in p.sensor_faults:
            f.start_s += offset_s
            f.end_s += offset_s
        return p


def scenario_catalog(scenario_cfg: dict[str, Any], include_combined: bool = True) -> dict[str, dict[str, Any]]:
    """Scenario name -> fully merged config (defaults applied)."""
    defaults = scenario_cfg.get("defaults", {})
    merged: dict[str, dict[str, Any]] = {}
    sources = dict(scenario_cfg.get("scenarios", {}))
    if include_combined:
        sources.update(scenario_cfg.get("combined_scenarios", {}))
    for name, sc in sources.items():
        m = copy.deepcopy(defaults)
        m.update(copy.deepcopy(sc))
        m["combined"] = name in scenario_cfg.get("combined_scenarios", {})
        merged[name] = m
    return merged


def _u(rng: np.random.Generator, r: Any) -> float:
    if r is None:
        return math.nan
    if isinstance(r, (int, float)):
        return float(r)
    return float(rng.uniform(float(r[0]), float(r[1])))


def build_plan(
    name: str,
    sc: dict[str, Any],
    motor: MotorInstance,
    rng: np.random.Generator,
    *,
    scenario_id: str,
    duration_s: Optional[float] = None,
    variant: Optional[int] = None,
    force_shutdown: bool = False,
) -> RecordingPlan:
    """Sample one concrete recording plan from a scenario definition."""
    mech, thermal, load_cfg = motor.params["mechanical"], motor.params["thermal"], motor.params["load"]
    duration = float(duration_s) if duration_s is not None else _u(rng, sc["duration_s"])
    start = _u(rng, sc["pre_start_off_s"])
    ramp = _u(rng, mech["startup_ramp_s"])
    mode = str(rng.choice(sc["modes"]))
    speed_idx = int(rng.choice(sc["speed_settings"]))
    speed = float(mech["speed_settings_rpm"][speed_idx])
    load_level = str(rng.choice(sc["load_levels"]))
    ambient = _u(rng, thermal["ambient_c_range"])
    init_temp = ambient + _u(rng, sc["initial_temp_above_ambient_c"])

    levels = list(sc["severity_levels"].keys())
    severity = str(rng.choice(levels))
    sev_params: dict[str, dict[str, float]] = {}
    for key, rr in (sc["severity_levels"][severity] or {}).items():
        ftype, pname = key.split(".", 1)
        sev_params.setdefault(ftype, {})[pname] = round(_u(rng, rr), 4)

    running_from = start + ramp + 0.5
    stop_t: Optional[float] = None
    if force_shutdown or rng.random() < float(sc.get("shutdown_probability", 0.0)):
        stop_t = max(running_from + 1.0, duration - _u(rng, sc["shutdown_lead_s"]))

    def clamp_onset(t: float) -> float:
        latest = (stop_t if stop_t is not None else duration) - 1.5
        return round(min(max(t, 0.0), max(latest, 0.0)), 3)

    commands: list[Command] = [Command(start, "start", {"target_rpm": speed, "ramp_s": round(ramp, 3)})]
    faults: list[FaultInterval] = []
    for spec in sc.get("faults", []) or []:
        ftype = spec["type"]
        onset = clamp_onset(_u(rng, spec["onset_s"]))
        dur = _u(rng, spec.get("duration_s"))
        end = duration if math.isnan(dur) else min(duration, onset + dur)
        if stop_t is not None:
            end = min(end, stop_t)
        ramp_f = round(_u(rng, spec.get("ramp_s", 0.0)), 3)
        params = sev_params.get(ftype, {})
        faults.append(FaultInterval(ftype, FAULT_TYPE_TO_CONDITION[ftype].value, onset, round(end, 3), ramp_f, params))
        commands.append(Command(onset, "fault_on", {"type": ftype, "params": params, "ramp_s": ramp_f}))
        if end < duration:
            commands.append(Command(end, "fault_off", {"type": ftype}))

    sensor_faults: list[SensorFaultInterval] = []
    sf_specs = sc.get("sensor_faults", []) or []
    if sf_specs:
        # isolated sensor-fault scenario: exactly one fault type per recording, balanced by `variant`
        chosen = [sf_specs[variant % len(sf_specs)]] if (variant is not None and not sc.get("combined")) else (
            [sf_specs[int(rng.integers(len(sf_specs)))]] if not sc.get("combined") else sf_specs)
        for spec in chosen:
            chan_opts = spec["channels"]
            channels = list(chan_opts[int(rng.integers(len(chan_opts)))])
            onset = clamp_onset(_u(rng, spec["onset_s"]))
            dur = _u(rng, spec.get("duration_s"))
            end = duration if math.isnan(dur) else min(duration, onset + dur)
            params = {k: round(_u(rng, v), 4) for k, v in (spec.get("params") or {}).items()}
            sensor_faults.append(SensorFaultInterval(spec["type"], channels, onset, round(end, 3), params))
            commands.append(Command(onset, "sensor_fault_on", {"type": spec["type"], "channels": channels, "params": params}))
            if end < duration:
                commands.append(Command(end, "sensor_fault_off", {"type": spec["type"]}))

    # normal-operation variation: load steps and speed-knob changes
    if "load_steps" in sc:
        n = int(rng.integers(sc["load_steps"][0], sc["load_steps"][1] + 1))
        hi = (stop_t or duration) - 1.0
        for t in sorted(rng.uniform(running_from, max(hi, running_from + 0.1), size=n)):
            lvl = str(rng.choice([l for l in load_cfg["levels"] if l != load_level] or [load_level]))
            commands.append(Command(round(float(t), 3), "set_load", {"level": lvl}))
    if "speed_changes" in sc:
        n = int(rng.integers(sc["speed_changes"][0], sc["speed_changes"][1] + 1))
        hi = (stop_t or duration) - 1.0
        for t in sorted(rng.uniform(running_from, max(hi, running_from + 0.1), size=n)):
            commands.append(Command(round(float(t), 3), "set_speed",
                                    {"target_rpm": float(rng.choice(mech["speed_settings_rpm"])), "ramp_s": 1.0}))
    if stop_t is not None:
        commands.append(Command(round(stop_t, 3), "stop", {}))

    commands.sort(key=lambda c: c.t)
    primary = sc["primary_condition"]
    secondary = sc.get("secondary_condition", "none")
    return RecordingPlan(
        scenario_name=name, scenario_id=scenario_id, category=sc["category"],
        primary_condition=primary, secondary_condition=secondary,
        severity=severity if severity in {s.value for s in Severity} else Severity.NONE.value,
        mode=mode, speed_setting_rpm=speed, load_level=load_level,
        ambient_c=round(ambient, 2), initial_winding_temp_c=round(init_temp, 2),
        duration_s=round(duration, 3), start_s=round(start, 3), startup_ramp_s=round(ramp, 3),
        commands=commands, faults=faults, sensor_faults=sensor_faults,
    )


class ScenarioScheduler:
    """Feeds a plan's commands to the engine at the right simulated time and answers label queries.

    Extra commands (manual/API actions in the real-time simulator) can be pushed at any time.
    """

    def __init__(self, plan: Optional[RecordingPlan] = None) -> None:
        self.plan = plan
        self._queue: list[Command] = list(plan.commands) if plan else []
        self._extra_faults: list[FaultInterval] = []
        self._extra_sensor: list[SensorFaultInterval] = []

    def load(self, plan: RecordingPlan) -> None:
        self.plan = plan
        self._queue = sorted(self._queue + list(plan.commands), key=lambda c: c.t)

    def push(self, cmd: Command) -> None:
        self._queue.append(cmd)
        self._queue.sort(key=lambda c: c.t)

    def clear_pending(self) -> None:
        self._queue = []

    def pending(self) -> list[Command]:
        return list(self._queue)

    def due(self, t: float) -> list[Command]:
        out = []
        while self._queue and self._queue[0].t <= t:
            out.append(self._queue.pop(0))
        return out

    # Manual injections in the live simulator also become ground truth.
    def add_manual_fault(self, f: FaultInterval) -> None:
        self._extra_faults.append(f)

    def end_manual_fault(self, ftype: str, t: float) -> None:
        for f in self._extra_faults:
            if f.type == ftype and f.end_s > t:
                f.end_s = t

    def add_manual_sensor_fault(self, f: SensorFaultInterval) -> None:
        self._extra_sensor.append(f)

    def end_manual_sensor_fault(self, ftype: str, t: float) -> None:
        for f in self._extra_sensor:
            if f.type == ftype and f.end_s > t:
                f.end_s = t

    def labels(self, t: float) -> tuple[str, str]:
        motor = MotorCondition.NORMAL.value
        sensor = DataQuality.VALID.value
        for f in self._extra_faults:
            if f.start_s <= t < f.end_s:
                motor = f.condition
                break
        else:
            if self.plan is not None:
                motor = self.plan.motor_condition_at(t)
        for f in self._extra_sensor:
            if f.start_s <= t < f.end_s:
                sensor = f.type
                break
        else:
            if self.plan is not None:
                sensor = self.plan.sensor_condition_at(t)
        return motor, sensor


def fault_params_json(plan: RecordingPlan) -> str:
    return json.dumps({"faults": [asdict(f) for f in plan.faults],
                       "sensor_faults": [asdict(f) for f in plan.sensor_faults]}, sort_keys=True)
