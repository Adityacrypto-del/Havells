from __future__ import annotations

import numpy as np
import pytest

from havells_monitor.config import Configs, load_configs, load_yaml
from havells_monitor.synthetic_data.motor_state import Command
from havells_monitor.synthetic_data.recording import simulate_recording
from havells_monitor.synthetic_data.scenario_scheduler import (FaultInterval, RecordingPlan, SensorFaultInterval,
                                                               build_plan, scenario_catalog)
from havells_monitor.schema import FAULT_TYPE_TO_CONDITION


@pytest.fixture(scope="session")
def dataset_cfg() -> dict:
    return load_yaml("config/dataset.yaml")


@pytest.fixture(scope="session")
def configs(dataset_cfg) -> Configs:
    return load_configs(dataset_cfg)


@pytest.fixture(scope="session")
def catalog(configs):
    return scenario_catalog(configs.scenarios, include_combined=True)


@pytest.fixture(scope="session")
def motor(configs):
    return configs.motors["MOTOR_001"]


def manual_plan(*, duration=8.0, speed=20000.0, load="medium", mode="wet_grinding", faults=(), sensor_faults=(),
                start=0.5, ramp=1.0, ambient=30.0, init_temp=40.0, severity="medium", name="manual") -> RecordingPlan:
    """A fully specified plan for precise tests (no random sampling)."""
    cmds = [Command(start, "start", {"target_rpm": speed, "ramp_s": ramp})]
    fis, sfis = [], []
    for f in faults:
        cond = FAULT_TYPE_TO_CONDITION[f["type"]].value
        fis.append(FaultInterval(f["type"], cond, f["start"], f.get("end", duration), f.get("ramp_s", 0.0), f["params"]))
        cmds.append(Command(f["start"], "fault_on", {"type": f["type"], "params": f["params"], "ramp_s": f.get("ramp_s", 0.0)}))
        if f.get("end", duration) < duration:
            cmds.append(Command(f["end"], "fault_off", {"type": f["type"]}))
    for f in sensor_faults:
        sfis.append(SensorFaultInterval(f["type"], f["channels"], f["start"], f.get("end", duration), f.get("params", {})))
        cmds.append(Command(f["start"], "sensor_fault_on", {"type": f["type"], "channels": f["channels"],
                                                             "params": f.get("params", {})}))
        if f.get("end", duration) < duration:
            cmds.append(Command(f["end"], "sensor_fault_off", {"type": f["type"]}))
    cmds.sort(key=lambda c: c.t)
    primary = fis[0].condition if fis else "normal"
    return RecordingPlan(name, name.upper(), "test", primary, "none", severity if fis else "none", mode, speed, load,
                         ambient, init_temp, duration, start, ramp, cmds, fis, sfis)


@pytest.fixture(scope="session")
def run(configs, motor):
    def _run(plan, seed=1, safety=True, motor_id=None):
        m = configs.motors[motor_id] if motor_id else motor
        return simulate_recording(plan, m, configs.sensors, seed=seed, run_id="RUN_TEST",
                                  safety_rules=configs.safety_rules if safety else None)
    return _run


@pytest.fixture(scope="session")
def sampled(configs, catalog, motor):
    def _sample(name, seed=0, **kw):
        return build_plan(name, catalog[name], motor, np.random.default_rng(seed), scenario_id=name.upper(), **kw)
    return _sample
