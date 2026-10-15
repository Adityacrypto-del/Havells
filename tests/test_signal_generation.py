"""Physics-informed signal behaviour, reproducibility and schema."""
from __future__ import annotations

import numpy as np
import pandas as pd

from havells_monitor.processing.feature_extraction import extract_features
from havells_monitor.schema import FAST_COLUMNS, SLOW_COLUMNS, UNITS
from havells_monitor.synthetic_data.motor_state import MotorEngine
from havells_monitor.synthetic_data.recording import simulate_recording
from havells_monitor.synthetic_data.scenario_scheduler import ScenarioScheduler

from tests.conftest import manual_plan


def steady(res, t0, t1):
    s, f = res.slow, res.fast
    return s[(s.t_s > t0) & (s.t_s <= t1)], f[(f.t_s > t0) & (f.t_s <= t1)]


def feats(res, t0, t1, configs):
    s, f = steady(res, t0, t1)
    slow = {c: s[c].to_numpy() for c in ["t_s", "rpm", "target_rpm", "dc_bus_voltage_v", "dc_bus_current_a",
                                          "phase_current_rms_a", "mains_voltage_v", "mains_current_a", "winding_temp_c",
                                          "controller_temp_c", "operating_phase", "run_time_s"]}
    fast = {c: f[c].to_numpy(dtype=float) for c in ["t_s", "vibration_x_g", "vibration_y_g", "vibration_z_g", "phase_current_a"]}
    return extract_features(slow, fast, fast_rate_hz=configs.sensors.fast_rate_hz)


def test_schema_columns_and_units(run):
    res = run(manual_plan(duration=3.0))
    assert list(res.slow.columns) == list(SLOW_COLUMNS)
    assert list(res.fast.columns) == list(FAST_COLUMNS)
    assert set(UNITS) == {c for c in SLOW_COLUMNS + FAST_COLUMNS if c in UNITS}
    assert res.fast["t_s"].diff().dropna().between(1 / 3200 - 1e-9, 1 / 3200 + 1e-9).all()
    assert res.slow["t_s"].diff().dropna().between(0.01 - 1e-9, 0.01 + 1e-9).all()


def test_same_seed_reproduces_recording_exactly(run, sampled):
    plan = sampled("bearing_degradation", seed=3)
    a, b = run(plan, seed=99), run(plan, seed=99)
    pd.testing.assert_frame_equal(a.slow, b.slow)
    pd.testing.assert_frame_equal(a.fast, b.fast)
    c = run(plan, seed=100)
    assert not np.allclose(a.fast["vibration_x_g"], c.fast["vibration_x_g"])


def test_dataset_and_live_paths_produce_identical_signals(configs, motor, sampled):
    """The real-time simulator steps the same engine in windows; output must equal the offline recording."""
    plan = sampled("imbalance", seed=5)
    offline = simulate_recording(plan, motor, configs.sensors, seed=7, run_id="R", safety_rules=configs.safety_rules)
    from havells_monitor.safety.reflex_simulator import ReflexSimulator
    eng = MotorEngine(motor, configs.sensors, 7, run_id="R", ambient_c=plan.ambient_c,
                      initial_winding_temp_c=plan.initial_winding_temp_c, mode=plan.mode, load_level=plan.load_level,
                      safety=ReflexSimulator(configs.safety_rules))
    sched = ScenarioScheduler(plan)
    blocks = [eng.step_block(sched) for _ in range(int(np.ceil(plan.duration_s / 0.1 - 1e-9)))]   # same as recording.py
    vib = np.concatenate([b.fast["vibration_x_g"] for b in blocks])
    rpm = np.concatenate([b.slow["rpm"] for b in blocks])
    np.testing.assert_array_equal(vib.astype(np.float32), offline.fast["vibration_x_g"].to_numpy())
    np.testing.assert_array_equal(rpm, offline.slow["rpm"].to_numpy())


def test_rotation_frequency_follows_rpm(run, configs):
    for speed in (15000.0, 22000.0):
        res = run(manual_plan(duration=5.0, speed=speed, mode="blending"), seed=2)
        _, f = steady(res, 3.0, 5.0)
        x = f["vibration_x_g"].to_numpy(dtype=float)
        x = x - x.mean()
        spec = np.abs(np.fft.rfft(x * np.hanning(len(x))))
        fr = np.fft.rfftfreq(len(x), 1 / configs.sensors.fast_rate_hz)
        band = (fr > 150) & (fr < 500)
        peak = fr[band][np.argmax(spec[band])]
        assert abs(peak - speed / 60) < 0.03 * speed / 60, (speed, peak)


def test_imbalance_scales_1x_vibration_not_a_constant_offset(run, configs):
    plan = manual_plan(duration=9.0, speed=20000, mode="blending",
                       faults=[{"type": "imbalance", "start": 5.0, "params": {"unbalance_multiplier": 4.0}}])
    res = run(plan, seed=4)
    before, after = feats(res, 3.0, 5.0, configs), feats(res, 6.0, 9.0, configs)
    assert 3.0 < after["vib_1x_g"] / before["vib_1x_g"] < 5.0
    s_b, f_b = steady(res, 3.0, 5.0)
    s_a, f_a = steady(res, 6.0, 9.0)
    # mean (DC) of the radial axis is unchanged: the fault changes the waveform, not an offset
    assert abs(f_a["vibration_x_g"].mean() - f_b["vibration_x_g"].mean()) < 0.05


