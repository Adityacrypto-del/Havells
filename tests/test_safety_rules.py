"""Deterministic reflex-rule simulation (software only)."""
from __future__ import annotations

import math

from havells_monitor.safety.reflex_simulator import ReflexSimulator
from havells_monitor.synthetic_data.motor_state import Command

from tests.conftest import manual_plan


def reading(**kw):
    base = {"rpm": 20000.0, "target_rpm": 20000.0, "phase_current_rms_a": 2.0, "dc_bus_voltage_v": 318.0,
            "winding_temp_c": 60.0, "controller_temp_c": 45.0}
    base.update(kw)
    return base


def test_stall_rule_needs_debounce(configs):
    r = ReflexSimulator(configs.safety_rules)
    acts = []
    for k in range(10):                                  # 100 ms of stall: below the 150 ms hold
        acts += r.on_slow_sample(0.01 * k, reading(rpm=3000.0, phase_current_rms_a=5.0), 10, True)
    assert not acts and not r.tripped
    for k in range(10, 20):
        acts += r.on_slow_sample(0.01 * k, reading(rpm=3000.0, phase_current_rms_a=5.0), 10, True)
    assert r.tripped and r.trip_rule == "stall_jam"
    assert [a.kind for a in acts] == ["trip"]


def test_single_noise_spike_does_not_trip(configs):
    r = ReflexSimulator(configs.safety_rules)
    for k in range(200):
        spike = k == 50
        r.on_slow_sample(0.01 * k, reading(phase_current_rms_a=9.0 if spike else 2.0,
                                           winding_temp_c=130.0 if spike else 60.0), 10, True)
    assert not r.tripped


def test_overtemp_warns_then_trips_with_hysteresis(configs):
    r = ReflexSimulator(configs.safety_rules)
    acts = []
    for k, temp in enumerate([80, 91, 92, 84, 91]):       # re-warn only after dropping below warn - hysteresis
        acts += r.on_slow_sample(k * 0.1, reading(winding_temp_c=float(temp)), 10, True)
    assert [a.kind for a in acts] == ["warn", "warn"]
    for k in range(10):
        acts += r.on_slow_sample(1 + k * 0.1, reading(winding_temp_c=112.0), 10, True)
    assert r.tripped and r.trip_rule == "winding_overtemp"


def test_critical_sensor_failure_goes_to_safe_state(configs):
    r = ReflexSimulator(configs.safety_rules, signal_ranges={"winding_temp_c": (-20.0, 150.0),
                                                             "phase_current_rms_a": (0.0, 12.0)})
    for k in range(50):
        r.on_slow_sample(0.01 * k, reading(winding_temp_c=math.nan), 10, True)
    assert r.tripped and r.trip_rule == "sensor_critical_failure"


def test_trip_is_latched_and_motor_never_restarts_by_itself(run):
    plan = manual_plan(duration=12.0, faults=[{"type": "jam", "start": 4.0, "end": 5.0, "params": {"jam_torque_nm": 1.3}}])
    plan.commands.append(Command(8.0, "start", {"target_rpm": 20000.0, "ramp_s": 1.0}))   # a restart attempt
    plan.commands.sort(key=lambda c: c.t)
    res = run(plan, seed=3)
    s = res.slow
    assert res.simulated_trip_s is not None
    after = s[s.t_s > res.simulated_trip_s + 0.05]
    assert (after.operating_phase == "tripped").all()
    assert after.rpm.iloc[-1] == 0.0
    assert any(e["type"] == "start_rejected" for e in res.events)
    trip_events = [e for e in res.events if e["type"] == "simulated_trip"]
    assert len(trip_events) == 1 and "software simulation" in trip_events[0]["data"]["note"]


def test_healthy_and_minor_faults_do_not_trip(run, sampled):
    for name in ("healthy", "variable_load", "imbalance", "bearing_degradation"):
        for seed in range(3):
            plan = sampled(name, seed=seed)
            if plan.severity == "high":
                continue
            res = run(plan, seed=seed)
            assert res.simulated_trip_s is None, (name, seed, res.simulated_trip_reason)


def test_reset_clears_latch(configs):
    r = ReflexSimulator(configs.safety_rules)
    for k in range(30):
        r.on_slow_sample(0.01 * k, reading(rpm=1000.0, phase_current_rms_a=5.0), 10, True)
    assert r.tripped
    r.reset()
    assert not r.tripped and r.trip_rule is None
