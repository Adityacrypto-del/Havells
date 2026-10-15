"""End-to-end: continuous simulator -> /telemetry ingestion -> quality -> windows -> features -> IF + XGBoost
-> storage + latest/history APIs, for two motors at once; plus replay of a saved recording."""
from __future__ import annotations

import copy
import time

import pytest
from fastapi.testclient import TestClient

from havells_monitor.backend.ingestion_api import create_app
from havells_monitor.ml import registry

from tests.test_pipeline_module1 import to_batches
from tests.conftest import manual_plan

needs_models = pytest.mark.skipif(not (registry.ROOT / "registry.json").exists(), reason="train models first")


def wait(cond, timeout=120.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if cond():
            return True
        time.sleep(0.1)
    return False


@pytest.fixture()
def client(tmp_path):
    app = create_app(db_path=":memory:", autostart=False, load_tsfm=False,
                     simulator_overrides={"time_scale": 0, "persistence": {"enabled": False},
                                          "motors": ["MOTOR_001", "MOTOR_002"],
                                          "program": {"mode": "continuous", "session_run_s": [6.0, 8.0], "session_off_s": [1.0, 2.0],
                                                      "scenario_weights": {"healthy": 1, "imbalance": 1},
                                                      "simulated_user_reset_after_s": 3.0}})
    with TestClient(app) as c:
        yield c


@needs_models
def test_simulator_to_prediction_for_two_motors(client):
    assert client.post("/api/v1/simulator/start", json={"seed": 5}).status_code == 200
    assert wait(lambda: client.get("/api/v1/health").json()["pipeline"]["stats"]["predictions"] >= 40)
    client.post("/api/v1/simulator/stop")
    for m in ("MOTOR_001", "MOTOR_002"):
        latest = client.get(f"/api/v1/motors/{m}/latest").json()
        p = latest["prediction"]
        assert p["motor_id"] == m and p["source"] == "synthetic" and p["status"] == "diagnostic_result_only"
        assert p["timestamp"] and p["data_quality"] in ("valid", "degraded", "invalid")
        assert set(p["model_versions"]) >= {"isolation_forest", "xgboost"}
        assert latest["waveform"]["phase_current_a"] and latest["reading"]["rpm"] is not None
        assert latest["ground_truth"] is not None and "ground_truth" not in p                  # truth kept apart
        hist = client.get(f"/api/v1/motors/{m}/history?limit=500").json()
        assert len(hist) >= 10 and all(h["motor_id"] == m for h in hist)
        assert all(h["run_id"].startswith(f"LIVE_{m}") for h in hist)                         # no cross-motor mixing
        ok = [h for h in hist if h["classifier_status"] == "ok"]
        assert ok and all(h["predicted_class"] for h in ok)
    st = client.get("/api/v1/models/status").json()
    assert st["models"]["xgboost"]["loaded"] and st["stream"]["errors"] == 0
    assert client.get("/api/v1/health").json()["pipeline"]["ready"]


@needs_models
def test_telemetry_endpoint_validates_and_acknowledges(client, run):
    res = run(manual_plan(duration=3.0), seed=3, safety=False)
    batches = to_batches(res, motor_id="MOTOR_002", run_id="EXT_RUN")
    ack = client.post("/api/v1/telemetry/batch", json=batches[0]).json()
    assert ack["status"] == "accepted" and ack["accepted_fast"] > 0
    bad = copy.deepcopy(batches[1])
    bad["motor_id"] = "MOTOR_999"
    assert client.post("/api/v1/telemetry/batch", json=bad).status_code == 422
    bad = copy.deepcopy(batches[1])
    bad["units"]["rpm"] = "Hz"
    assert client.post("/api/v1/telemetry/batch", json=bad).status_code == 422
    for b in batches[1:]:
        assert client.post("/api/v1/telemetry/batch", json=b).status_code == 200
    hist = client.get("/api/v1/motors/MOTOR_002/history?run_id=EXT_RUN").json()
    assert len(hist) == 5                                   # 3 s recording -> 5 one-second windows (0.5 s hop)


@needs_models
def test_replay_of_saved_recording(client):
    r = client.post("/api/v1/replay", json={"run_id": "RUN_00001", "speed": 0}).json()
    rid, mid = r["replay_run_id"], r["motor_id"]
    assert wait(lambda: len(client.get(f"/api/v1/motors/{mid}/history?run_id={rid}&limit=1000").json()) >= 10, 60)
    assert client.post("/api/v1/replay", json={"run_id": "NOPE"}).status_code == 422
