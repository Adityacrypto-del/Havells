"""Live monitoring dashboard integration: /api/v1/monitor feed, cursors, controls, data-quality surfacing,
TSFM-optional operation and frontend/backend contract compatibility."""
from __future__ import annotations

import re
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from havells_monitor.backend.ingestion_api import create_app
from havells_monitor.ml import registry
from havells_monitor.schema import UNITS

needs_models = pytest.mark.skipif(not (registry.ROOT / "registry.json").exists(), reason="train models first")
FRONTEND = Path(__file__).resolve().parents[1] / "website" / "src" / "lib" / "monitor.ts"


def wait(cond, timeout=120.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if cond():
            return True
        time.sleep(0.1)
    return False


@pytest.fixture()
def client():
    app = create_app(db_path=":memory:", autostart=False, load_tsfm=False,
                     simulator_overrides={"time_scale": 0, "persistence": {"enabled": False},
                                          "motors": ["MOTOR_001", "MOTOR_002"],
                                          "program": {"mode": "continuous", "session_run_s": [8.0, 10.0], "session_off_s": [1.0, 2.0],
                                                      "scenario_weights": {"healthy": 1}, "simulated_user_reset_after_s": None}})
    with TestClient(app) as c:
        yield c


def preds_ok(c, motor="MOTOR_001", n=5):
    r = c.get(f"/api/v1/monitor/{motor}").json()
    return len([p for p in r["predictions"] if p["classification"]["status"] == "ok"]) >= n


@needs_models
def test_monitor_feed_schema_and_cursors(client):
    assert client.post("/api/v1/simulator/start", json={"seed": 3}).status_code == 200
    assert wait(lambda: preds_ok(client))
    r = client.get("/api/v1/monitor/MOTOR_001").json()
    assert r["synthetic"] is True and r["motor_id"] == "MOTOR_001" and set(r["configured_motors"]) == {"MOTOR_001", "MOTOR_002"}
    assert r["readings"] and r["windows"] and r["predictions"] and r["events"]
    assert r["units"] == UNITS
    assert all(set(UNITS) - {"vibration_x_g", "vibration_y_g", "vibration_z_g", "phase_current_a"} <= set(x) for x in r["readings"])
    p = r["predictions"][-1]
    assert {"anomaly", "classification", "data_quality", "model_versions", "timestamp", "window_id"} <= set(p)
    assert "ground_truth" not in r and "ground_truth" not in p and "truth" not in str(list(p))     # operator view: no simulator truth
    assert r["waveform"]["vibration_x_g"] and r["waveform"]["rate_hz"] == 3200
    # timestamps strictly increasing and run ids consistent
    ts = [x["timestamp"] for x in r["readings"]]
    assert ts == sorted(ts) and len(set(ts)) == len(ts)
    assert all(x["run_id"] == p["run_id"] or x["run_id"].startswith("LIVE_MOTOR_001") for x in r["predictions"])
    # cursors: next poll returns only newer items, never duplicates
    c = r["cursors"]
    time.sleep(1.0)
    r2 = client.get("/api/v1/monitor/MOTOR_001", params={k: v for k, v in c.items() if v}).json()
    assert all(x["timestamp"] > c["since_reading"] for x in r2["readings"])
    assert all(x["t"] > c["since_window"] for x in r2["windows"])
    assert all(x["timestamp"] > c["since_prediction"] for x in r2["predictions"])
    assert all(e["id"] > c["since_event"] for e in r2["events"])
    # a repeated (stale) cursor reply is identical-or-newer, so the client can de-duplicate safely
    client.post("/api/v1/simulator/stop")


@needs_models
def test_motors_are_isolated_and_unknown_motor_rejected(client):
    client.post("/api/v1/simulator/start", json={})
    assert wait(lambda: preds_ok(client, "MOTOR_002", 2) and preds_ok(client, "MOTOR_001", 2))
    for m in ("MOTOR_001", "MOTOR_002"):
        r = client.get(f"/api/v1/monitor/{m}").json()
        assert all(p["motor_id"] == m for p in r["predictions"])
        assert all(e["run_id"] is None or m in e["run_id"] for e in r["events"])
    assert client.get("/api/v1/monitor/MOTOR_999").status_code == 404
    assert client.get("/api/v1/monitor/MOTOR_001", params={"since_event": -1}).status_code == 422
    # malformed cursor values do not break the feed (they just filter everything out)
    assert client.get("/api/v1/monitor/MOTOR_001", params={"since_reading": "zzz"}).json()["readings"] == []
    client.post("/api/v1/simulator/stop")


@needs_models
def test_data_quality_failure_blocks_models_and_is_reported(client):
    client.post("/api/v1/simulator/start", json={"scenario": "healthy"})
    assert wait(lambda: preds_ok(client, n=2))
    assert client.post("/api/v1/simulator/sensor-fault?motor_id=MOTOR_001",
                       json={"type": "sensor_disconnect", "channels": ["vibration_x_g", "vibration_y_g", "vibration_z_g"],
                             "duration_s": 4}).status_code == 200

    def blocked():
        ps = client.get("/api/v1/monitor/MOTOR_001").json()["predictions"]
        # the onset window is only partly disconnected (reads as stuck/clipped); full windows are labelled disconnect
        return any(p["data_quality_label"] == "sensor_disconnect" and p["classification"]["status"] == "not_run" for p in ps)
    assert wait(blocked, 60)
    ps = client.get("/api/v1/monitor/MOTOR_001").json()["predictions"]
    bad = [p for p in ps if p["data_quality"] == "invalid"]
    assert all(p["anomaly"]["status"] == "not_run" and "FAILED" in (p["classification"]["reason"] or "") for p in bad)
    assert any(f["code"] == "sensor_disconnect" for p in bad for f in p["data_quality_flags"])
    client.post("/api/v1/simulator/stop")


@needs_models
def test_simulation_controls_reflected_in_feed(client):
    st = lambda: client.get("/api/v1/monitor/MOTOR_001").json()["simulator"]  # noqa: E731
    assert st()["state"] == "not_started"
    assert client.post("/api/v1/simulator/reset?motor_id=MOTOR_001").status_code == 409        # nothing to reset
    assert client.post("/api/v1/simulator/start", json={"motor_id": "MOTOR_001"}).status_code == 200
    assert wait(lambda: st()["state"] == "running")
    assert client.post("/api/v1/simulator/scenario?motor_id=MOTOR_001", json={"scenario": "jar_jam"}).status_code == 200
    assert wait(lambda: st()["tripped"] is True, 90)                                             # deterministic Loop 1 trip
    assert st()["trip_rule"] in ("stall_jam", "rpm_collapse")
    evs = client.get("/api/v1/monitor/MOTOR_001").json()["events"]
    assert any(e["type"] == "simulated_trip" for e in evs)
    assert client.post("/api/v1/simulator/reset?motor_id=MOTOR_001").status_code == 200
    assert wait(lambda: st()["tripped"] is False)
    assert client.post("/api/v1/simulator/pause?motor_id=MOTOR_001").status_code == 200
    assert wait(lambda: st()["state"] == "paused")
    assert client.post("/api/v1/simulator/resume?motor_id=MOTOR_001").status_code == 200
    assert wait(lambda: st()["state"] == "running")
    assert client.post("/api/v1/simulator/stop?motor_id=MOTOR_001").status_code == 200
    assert wait(lambda: st()["state"] == "stopped")
    assert client.get("/api/v1/monitor/MOTOR_002").json()["simulator"]["state"] == "not_started"   # other motor untouched


@needs_models
def test_pipeline_runs_without_tsfm(client):
    client.post("/api/v1/simulator/start", json={})
    assert wait(lambda: preds_ok(client, n=2))
    r = client.get("/api/v1/monitor/MOTOR_001").json()
    assert r["models"]["tsfm"]["loaded"] is False and r["models"]["xgboost"]["loaded"] is True
    assert all(p["tsfm"] is None or p["tsfm"]["status"] in ("unavailable", "not_run", "skipped") for p in r["predictions"])
    client.post("/api/v1/simulator/stop")


@needs_models
def test_frontend_contract_matches_backend(client):
    """Every field the dashboard's TypeScript MonitorReply interface reads exists in the real backend reply."""
    src = FRONTEND.read_text(encoding="utf-8")
    block = re.search(r"interface MonitorReply \{(.*?)\n\}", src, re.S).group(1)
    fields = re.findall(r"^\s{2}(\w+)\??:", block, re.M)
    pred_block = re.search(r"export interface Prediction \{(.*?)\n\}", src, re.S).group(1)
    pred_fields = re.findall(r"^\s{2}(\w+)\??:", pred_block, re.M)
    assert len(fields) > 10 and len(pred_fields) > 8
    client.post("/api/v1/simulator/start", json={})
    assert wait(lambda: preds_ok(client, n=1))
    r = client.get("/api/v1/monitor/MOTOR_001").json()
    assert not [f for f in fields if f not in r]
    assert not [f for f in pred_fields if f not in r["predictions"][-1]]
    client.post("/api/v1/simulator/stop")
