"""Ingestion service + live state used by the API and dashboard.

Every batch - from the HTTP endpoint, the in-process simulator, or a replay - goes
through ``IngestionService.ingest``: schema/unit/timestamp/motor-ID validation,
backend-side data-quality checks, storage, then live-state and alert updates.
No ML is run here yet; alerts come from simulated safety events and sensor health.
"""
from __future__ import annotations

import threading
from collections import deque
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Any, Iterable, Optional

from ..config import SensorProfile
from ..processing.data_quality import check_stream_readings
from ..schema import TelemetryBatch, utc_iso
from .storage import Storage


class IngestionError(ValueError):
    pass


def _jsonable(o: Any) -> Any:
    """model_dump(mode="python") -> JSON-safe dict with FIXED-WIDTH UTC timestamps, so that
    lexical order in SQLite equals time order (pydantic's own JSON drops a zero fraction)."""
    if isinstance(o, datetime):
        return utc_iso(o)
    if isinstance(o, Enum):
        return o.value
    if isinstance(o, dict):
        return {k: _jsonable(v) for k, v in o.items()}
    if isinstance(o, list):
        return [_jsonable(v) for v in o]
    return o


class LiveState:
    """Short in-memory history per motor for the dashboard (the database holds everything)."""

    def __init__(self, readings_len: int = 1800, windows_len: int = 480, events_len: int = 200) -> None:
        self.lock = threading.Lock()
        self.motors: dict[str, dict[str, Any]] = {}
        self.rl, self.wl, self.el = readings_len, windows_len, events_len

    def _m(self, motor_id: str) -> dict[str, Any]:
        if motor_id not in self.motors:
            self.motors[motor_id] = {"readings": deque(maxlen=self.rl), "windows": deque(maxlen=self.wl),
                                     "events": deque(maxlen=self.el), "alerts": deque(maxlen=50),
                                     "latest": None, "quality": None, "ground_truth": None, "last_snapshot": None,
                                     "run_id": None, "last_window_end": None, "batches": 0}
        return self.motors[motor_id]

    def update(self, b: dict[str, Any], backend_issues: list[str]) -> None:
        with self.lock:
            m = self._m(b["motor_id"])
            m["readings"].extend(b["readings"])
            f = b["features"]
            m["windows"].append({"t": b["window_end"], "quality": b["quality"]["label"],
                                 **{k: f.get(k) for k in ("vib_overall_rms_g", "vib_x_rms", "vib_y_rms", "vib_z_rms",
                                                          "vib_1x_g", "vib_x_kurtosis", "vib_env_bpfo_g",
                                                          "vib_hf_residual_g", "iph_rms_a", "rpm_mean",
                                                          "winding_temp_slope_c_min")}})
            for e in b["events"]:
                m["events"].appendleft(e)
                if e["severity"] in ("warning", "critical", "emergency") and e["type"] in (
                        "simulated_trip", "safety_warning", "start_rejected"):
                    m["alerts"].appendleft({**e, "kind": "safety"})
            failed = [c for c, q in b["quality"]["channels"].items() if q["state"] == "FAILED"]
            if failed and (m["quality"] is None or m["quality"]["label"] != b["quality"]["label"]):
                m["alerts"].appendleft({"timestamp": b["window_end"], "type": "sensor_fault", "severity": "warning",
                                        "message": f"sensor health FAILED: {', '.join(failed)} ({b['quality']['label']})",
                                        "kind": "sensor", "simulated": True, "data": {"channels": failed}})
            m["latest"] = b["readings"][-1] if b["readings"] else m["latest"]
            m["features"] = f
            m["quality"] = {**b["quality"], "backend_issues": backend_issues}
            m["ground_truth"] = b.get("ground_truth")
            if b.get("snapshot"):
                m["last_snapshot"] = {"trigger": b["snapshot"]["trigger"], "start": b["snapshot"]["start"]}
            m["run_id"] = b["run_id"]
            m["last_window_end"] = b["window_end"]
            m["batches"] += 1

    def since(self, motor_id: str, reading_ts: Optional[str], window_ts: Optional[str],
              max_readings: int = 1200, max_windows: int = 480) -> Optional[dict[str, Any]]:
        """Incremental view for the live dashboard: only items newer than the client's cursors.

        Timestamps are fixed-width UTC strings (see _jsonable), so string order equals time order."""
        with self.lock:
            m = self.motors.get(motor_id)
            if m is None:
                return None
            readings = [r for r in m["readings"] if reading_ts is None or r["timestamp"] > reading_ts][-max_readings:]
            windows = [w for w in m["windows"] if window_ts is None or w["t"] > window_ts][-max_windows:]
            return {"run_id": m["run_id"], "latest": m["latest"], "features": m.get("features"),
                    "quality": m["quality"], "readings": readings, "windows": windows,
                    "alerts": list(m["alerts"])[:20], "last_window_end": m["last_window_end"]}

    def view(self, motor_id: str, n_readings: int = 1200, n_windows: int = 240) -> Optional[dict[str, Any]]:
        with self.lock:
            m = self.motors.get(motor_id)
            if m is None:
                return None
            return {
                "motor_id": motor_id, "run_id": m["run_id"], "batches": m["batches"],
                "last_window_end": m["last_window_end"], "latest": m["latest"], "features": m.get("features"),
                "quality": m["quality"], "ground_truth": m["ground_truth"], "last_snapshot": m["last_snapshot"],
                "readings": list(m["readings"])[-n_readings:], "windows": list(m["windows"])[-n_windows:],
                "events": list(m["events"])[:60], "alerts": list(m["alerts"])[:20],
            }


