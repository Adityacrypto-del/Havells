"""Run one finite recording through the shared engine (used by the dataset generator and tests)."""
from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional

import numpy as np
import pandas as pd

from ..config import MotorInstance, SensorProfile
from ..safety.reflex_simulator import ReflexSimulator
from ..schema import FAST_SIGNALS, SLOW_COLUMNS
from .motor_state import MotorEngine
from .scenario_scheduler import RecordingPlan, ScenarioScheduler


@dataclass
class RecordingResult:
    plan: RecordingPlan
    motor_id: str
    run_id: str
    seed: int
    start_time: datetime
    slow: pd.DataFrame
    fast: pd.DataFrame
    events: list[dict[str, Any]]
    simulated_trip_s: Optional[float]
    simulated_trip_reason: Optional[str]


def simulate_recording(plan: RecordingPlan, motor: MotorInstance, sensors: SensorProfile, *, seed: int,
                       run_id: str, safety_rules: Optional[dict[str, Any]] = None,
                       start_time: Optional[datetime] = None) -> RecordingResult:
    start_time = start_time or datetime(2026, 1, 1, tzinfo=timezone.utc)
    safety = ReflexSimulator(safety_rules) if safety_rules else None
    engine = MotorEngine(motor, sensors, seed, run_id=run_id, start_time=start_time, ambient_c=plan.ambient_c,
                         initial_winding_temp_c=plan.initial_winding_temp_c, mode=plan.mode,
                         load_level=plan.load_level, safety=safety)
    sched = ScenarioScheduler(plan)
    n_blocks = int(math.ceil(plan.duration_s / 0.1 - 1e-9))
    slow_parts, fast_parts, events = [], [], []
    for _ in range(n_blocks):
        b = engine.step_block(sched)
        slow_parts.append(b.slow)
        fast_parts.append(b.fast)
        events.extend(b.events)
    slow = {k: np.concatenate([p[k] for p in slow_parts]) for k in slow_parts[0]}
    fast = {k: np.concatenate([p[k] for p in fast_parts]) for k in fast_parts[0]}

    t0 = pd.Timestamp(start_time)
    slow_df = pd.DataFrame(slow)
    slow_df.insert(0, "timestamp", t0 + pd.to_timedelta(slow_df["t_s"], unit="s"))
    slow_df.insert(2, "motor_id", motor.motor_id)
    slow_df.insert(3, "run_id", run_id)
    slow_df = slow_df[list(SLOW_COLUMNS)]
    fast_df = pd.DataFrame({"t_s": fast["t_s"], **{s: fast[s].astype(np.float32) for s in FAST_SIGNALS}})
    fast_df.insert(0, "timestamp", t0 + pd.to_timedelta(fast_df["t_s"], unit="s"))

    trip = next((e for e in events if e["type"] == "simulated_trip"), None)
    return RecordingResult(plan, motor.motor_id, run_id, seed, start_time, slow_df, fast_df, events,
                           trip["t"] if trip else None, trip["data"].get("rule") if trip else None)
