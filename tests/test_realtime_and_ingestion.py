"""Continuous simulator, transport buffering, and the ingestion API."""
from __future__ import annotations

import copy
import json
import time
from datetime import datetime

import httpx
import pytest
from fastapi.testclient import TestClient

from havells_monitor.backend.ingestion_api import create_app
from havells_monitor.config import load_yaml
from havells_monitor.schema import TelemetryBatch
from havells_monitor.synthetic_data.realtime_simulator import RealtimeSimulator
from havells_monitor.synthetic_data.transport import HttpSink, ListSink


@pytest.fixture()
def sim_cfg(tmp_path):
    cfg = load_yaml("config/simulator.yaml")
    cfg.update(time_scale=0, seed=5)
    cfg["persistence"] = {"enabled": True, "dir": str(tmp_path / "live")}
    cfg["program"] = dict(cfg["program"], session_run_s=[6.0, 8.0], session_off_s=[1.0, 2.0])
    return cfg


def run_until(sim: RealtimeSimulator, cond, timeout=60.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if cond():
            return True
        time.sleep(0.02)
    return False


def test_simulator_streams_valid_continuous_batches(sim_cfg, tmp_path):
    sink = ListSink()
    sim = RealtimeSimulator(sim_cfg, sink)
    sim.start()
    assert run_until(sim, lambda: len(sink.batches) >= 60)
    sim.stop()
    batches = [TelemetryBatch.model_validate(b) for b in sink.batches[:60]]
    assert [b.batch_seq for b in batches] == list(range(60))
    for a, b in zip(batches, batches[1:]):
        assert a.window_end == b.window_start                   # continuous simulated time
    assert all(b.synthetic and b.source == "simulator" for b in batches)
    assert all(b.ground_truth is not None for b in batches)
    assert not any(k.startswith(("gt_", "label_")) for b in batches for k in b.features)
    phases = {r.operating_phase.value for b in batches for r in b.readings}
    assert {"off", "startup", "steady"} <= phases                 # a full session ran without manual action
    session = next((tmp_path / "live").iterdir())
    lines = (session / "batches.jsonl").read_text().splitlines()
    assert len(lines) >= 60 and json.loads(lines[0])["batch_seq"] == 0


def test_manual_fault_changes_ground_truth_and_trip_needs_manual_reset(sim_cfg):
    sim_cfg["program"]["simulated_user_reset_after_s"] = None
    sim_cfg["initial_scenario"] = "healthy"
    sink = ListSink()
    sim = RealtimeSimulator(sim_cfg, sink)
    sim.start()
    assert run_until(sim, lambda: sim.get_status().get("phase") == "steady")
    sim.command("inject_fault", type="imbalance", params={"unbalance_multiplier": 4.0}, ramp_s=0.0)
    assert run_until(sim, lambda: sink.batches[-1]["ground_truth"]["motor_condition"] == "imbalance")
    sim.command("emergency_trip")
    assert run_until(sim, lambda: sim.get_status().get("tripped"))
    n = len(sink.batches)
    assert run_until(sim, lambda: len(sink.batches) > n + 40)        # 20+ simulated seconds later...
    assert sim.get_status()["tripped"] and sim.get_status()["phase"] == "tripped"   # ...still stopped
    snaps = [b["snapshot"] for b in sink.batches if b["snapshot"]]
    assert any(s["trigger"] == "trip" for s in snaps)
    sim.command("reset")
    assert run_until(sim, lambda: not sim.get_status()["tripped"])
    assert run_until(sim, lambda: sim.get_status().get("phase") in ("startup", "steady"))
    sim.stop()
    types = [e["type"] for b in sink.batches for e in b["events"]]
    assert "simulated_trip" in types and "manual_reset" in types


def test_pause_and_resume(sim_cfg):
    sink = ListSink()
    sim = RealtimeSimulator(sim_cfg, sink)
    sim.start()
    assert run_until(sim, lambda: len(sink.batches) > 5)
    sim.pause()
    assert run_until(sim, lambda: sim.get_status()["state"] == "paused")   # in-flight window may finish first under load
    n = len(sink.batches)
    time.sleep(0.3)
    assert len(sink.batches) == n and sim.get_status()["state"] == "paused"
    sim.resume()
    assert run_until(sim, lambda: len(sink.batches) > n + 3)
    sim.stop()


def test_http_sink_spools_offline_and_flushes_in_order(tmp_path):
    received, online = [], {"v": False}

    def handler(request: httpx.Request) -> httpx.Response:
        if not online["v"]:
            raise httpx.ConnectError("backend down")
        received.append(json.loads(request.content)["batch_seq"])
        return httpx.Response(200, json={"status": "accepted"})

    sink = HttpSink("http://backend/api", buffer_dir=tmp_path, client=httpx.Client(transport=httpx.MockTransport(handler)))
    for i in range(3):
        assert sink.send({"batch_seq": i}) is False
    assert sink.stats["buffered"] == 3 and sink.stats["online"] is False
    online["v"] = True
    assert sink.send({"batch_seq": 3}) is True
    assert received == [0, 1, 2, 3] and sink.stats["buffered"] == 0


# --------------------------------------------------------------------- API
@pytest.fixture()
def client():
    app = create_app(db_path=":memory:", autostart=False)
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def batch(sim_cfg):
    sink = ListSink()
    sim = RealtimeSimulator(dict(sim_cfg, persistence={"enabled": False}), sink)
    sim.start()
    run_until(sim, lambda: len(sink.batches) >= 12)
    sim.stop()
    return sink.batches[11]


def test_ingest_accepts_valid_and_is_idempotent(client, batch):
    r = client.post("/api/v1/ingest/batch", json=batch)
    assert r.status_code == 200 and r.json()["status"] == "accepted"
    r2 = client.post("/api/v1/ingest/batch", json=batch)
    assert r2.json()["status"] == "duplicate"
    live = client.get("/api/v1/motors/MOTOR_001/live").json()
    assert live["batches"] == 1 and live["ground_truth"] is not None
    assert len(client.get("/api/v1/motors/MOTOR_001/readings").json()) == len(batch["readings"])
    assert client.get("/api/v1/health").json()["storage"]["ground_truth"] == 1


@pytest.mark.parametrize("mutate,fragment", [
    (lambda b: b.update(motor_id="MOTOR_999"), "unknown motor_id"),
    (lambda b: b["units"].update(winding_temp_c="degF"), "winding_temp_c"),
    (lambda b: b.update(schema_version="2.0.0"), "schema_version"),
    (lambda b: b.update(synthetic=False), "synthetic"),
    (lambda b: b["features"].update(gt_motor_condition=1.0), "ground-truth"),
    (lambda b: b["readings"].reverse(), "strictly increasing"),
    (lambda b: b.update(unexpected_field=1), "extra"),
    (lambda b: b["readings"][0].update(operating_phase="flying"), "operating_phase"),
])
def test_ingest_rejects_invalid(client, batch, mutate, fragment):
    b = copy.deepcopy(batch)
    mutate(b)
    r = client.post("/api/v1/ingest/batch", json=b)
    assert r.status_code == 422
    assert fragment.lower() in json.dumps(r.json()).lower()


def test_api_controls_in_process_simulator_and_serves_dashboard(tmp_path):
    app = create_app(db_path=":memory:", autostart=False,
                     simulator_overrides={"time_scale": 0, "persistence": {"enabled": False}})
    with TestClient(app) as c:
        assert c.post("/api/v1/simulator/fault", json={"type": "jam"}).status_code == 409   # not running yet
        assert c.post("/api/v1/simulator/start", json={"scenario": "overload", "seed": 3}).status_code == 200
        assert c.post("/api/v1/simulator/start", json={}).status_code == 409                # already running
        assert run_until(None, lambda: c.get("/api/v1/health").json()["ingestion"]["accepted"] > 20)
        assert c.post("/api/v1/simulator/sensor-fault", json={"type": "noise_burst", "channels": ["vibration_x_g"],
                                                               "duration_s": 2}).status_code == 200
        assert c.post("/api/v1/simulator/sensor-fault", json={"type": "noise_burst", "channels": ["bogus"]}).status_code == 422
        assert c.post("/api/v1/simulator/scenario", json={"scenario": "nope"}).status_code == 422
        assert c.post("/api/v1/simulator/pause").status_code == 200
        assert c.post("/api/v1/simulator/resume").status_code == 200
        live = c.get("/api/v1/motors/MOTOR_001/live").json()
        assert live["readings"] and live["windows"]
        assert c.get("/api/v1/health").json()["ingestion"]["rejected"] == 0
        assert c.post("/api/v1/simulator/stop").status_code == 200
        html = c.get("/").text
        assert "SYNTHETIC DATA" in html


def test_stored_timestamps_are_fixed_width_so_order_is_chronological(client, batch):
    import re
    b = copy.deepcopy(batch)
    b["events"] = [
        {"timestamp": b["window_start"][:19] + "Z", "type": "a", "severity": "info", "message": "", "data": {}},
        {"timestamp": b["window_start"][:19] + ".199Z", "type": "b", "severity": "info", "message": "", "data": {}},
    ]
    assert client.post("/api/v1/ingest/batch", json=b).status_code == 200
    ev = client.get("/api/v1/motors/MOTOR_001/events").json()
    assert [e["type"] for e in ev[:2]] == ["b", "a"]                  # newest first
    pat = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
    assert all(pat.match(r["ts"]) for r in client.get("/api/v1/motors/MOTOR_001/readings").json())