class IngestionService:
    def __init__(self, storage: Storage, *, known_motors: Iterable[str] = (), allow_unknown_motors: bool = False,
                 sensors: Optional[SensorProfile] = None, stream_rate_hz: Optional[float] = 10.0,
                 max_future_s: float = 300.0) -> None:
        self.storage = storage
        self.known = set(known_motors)
        self.allow_unknown = allow_unknown_motors
        self.sensors = sensors
        self.stream_rate_hz = stream_rate_hz
        self.max_future_s = max_future_s
        self.live = LiveState()
        self.stats = {"accepted": 0, "duplicates": 0, "rejected": 0}
        self._last_end: dict[tuple[str, str], datetime] = {}
        self._lock = threading.Lock()

    def ingest(self, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            batch = TelemetryBatch.model_validate(payload)
        except Exception:
            with self._lock:
                self.stats["rejected"] += 1
            raise
        if not self.allow_unknown and batch.motor_id not in self.known:
            with self._lock:
                self.stats["rejected"] += 1
            raise IngestionError(f"unknown motor_id {batch.motor_id!r}")
        now = datetime.now(timezone.utc)
        # Device clocks must not run ahead. Simulated clocks may (time_scale > 1), so only check real devices.
        if batch.source == "device" and batch.window_end > now + timedelta(seconds=self.max_future_s):
            with self._lock:
                self.stats["rejected"] += 1
            raise IngestionError("window_end is in the future")
        for r in batch.readings:
            if not (batch.window_start - timedelta(seconds=1) <= r.timestamp <= batch.window_end + timedelta(seconds=1)):
                with self._lock:
                    self.stats["rejected"] += 1
                raise IngestionError("reading timestamp outside the batch window")
        b = _jsonable(batch.model_dump(mode="python"))
        issues = check_stream_readings([r.model_dump() for r in batch.readings], self.sensors, self.stream_rate_hz)
        key = (batch.motor_id, batch.run_id)
        with self._lock:
            last = self._last_end.get(key)
            if last is not None and batch.window_start < last - timedelta(seconds=0.05):
                issues.append("out_of_order_batch")
            self._last_end[key] = max(last, batch.window_end) if last else batch.window_end
        bid = self.storage.store_batch(b, utc_iso(now), issues)
        if bid is None:
            with self._lock:
                self.stats["duplicates"] += 1
            return {"status": "duplicate", "batch_seq": batch.batch_seq}
        self.live.update(b, issues)
        with self._lock:
            self.stats["accepted"] += 1
        return {"status": "accepted", "batch_id": bid, "batch_seq": batch.batch_seq,
                "edge_quality": batch.quality.label.value, "backend_quality_issues": issues}
