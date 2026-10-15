"""Ground-truth labels come from the scenario configuration, with correct timing and separation."""
from __future__ import annotations

import numpy as np

from havells_monitor.schema import DataQuality, MotorCondition
from havells_monitor.synthetic_data.dataset_generator import window_labels
from havells_monitor.synthetic_data.scenario_scheduler import build_plan

from tests.conftest import manual_plan


def test_per_sample_labels_follow_plan_intervals(run):
    plan = manual_plan(duration=10.0, faults=[{"type": "imbalance", "start": 4.0, "end": 7.0,
                                               "params": {"unbalance_multiplier": 3.0}}])
    s = run(plan, seed=1).slow
    inside = (s.t_s >= 4.0) & (s.t_s < 7.0)
    assert (s[inside].gt_motor_condition == "imbalance").all()
    assert (s[~inside].gt_motor_condition == "normal").all()
    assert (s.gt_sensor_condition == "valid").all()


def test_startup_is_a_phase_not_a_fault(run, sampled):
    s = run(sampled("healthy", seed=2), seed=2).slow
    assert "startup" in set(s.operating_phase)
    assert set(s.gt_motor_condition) == {"normal"}


def test_sensor_fault_is_not_a_motor_fault(run):
    plan = manual_plan(duration=8.0, sensor_faults=[{"type": "sensor_disconnect", "start": 3.0,
                                                     "channels": ["vibration_x_g", "vibration_y_g", "vibration_z_g"]}])
    s = run(plan, seed=3).slow
    assert set(s.gt_motor_condition) == {"normal"}
    assert set(s[s.t_s >= 3.0].gt_sensor_condition) == {"sensor_disconnect"}


def test_sampled_plans_respect_config(configs, catalog, motor):
    for name, sc in catalog.items():
        for seed in range(5):
            plan = build_plan(name, sc, motor, np.random.default_rng(seed), scenario_id="X", variant=seed)
            assert sc["duration_s"][0] <= plan.duration_s <= sc["duration_s"][1]
            assert plan.mode in sc["modes"] and plan.load_level in sc["load_levels"]
            assert plan.primary_condition == sc["primary_condition"]
            for f in plan.faults:
                assert 0 <= f.start_s < f.end_s <= plan.duration_s
                for key, rng in sc["severity_levels"][plan.severity].items():
                    ftype, pname = key.split(".")
                    if ftype == f.type:
                        assert rng[0] - 1e-6 <= f.params[pname] <= rng[1] + 1e-6
            if sc["category"] == "normal":
                assert not plan.faults and plan.severity == "none"
            if sc["category"] != "sensor_fault" and not sc.get("sensor_faults"):
                assert plan.data_quality_label() == DataQuality.VALID.value


def test_sensor_fault_variants_are_balanced(catalog, motor):
    sc = catalog["sensor_fault"]
    types = [build_plan("sensor_fault", sc, motor, np.random.default_rng(i), scenario_id="X", variant=i)
             .sensor_faults[0].type for i in range(12)]
    assert sorted(set(types)) == sorted({s["type"] for s in sc["sensor_faults"]})
    assert all(types.count(t) == 2 for t in set(types))


def test_combined_scenario_has_primary_and_secondary(catalog, motor):
    plan = build_plan("heavy_load_restricted_cooling", catalog["heavy_load_restricted_cooling"], motor,
                      np.random.default_rng(0), scenario_id="X")
    assert plan.primary_condition == "overload" and plan.secondary_condition == "overheating"
    assert {f.condition for f in plan.faults} == {"overload", "overheating"}


def test_window_labels_use_overlap_threshold():
    plan = manual_plan(duration=10.0, faults=[{"type": "jam", "start": 4.0, "end": 5.0, "params": {"jam_torque_nm": 1}}],
                       sensor_faults=[{"type": "stuck_sensor", "channels": ["rpm"], "start": 8.0, "end": 9.0}])
    assert window_labels(plan, 3.5, 4.0, 0.5)["label_motor_condition"] == "normal"
    assert window_labels(plan, 3.75, 4.25, 0.5)["label_motor_condition"] == "jar_jam"     # exactly 50%
    assert window_labels(plan, 3.8, 4.3, 0.5)["label_motor_condition"] == "jar_jam"
    assert window_labels(plan, 3.0, 3.5, 0.5)["label_severity"] == "none"
    assert window_labels(plan, 4.0, 4.5, 0.5)["label_severity"] == "medium"
    lab = window_labels(plan, 8.0, 8.5, 0.5)
    assert lab["label_sensor_condition"] == "stuck_sensor" and lab["label_motor_condition"] == MotorCondition.NORMAL.value
