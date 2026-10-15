"""SQLite persistence for ingested telemetry.

Raw readings, extracted features, quality reports, events, waveform snapshots and
ground truth live in SEPARATE tables. Ground truth is stored only for evaluation
and must never be joined into model inputs.
Ingestion is idempotent on (motor_id, run_id, batch_seq) so spooled batches can be
re-sent safely.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from typing import Any, Optional

from ..schema import SLOW_SIGNALS

SCHEMA = f"""
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS motors (
    motor_id TEXT PRIMARY KEY, first_seen TEXT, last_seen TEXT, synthetic INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    motor_id TEXT NOT NULL, run_id TEXT NOT NULL, batch_seq INTEGER NOT NULL,
    window_start TEXT NOT NULL, window_end TEXT NOT NULL, received_at TEXT NOT NULL,
    source TEXT NOT NULL, synthetic INTEGER NOT NULL, schema_version TEXT NOT NULL,
    edge_quality_label TEXT, backend_quality_issues TEXT,
    UNIQUE (motor_id, run_id, batch_seq)
);
CREATE TABLE IF NOT EXISTS readings (
    batch_id INTEGER NOT NULL, motor_id TEXT NOT NULL, run_id TEXT NOT NULL, ts TEXT NOT NULL,
    {", ".join(f"{s} REAL" for s in SLOW_SIGNALS)},
    operating_phase TEXT, operating_mode TEXT, run_time_s REAL
);
CREATE INDEX IF NOT EXISTS ix_readings_motor_ts ON readings (motor_id, ts);
CREATE TABLE IF NOT EXISTS features (
    batch_id INTEGER NOT NULL, motor_id TEXT NOT NULL, run_id TEXT NOT NULL,
    window_start TEXT NOT NULL, window_end TEXT NOT NULL, quality_label TEXT, quality_json TEXT, features_json TEXT
);
CREATE INDEX IF NOT EXISTS ix_features_motor_ts ON features (motor_id, window_start);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, motor_id TEXT NOT NULL, run_id TEXT,
    ts TEXT NOT NULL, type TEXT NOT NULL, severity TEXT NOT NULL, message TEXT, data_json TEXT, simulated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_events_motor_ts ON events (motor_id, ts);
