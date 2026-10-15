"""Sensor-health checks: detect each simulated data fault, stay quiet on healthy data."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from havells_monitor.processing.data_quality import DataQualityMonitor, check_stream_readings
from havells_monitor.processing.windowing import iter_windows, take
from havells_monitor.schema import FAST_SIGNALS, SLOW_SIGNALS

from tests.conftest import manual_plan

VIB = ["vibration_x_g", "vibration_y_g", "vibration_z_g"]


def window_reports(res, configs, window_s=0.5):
    slow = {c: res.slow[c].to_numpy() for c in ["t_s", *SLOW_SIGNALS, "operating_phase"]}
    fast = {c: res.fast[c].to_numpy(dtype=float) for c in ["t_s", *FAST_SIGNALS]}
    dq = DataQualityMonitor(configs.sensors)
    return [(w, dq.check(take(slow, w.slow), take(fast, w.fast), (w.start_s, w.end_s)))
            for w in iter_windows(slow["t_s"], fast["t_s"], res.plan.duration_s, window_s, window_s)]


@pytest.mark.parametrize("mode,speed,load,seed", [("dry_grinding", 15000, "light", 1), ("wet_grinding", 18500, "medium", 2),
                                                  ("chutney", 22000, "heavy", 3), ("blending", 20000, "medium", 4)])
def test_healthy_data_is_valid(run, configs, mode, speed, load, seed):
    res = run(manual_plan(duration=10.0, speed=speed, mode=mode, load=load), seed=seed)
    labels = [r["label"] for _, r in window_reports(res, configs)]
    assert labels.count("valid") / len(labels) >= 0.95, labels


@pytest.mark.parametrize("ftype,channels,params,expected", [
    ("missing_samples", ["phase_current_a"], {"drop_probability": 0.6}, "missing_samples"),
    ("missing_samples", ["winding_temp_c"], {"drop_probability": 0.9}, "missing_samples"),
    ("stuck_sensor", ["vibration_y_g"], {}, "stuck_sensor"),
    ("stuck_sensor", ["dc_bus_current_a"], {}, "stuck_sensor"),
    ("stuck_sensor", ["winding_temp_c"], {}, "stuck_sensor"),
    ("clipping", VIB, {"range_fraction": 0.1}, "clipping"),
    ("clipping", ["phase_current_a"], {"range_fraction": 0.1}, "clipping"),
    ("noise_burst", VIB, {"noise_std": 1.5}, "noise_burst"),
    ("noise_burst", ["phase_current_a", "dc_bus_current_a"], {"noise_std": 1.5}, "noise_burst"),
    ("timestamp_gap", ["all"], {}, "timestamp_gap"),
    ("sensor_disconnect", VIB, {}, "sensor_disconnect"),
    ("sensor_disconnect", ["winding_temp_c"], {}, "sensor_disconnect"),
])
def test_each_sensor_fault_is_detected(run, configs, ftype, channels, params, expected):
    plan = manual_plan(duration=10.0, speed=20000, mode="wet_grinding", sensor_faults=[
        {"type": ftype, "channels": channels, "start": 4.0, "end": 8.0, "params": params}])
    res = run(plan, seed=5, safety=False)
    reps = window_reports(res, configs)
    inside = [r["label"] for w, r in reps if w.start_s >= 4.0 and w.end_s <= 8.0]
    outside = [r["label"] for w, r in reps if (w.end_s <= 3.9 and w.start_s >= 2.0) or w.start_s >= 8.6]
    # stuck needs time to accumulate; others should be flagged in most fault windows
    need = 0.5 if ftype == "stuck_sensor" else 0.75
    assert sum(lab == expected for lab in inside) / len(inside) >= need, inside
    assert outside.count("valid") / len(outside) >= 0.9, outside
    if ftype == "timestamp_gap":
        assert not ((res.slow.t_s > 4.01) & (res.slow.t_s < 8.0)).any()


def test_motor_faults_are_not_reported_as_sensor_faults(run, configs):
    for faults in ([{"type": "imbalance", "start": 3.0, "params": {"unbalance_multiplier": 5.0}}],
                   [{"type": "bearing", "start": 2.0, "ramp_s": 3.0, "params": {"impact_g": 1.5, "friction_nm": 0.01}}],
                   [{"type": "overload", "start": 3.0, "params": {"load_factor": 1.6}}]):
        res = run(manual_plan(duration=8.0, mode="blending", faults=faults), seed=6, safety=False)
        labels = [r["label"] for w, r in window_reports(res, configs) if w.start_s >= 2.0]
        assert labels.count("valid") / len(labels) >= 0.9, (faults[0]["type"], labels)


def test_stuck_detection_carries_state_across_windows(configs):
    dq = DataQualityMonitor(configs.sensors)
    fs = configs.sensors.slow_rate_hz
    found = []
    for k in range(6):                              # 6 windows x 0.5 s of an identical temperature reading
        t = 0.5 * k + (np.arange(50) + 1) / fs
        slow = {"t_s": t, "winding_temp_c": np.full(50, 61.3), "operating_phase": ["steady"] * 50}
        found.append(dq.check(slow, {"t_s": np.array([])})["channels"]["winding_temp_c"]["state"])
    assert found[0] == "OK" and found[-1] == "FAILED"


def test_backend_stream_checks():
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    ok = [{"timestamp": t0 + timedelta(seconds=0.1 * i), **{s: 1.0 for s in SLOW_SIGNALS}} for i in range(5)]
    assert check_stream_readings(ok, None, 10.0) == []
    bad = [dict(r) for r in ok]
    bad[2]["rpm"] = None
    bad = bad[:3] + bad[4:]
    assert set(check_stream_readings(bad, None, 10.0)) == {"missing:rpm", "timestamp_gap"}