def test_load_changes_current_coherently(run):
    base = run(manual_plan(duration=8.0, load="medium"), seed=8)
    over = run(manual_plan(duration=8.0, load="medium",
                           faults=[{"type": "overload", "start": 4.0, "params": {"load_factor": 1.6}, "ramp_s": 0.5}]), seed=8)
    i_base = base.slow[base.slow.t_s > 6].phase_current_rms_a.mean()
    i_over = over.slow[over.slow.t_s > 6].phase_current_rms_a.mean()
    assert i_over > 1.6 * i_base
    # before the fault the two runs are identical (same seed, same physics)
    pre = base.slow.t_s < 3.9
    np.testing.assert_array_equal(base.slow[pre].rpm.to_numpy(), over.slow[pre].rpm.to_numpy())
    assert over.slow[over.slow.t_s > 6].winding_temp_c.iloc[-1] > base.slow[base.slow.t_s > 6].winding_temp_c.iloc[-1]


def test_temperature_is_gradual_and_responds_to_cooling(run):
    normal = run(manual_plan(duration=20.0, load="heavy", init_temp=70.0), seed=9)
    blocked = run(manual_plan(duration=20.0, load="heavy", init_temp=70.0,
                              faults=[{"type": "restricted_cooling", "start": 1.0, "params": {"cooling_factor": 0.2}}]), seed=9)
    true_t = blocked.slow.gt_winding_temp_c.to_numpy()
    assert np.max(np.abs(np.diff(true_t))) < 0.05          # no jumps at 100 Hz
    rise_blocked = blocked.slow.gt_winding_temp_c.iloc[-1] - blocked.slow.gt_winding_temp_c.iloc[0]
    rise_normal = normal.slow.gt_winding_temp_c.iloc[-1] - normal.slow.gt_winding_temp_c.iloc[0]
    assert rise_blocked > rise_normal + 3.0


def test_jam_collapses_speed_with_current_at_limit_and_trips(run, motor):
    plan = manual_plan(duration=8.0, speed=20000, faults=[{"type": "jam", "start": 4.0, "end": 7.0,
                                                           "params": {"jam_torque_nm": 1.2}}])
    res = run(plan, seed=10)
    assert res.simulated_trip_s is not None and 4.0 < res.simulated_trip_s < 4.6
    assert res.simulated_trip_reason in ("stall_jam", "rpm_collapse")
    s = res.slow
    window = s[(s.t_s > 4.0) & (s.t_s <= res.simulated_trip_s)]
    i_lim_rms = motor.params["electrical"]["current_limit_a"] * np.sqrt(2 / 3)
    assert window.phase_current_rms_a.max() > 0.9 * i_lim_rms
    assert s[s.t_s > res.simulated_trip_s + 0.5].phase_current_rms_a.max() < 0.2   # drive cut
    assert (s[s.t_s > res.simulated_trip_s + 0.05].operating_phase == "tripped").all()


def test_bearing_signature_raises_kurtosis_and_envelope(run, configs):
    plan = manual_plan(duration=12.0, speed=20000, mode="blending",
                       faults=[{"type": "bearing", "start": 3.0, "ramp_s": 4.0,
                                "params": {"impact_g": 1.5, "friction_nm": 0.01}}])
    res = run(plan, seed=11)
    before, after = feats(res, 2.0, 3.0, configs), feats(res, 9.0, 12.0, configs)
    assert after["vib_x_kurtosis"] > before["vib_x_kurtosis"] + 0.5
    assert after["vib_env_bpfo_g"] > 3 * before["vib_env_bpfo_g"]


def test_sensor_faults_do_not_change_the_physics(run):
    # Reflex rules act on MEASUREMENTS, so a sensor fault can legitimately cause a simulated trip
    # (see test_emi_burst_can_trip_vibration_rule). Compare the physics with the reflex loop off.
    clean = run(manual_plan(duration=8.0), seed=12, safety=False)
    faulty = run(manual_plan(duration=8.0, sensor_faults=[
        {"type": "noise_burst", "channels": ["vibration_x_g", "vibration_y_g", "vibration_z_g"], "start": 3.0, "end": 5.0,
         "params": {"noise_std": 2.0}}]), seed=12, safety=False)
    np.testing.assert_array_equal(clean.slow.gt_rpm.to_numpy(), faulty.slow.gt_rpm.to_numpy())
    np.testing.assert_array_equal(clean.slow.gt_winding_temp_c.to_numpy(), faulty.slow.gt_winding_temp_c.to_numpy())
    in_burst = (clean.fast.t_s > 3.0) & (clean.fast.t_s < 5.0)
    assert faulty.fast[in_burst].vibration_x_g.std() > 3 * clean.fast[in_burst].vibration_x_g.std()
    np.testing.assert_array_equal(clean.fast[~in_burst].vibration_x_g.to_numpy(), faulty.fast[~in_burst].vibration_x_g.to_numpy())


def test_motor_population_is_varied_and_unverified(configs):
    kts = {m.params["electrical"]["kt_nm_per_a"] for m in configs.motors.values()}
    assert len(configs.motors) == 15 and len(kts) == 15
    assert not any(m.verified for m in configs.motors.values())
    assert not configs.sensors.verified


def test_emi_burst_can_trip_vibration_rule(run):
    res = run(manual_plan(duration=8.0, sensor_faults=[
        {"type": "noise_burst", "channels": ["vibration_x_g", "vibration_y_g", "vibration_z_g"], "start": 3.0, "end": 5.0,
         "params": {"noise_std": 2.0}}]), seed=12)
    assert res.simulated_trip_reason == "vibration_severe"
    assert set(res.slow.gt_motor_condition) == {"normal"}       # still labelled as a data fault, not a motor fault