CREATE TABLE IF NOT EXISTS ground_truth (
    batch_id INTEGER NOT NULL, motor_id TEXT NOT NULL, run_id TEXT NOT NULL, window_start TEXT NOT NULL,
    scenario_id TEXT, scenario_name TEXT, motor_condition TEXT, secondary_condition TEXT,
    sensor_condition TEXT, severity TEXT, load_factor REAL, true_winding_temp_c REAL
);
CREATE TABLE IF NOT EXISTS pipeline_windows (
    window_id TEXT PRIMARY KEY, motor_id TEXT NOT NULL, run_id TEXT NOT NULL, ts_start TEXT, ts_end TEXT,
    start_s REAL, end_s REAL, operating_mode TEXT, operating_phase TEXT, quality_state TEXT, quality_label TEXT,
    quality_json TEXT, features_json TEXT, feature_version TEXT
);
CREATE INDEX IF NOT EXISTS ix_pw_motor_ts ON pipeline_windows (motor_id, ts_end);
CREATE TABLE IF NOT EXISTS predictions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, window_id TEXT NOT NULL, motor_id TEXT NOT NULL, run_id TEXT NOT NULL,
    ts TEXT, data_quality TEXT, anomaly_status TEXT, is_anomaly INTEGER, anomaly_score REAL,
    classifier_status TEXT, predicted_class TEXT, confidence REAL, model_versions_json TEXT, result_json TEXT
);
CREATE INDEX IF NOT EXISTS ix_pred_motor_ts ON predictions (motor_id, ts);
CREATE TABLE IF NOT EXISTS window_ground_truth (
    window_id TEXT PRIMARY KEY, motor_id TEXT NOT NULL, run_id TEXT NOT NULL, motor_condition TEXT,
    sensor_condition TEXT, scenario_id TEXT, scenario_name TEXT, severity TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, motor_id TEXT NOT NULL, run_id TEXT,
    trigger TEXT, start TEXT, rate_hz REAL, signals_json TEXT
);
"""


def _js(o: Any) -> Any:
    """JSON fallback for numpy scalars / NaN inside quality and feature dicts."""
    try:
        import numpy as np
        if isinstance(o, np.generic):
            return o.item()
    except ImportError:
        pass
    return str(o)


class Storage:
    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(self.path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        with self.lock:
            self.conn.executescript(SCHEMA)

    def close(self) -> None:
        with self.lock:
            self.conn.close()

    def store_batch(self, b: dict[str, Any], received_at: str, backend_issues: list[str]) -> Optional[int]:
        """Insert one validated batch. Returns batch id, or None if it was a duplicate."""
        with self.lock, self.conn:
            cur = self.conn.execute(
                "INSERT OR IGNORE INTO batches (motor_id, run_id, batch_seq, window_start, window_end, received_at, source,"
                " synthetic, schema_version, edge_quality_label, backend_quality_issues) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (b["motor_id"], b["run_id"], b["batch_seq"], b["window_start"], b["window_end"], received_at, b["source"],
                 int(b["synthetic"]), b["schema_version"], b["quality"]["label"], json.dumps(backend_issues)))
            if cur.rowcount == 0:
                return None
            bid = cur.lastrowid
            self.conn.execute(
                "INSERT INTO motors (motor_id, first_seen, last_seen, synthetic) VALUES (?,?,?,?) "
                "ON CONFLICT(motor_id) DO UPDATE SET last_seen=excluded.last_seen",
                (b["motor_id"], received_at, received_at, int(b["synthetic"])))
            cols = ["batch_id", "motor_id", "run_id", "ts", *SLOW_SIGNALS, "operating_phase", "operating_mode", "run_time_s"]
            self.conn.executemany(
                f"INSERT INTO readings ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                [(bid, b["motor_id"], b["run_id"], r["timestamp"], *[r.get(s) for s in SLOW_SIGNALS],
                  r["operating_phase"], r["operating_mode"], r["run_time_s"]) for r in b["readings"]])
            self.conn.execute(
                "INSERT INTO features VALUES (?,?,?,?,?,?,?,?)",
                (bid, b["motor_id"], b["run_id"], b["window_start"], b["window_end"], b["quality"]["label"],
                 json.dumps(b["quality"]), json.dumps(b["features"])))
            self.conn.executemany(
                "INSERT INTO events (batch_id, motor_id, run_id, ts, type, severity, message, data_json, simulated)"
                " VALUES (?,?,?,?,?,?,?,?,?)",
                [(bid, b["motor_id"], b["run_id"], e["timestamp"], e["type"], e["severity"], e["message"],
                  json.dumps(e["data"]), int(e["simulated"])) for e in b["events"]])
            gt = b.get("ground_truth")
            if gt:
                self.conn.execute(
                    "INSERT INTO ground_truth VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (bid, b["motor_id"], b["run_id"], b["window_start"], gt["scenario_id"], gt["scenario_name"],
                     gt["motor_condition"], gt.get("secondary_condition"), gt["sensor_condition"], gt["severity"],
                     gt.get("load_factor"), gt.get("true_winding_temp_c")))
            snap = b.get("snapshot")
            if snap:
                self.conn.execute(
                    "INSERT INTO snapshots (batch_id, motor_id, run_id, trigger, start, rate_hz, signals_json)"
                    " VALUES (?,?,?,?,?,?,?)",
                    (bid, b["motor_id"], b["run_id"], snap["trigger"], snap["start"], snap["rate_hz"],
                     json.dumps(snap["signals"])))
            return bid

    def store_pipeline_window(self, rec: dict[str, Any], res: dict[str, Any], gt: Optional[dict[str, Any]]) -> None:
        """Window features/quality, model result and ground truth go to three separate tables."""
        q = rec["quality"]
        a = res.get("anomaly_detection") or {}
        c = res.get("fault_classification") or {}
        with self.lock, self.conn:
            self.conn.execute(
                "INSERT OR REPLACE INTO pipeline_windows VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rec["window_id"], rec["motor_id"], rec["run_id"], rec.get("timestamp_start"), rec.get("timestamp_end"),
                 rec["start_s"], rec["end_s"], rec.get("operating_mode"), rec.get("operating_phase"), q["state"], q["label"],
                 json.dumps(q, default=_js), json.dumps(rec["features"], default=_js), rec.get("feature_version")))
            self.conn.execute(
                "INSERT INTO predictions (window_id, motor_id, run_id, ts, data_quality, anomaly_status, is_anomaly, anomaly_score,"
                " classifier_status, predicted_class, confidence, model_versions_json, result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rec["window_id"], rec["motor_id"], rec["run_id"], res.get("timestamp"), res.get("data_quality"), a.get("status"),
                 None if a.get("is_anomaly") is None else int(bool(a["is_anomaly"])), a.get("anomaly_score"),
                 c.get("status"), c.get("predicted_class"), c.get("confidence"),
                 json.dumps(res.get("model_versions")), json.dumps(res, default=_js)))
            if gt:
                self.conn.execute(
                    "INSERT OR REPLACE INTO window_ground_truth VALUES (?,?,?,?,?,?,?,?)",
                    (rec["window_id"], rec["motor_id"], rec["run_id"], gt.get("motor_condition"), gt.get("sensor_condition"),
                     gt.get("scenario_id"), gt.get("scenario_name"), gt.get("severity")))

    def prediction_history(self, motor_id: str, limit: int = 200, run_id: Optional[str] = None) -> list[dict[str, Any]]:
        sql, args = "SELECT * FROM predictions WHERE motor_id=?", [motor_id]
        if run_id:
            sql += " AND run_id=?"
            args.append(run_id)
        rows = self._rows(sql + " ORDER BY id DESC LIMIT ?", (*args, limit))
        for r in rows:
            r["result"] = json.loads(r.pop("result_json") or "{}")
            r["model_versions"] = json.loads(r.pop("model_versions_json") or "{}")
            r["is_anomaly"] = None if r["is_anomaly"] is None else bool(r["is_anomaly"])
        return rows

    def window_ground_truth(self, motor_id: str, limit: int = 200) -> list[dict[str, Any]]:
        return self._rows("SELECT g.*, w.ts_end FROM window_ground_truth g JOIN pipeline_windows w USING (window_id) "
                          "WHERE g.motor_id=? ORDER BY w.ts_end DESC LIMIT ?", (motor_id, limit))

    def _rows(self, sql: str, args: tuple) -> list[dict[str, Any]]:
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    def motors(self) -> list[dict[str, Any]]:
        return self._rows("SELECT * FROM motors ORDER BY motor_id", ())

    def readings(self, motor_id: str, limit: int = 600, since: Optional[str] = None) -> list[dict[str, Any]]:
        if since:
            return self._rows("SELECT * FROM readings WHERE motor_id=? AND ts>? ORDER BY ts LIMIT ?", (motor_id, since, limit))
        rows = self._rows("SELECT * FROM readings WHERE motor_id=? ORDER BY ts DESC LIMIT ?", (motor_id, limit))
        return rows[::-1]

    def features(self, motor_id: str, limit: int = 240) -> list[dict[str, Any]]:
        rows = self._rows("SELECT * FROM features WHERE motor_id=? ORDER BY window_start DESC LIMIT ?", (motor_id, limit))
        for r in rows:
            r["features"] = json.loads(r.pop("features_json"))
            r["quality"] = json.loads(r.pop("quality_json"))
        return rows[::-1]

    def events(self, motor_id: str, limit: int = 200, type_: Optional[str] = None) -> list[dict[str, Any]]:
        sql, args = "SELECT * FROM events WHERE motor_id=?", [motor_id]
        if type_:
            sql += " AND type=?"
            args.append(type_)
        rows = self._rows(sql + " ORDER BY ts DESC, id DESC LIMIT ?", (*args, limit))
        for r in rows:
            r["data"] = json.loads(r.pop("data_json") or "{}")
            r["simulated"] = bool(r["simulated"])
        return rows

    def ground_truth(self, motor_id: str, limit: int = 240) -> list[dict[str, Any]]:
        return self._rows("SELECT * FROM ground_truth WHERE motor_id=? ORDER BY window_start DESC LIMIT ?", (motor_id, limit))[::-1]

    def snapshots(self, motor_id: str, limit: int = 20) -> list[dict[str, Any]]:
        return self._rows("SELECT id, batch_id, motor_id, run_id, trigger, start, rate_hz FROM snapshots "
                          "WHERE motor_id=? ORDER BY id DESC LIMIT ?", (motor_id, limit))

    def snapshot(self, snap_id: int) -> Optional[dict[str, Any]]:
        rows = self._rows("SELECT * FROM snapshots WHERE id=?", (snap_id,))
        if not rows:
            return None
        r = rows[0]
        r["signals"] = json.loads(r.pop("signals_json"))
        return r

    def counts(self) -> dict[str, int]:
        out = {}
        for t in ("batches", "readings", "features", "events", "ground_truth", "snapshots", "pipeline_windows",
                  "predictions", "window_ground_truth"):
            out[t] = self._rows(f"SELECT COUNT(*) AS n FROM {t}", ())[0]["n"]
        return out
