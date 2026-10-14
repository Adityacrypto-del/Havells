"""
Mixer-grinder database — SQLite prototype
-----------------------------------------
Storage for both the training dataset (test-bench runs and seeded-fault
labels) and the live system (features, events, diagnoses, tickets, HITL
reviews, audit log). The schema is in schema.sql next to this file.

Only fault data is stored. Dataset recordings go in through
store_fault_recording(), which skips healthy recordings; live data goes
through fault_capture.FaultCapture, which keeps normal running data in
memory only and writes it out when a fault fires. The schema rejects any
window or waveform that belongs to neither a fault event nor a fault run.

Raw waveforms are written as .npz files under a waveform root directory and
indexed in the `waveforms` table.

The schema is deliberately plain SQL so it can move to TimescaleDB later:
feature_windows becomes a hypertable, waveform files move to object storage.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from pathlib import Path
from typing import Iterable, Mapping

import numpy as np

SCHEMA_PATH = Path(__file__).with_name("schema.sql")

# README §5.3 developing faults, plus the loop-1 conditions and the healthy class.
FAULT_TYPES = [
    ("healthy", "Healthy", "none", "Matches the baseline for its operating mode"),
    ("bearing_wear", "Bearing wear", "mechanical",
     "Rising kurtosis and high-frequency vibration energy, new sidebands, slowly rising temperature"),
    ("imbalance", "Imbalance / blade damage", "mechanical", "Rising 1x RPM vibration amplitude"),
    ("loose_mounting", "Loose jar / mounting", "mechanical",
     "Harmonics at 2x/3x RPM, vibration varying with load"),
    ("jar_jam", "Jar jam / blade blockage", "mechanical",
     "Short current spike plus RPM dip, vibration burst"),
    ("overload", "Overload / heavy-load habit", "usage",
     "Higher mean current and temperature slope for the load mode"),
    ("duty_exceeded", "Duty cycle exceeded", "usage", "Continuous run beyond rated duty"),
    ("blocked_ventilation", "Blocked ventilation", "thermal",
     "Temperature slope high for normal current and run time"),
    ("winding_degradation", "Winding / insulation degradation", "electrical",
     "Rising current at same load and speed, rising temperature, MCSA sideband changes"),
    ("demagnetisation", "Magnet demagnetisation", "electrical",
     "Higher current for the same torque/speed, torque ripple"),
    ("controller_degradation", "Controller / inverter degradation", "electrical",
     "Current ripple growth, bus voltage ripple, heatsink temperature rise"),
    ("supply_problem", "Supply problem", "supply", "Bus voltage sag with otherwise normal motor signals"),
    ("hall_sensor_fault", "Hall sensor fault", "sensor",
     "RPM jitter, commutation irregularity, failed plausibility with current"),
    ("sensor_fault", "Monitoring sensor fault", "sensor", "Failed sensor-health checks (README §4)"),
]

# README §8 dependency graph.
KG_NODES = [
    ("VENT", "Blocked ventilation / dust", "root_cause", "blocked_ventilation"),
    ("OVL", "Heavy / overfilled load", "root_cause", "overload"),
    ("BRG", "Bearing wear", "root_cause", "bearing_wear"),
    ("IMB", "Blade or jar imbalance", "root_cause", "imbalance"),
    ("SUPP", "Low bus voltage", "root_cause", "supply_problem"),
    ("TEMP", "Motor temp rising", "symptom", None),
    ("CUR", "High current", "symptom", None),
    ("VIB", "High-frequency vibration", "symptom", None),
    ("FRI", "Extra friction", "symptom", None),
    ("VIB1", "High 1x RPM vibration", "symptom", None),
    ("RPMD", "RPM drop", "symptom", None),
    ("SHUT", "Overheat risk, stop", "outcome", None),
]
KG_EDGES = [
    ("VENT", "TEMP"), ("OVL", "CUR"), ("CUR", "TEMP"), ("BRG", "VIB"), ("BRG", "FRI"),
    ("FRI", "CUR"), ("IMB", "VIB1"), ("TEMP", "SHUT"), ("CUR", "SHUT"), ("SUPP", "RPMD"),
    ("RPMD", "CUR"),
]

TICKET_STATUS_FOR_ACTION = {
    "approve": "approved", "edit": "edited", "reject": "rejected", "request_data": "more_data",
}


def _now() -> float:
    return time.time()


def _json(value) -> str | None:
    return None if value is None else json.dumps(value, sort_keys=True)


def connect(path: str | Path, check_same_thread: bool = True) -> sqlite3.Connection:
    conn = sqlite3.connect(path, check_same_thread=check_same_thread)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


def init_db(path: str | Path, check_same_thread: bool = True) -> sqlite3.Connection:
    """Create the schema and reference data; safe to run on an existing file.
    Pass check_same_thread=False when one connection is shared by threads
    behind a lock (the backend does this)."""
    if str(path) != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = connect(path, check_same_thread)
    conn.executescript(SCHEMA_PATH.read_text())
    with conn:
        conn.executemany("INSERT OR IGNORE INTO fault_types VALUES (?, ?, ?, ?)", FAULT_TYPES)
        conn.executemany("INSERT OR IGNORE INTO kg_nodes VALUES (?, ?, ?, ?)", KG_NODES)
        conn.executemany("INSERT OR IGNORE INTO kg_edges (src, dst) VALUES (?, ?)", KG_EDGES)
    return conn


def _insert(conn, table: str, values: Mapping[str, object]) -> int:
    """INSERT one row. Column names come from code, never from user input."""
    for column in values:
        if not column.isidentifier():
            raise ValueError(f"invalid column name {column!r}")
    cursor = conn.execute(
        f"INSERT INTO {table} ({', '.join(values)}) VALUES ({', '.join('?' * len(values))})",
        tuple(values.values()))
    return cursor.lastrowid


def audit(conn, actor: str, action: str, target: str | None = None, evidence=None) -> None:
    conn.execute("INSERT INTO audit_log (ts, actor, action, target, evidence) VALUES (?, ?, ?, ?, ?)",
                 (_now(), actor, action, target, _json(evidence)))


# Devices, sensors, runs, labels ----------------------------------------------

def add_device(conn, device_id: str, model: str, role: str = "test_bench", **fields) -> str:
    with conn:
        _insert(conn, "devices", {"device_id": device_id, "model": model, "role": role,
                                  "created_ts": _now(), **fields})
    return device_id


def add_sensor(conn, device_id: str, kind: str, channels: Iterable[str] = ("value",),
               calibration=None, **fields) -> int:
    with conn:
        return _insert(conn, "sensors", {"device_id": device_id, "kind": kind,
                                         "channels": json.dumps(list(channels)),
                                         "calibration": _json(calibration), **fields})


def start_run(conn, device_id: str, started_ts: float | None = None, **fields) -> int:
    with conn:
        return _insert(conn, "runs", {"device_id": device_id,
                                      "started_ts": started_ts if started_ts is not None else _now(),
                                      **fields})


def end_run(conn, run_id: int, ended_ts: float | None = None) -> None:
    with conn:
        conn.execute("UPDATE runs SET ended_ts = ? WHERE run_id = ?",
                     (ended_ts if ended_ts is not None else _now(), run_id))


def add_label(conn, device_id: str, fault_code: str, source: str, run_id: int | None = None,
              start_ts: float | None = None, end_ts: float | None = None, **fields) -> int:
    with conn:
        return _insert(conn, "labels", {"device_id": device_id, "fault_code": fault_code, "source": source,
                                        "run_id": run_id, "start_ts": start_ts, "end_ts": end_ts,
                                        "created_ts": _now(), **fields})


def store_fault_recording(conn, waveform_root: str | Path, device_id: str, fault_code: str,
                          windows: Iterable[tuple[float, float, Mapping[str, float]]],
                          raw: Mapping[str, np.ndarray] | None = None, sample_rate_hz: float | None = None,
                          severity: str | None = None, labelled_by: str | None = None,
                          **run_fields) -> int | None:
    """Store one dataset recording as a seeded-fault run, or skip it if healthy.

    windows: (ts, window_ms, features) per feature window. raw: optional
    equal-length channel arrays starting at the first window. Returns the
    run_id, or None when the recording was healthy and nothing was stored.
    """
    if fault_code == "healthy":
        return None
    windows = list(windows)
    if not windows:
        raise ValueError("a fault recording needs at least one feature window")
    start = windows[0][0]
    run = start_run(conn, device_id, started_ts=start, **run_fields)
    add_label(conn, device_id, fault_code, "seeded", run_id=run, severity=severity, labelled_by=labelled_by)
    for ts, window_ms, features in windows:
        add_feature_window(conn, device_id, ts, window_ms, features, run_id=run)
    if raw is not None:
        save_waveform(conn, waveform_root, device_id, start, sample_rate_hz, raw, run_id=run)
    last_ts, last_ms, _ = windows[-1]
    end_run(conn, run, last_ts + last_ms / 1000)
    return run


# Signals ---------------------------------------------------------------------

def add_feature_window(conn, device_id: str, ts: float, window_ms: float, features: Mapping[str, float],
                       run_id: int | None = None, event_id: int | None = None, **context) -> int:
    with conn:
        window_id = _insert(conn, "feature_windows", {"device_id": device_id, "run_id": run_id,
                                                      "event_id": event_id, "ts": ts,
                                                      "window_ms": window_ms, **context})
        conn.executemany("INSERT INTO feature_values VALUES (?, ?, ?)",
                         [(window_id, name, float(value)) for name, value in features.items()
                          if value is not None])
    return window_id


def save_waveform(conn, root: str | Path, device_id: str, start_ts: float, sample_rate_hz: float,
                  arrays: Mapping[str, np.ndarray], run_id: int | None = None,
                  event_id: int | None = None, name: str | None = None) -> int:
    """Write equal-length channel arrays to an .npz file and index it.
    `name` distinguishes several files for one event, e.g. 'snapshot'."""
    lengths = {len(a) for a in arrays.values()}
    if len(lengths) != 1:
        raise ValueError("all channels must have the same number of samples")
    day = time.strftime("%Y-%m-%d", time.gmtime(start_ts))
    tag = f"run{run_id}" if run_id is not None else f"event{event_id}"
    if name:
        tag += f"_{name}"
    relative = Path(device_id) / day / f"{tag}_{int(start_ts * 1000)}.npz"
    target = Path(root) / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(target, **{name: np.asarray(a) for name, a in arrays.items()})
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    with conn:
        cursor = conn.execute(
            "INSERT INTO waveforms (device_id, run_id, event_id, start_ts, sample_rate_hz, n_samples, "
            "channels, path, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (device_id, run_id, event_id, start_ts, sample_rate_hz, lengths.pop(),
             json.dumps(list(arrays)), relative.as_posix(), digest))
    return cursor.lastrowid


def load_waveform(conn, root: str | Path, waveform_id: int) -> dict[str, np.ndarray]:
    row = conn.execute("SELECT path, sha256 FROM waveforms WHERE waveform_id = ?", (waveform_id,)).fetchone()
    path = Path(root) / row["path"]
    if hashlib.sha256(path.read_bytes()).hexdigest() != row["sha256"]:
        raise ValueError(f"waveform file {path} does not match its recorded checksum")
    with np.load(path) as data:
        return {name: data[name] for name in data.files}


def record_sensor_health(conn, sensor_id: int, ts: float, score: float, state: str,
                         failed_checks: Iterable[str] = (), window_id: int | None = None) -> None:
    with conn:
        conn.execute("INSERT INTO sensor_health VALUES (?, ?, ?, ?, ?, ?)",
                     (sensor_id, ts, window_id, score, state, json.dumps(list(failed_checks))))


# Events, diagnosis, service loop ---------------------------------------------

def log_event(conn, device_id: str, loop: int, kind: str, severity: str, actor: str,
              ts: float | None = None, rule: str | None = None, window_id: int | None = None,
              motor_stopped: bool = False, details=None) -> int:
    with conn:
        cursor = conn.execute(
            "INSERT INTO events (device_id, ts, loop, kind, severity, rule, window_id, motor_stopped, details) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (device_id, ts if ts is not None else _now(), loop, kind, severity, rule, window_id,
             int(motor_stopped), _json(details)))
        audit(conn, actor, f"event.{kind}", f"event:{cursor.lastrowid}", details)
    return cursor.lastrowid


def add_diagnosis(conn, event_id: int, fault_code: str, confidence: float, model_name: str,
                  model_version: str | None = None, evidence=None, actor: str = "diagnostic_agent") -> int:
    with conn:
        cursor = conn.execute(
            "INSERT INTO diagnoses (event_id, fault_code, confidence, model_name, model_version, evidence, "
            "created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (event_id, fault_code, confidence, model_name, model_version, _json(evidence), _now()))
        audit(conn, actor, "diagnosis.create", f"event:{event_id}",
              {"fault_code": fault_code, "confidence": confidence, "evidence": evidence})
    return cursor.lastrowid


def add_root_causes(conn, event_id: int, ranked: Iterable[tuple[str, float, Iterable[str]]],
                    actor: str = "root_cause_agent") -> None:
    """ranked: (node_id, probability, explained symptom node_ids), most likely first."""
    rows = [(event_id, rank, node, p, json.dumps(list(explained)))
            for rank, (node, p, explained) in enumerate(ranked, start=1)]
    with conn:
        conn.executemany("INSERT INTO root_causes VALUES (?, ?, ?, ?, ?)", rows)
        audit(conn, actor, "root_cause.rank", f"event:{event_id}", [r[2] for r in rows])


def create_ticket(conn, event_id: int, urgency: str | None = None, recommendation=None,
                  actor: str = "ticket_agent") -> int:
    device_id = conn.execute("SELECT device_id FROM events WHERE event_id = ?", (event_id,)).fetchone()[0]
    now = _now()
    with conn:
        cursor = conn.execute(
            "INSERT INTO tickets (event_id, device_id, urgency, recommendation, created_ts, updated_ts) "
            "VALUES (?, ?, ?, ?, ?, ?)", (event_id, device_id, urgency, _json(recommendation), now, now))
        audit(conn, actor, "ticket.draft", f"ticket:{cursor.lastrowid}", recommendation)
    return cursor.lastrowid


def record_review(conn, ticket_id: int, reviewer: str, action: str, confirmed_fault: str | None = None,
                  parts_replaced: str | None = None, notes: str | None = None,
                  label_span_s: float = 60.0) -> int:
    """Record a service engineer's decision. A confirmed fault becomes a training
    label covering the `label_span_s` seconds before the ticket's event."""
    now = _now()
    ticket = conn.execute(
        "SELECT t.device_id, e.ts FROM tickets t JOIN events e USING (event_id) WHERE t.ticket_id = ?",
        (ticket_id,)).fetchone()
    with conn:
        cursor = conn.execute(
            "INSERT INTO hitl_reviews (ticket_id, reviewer, action, confirmed_fault, parts_replaced, notes, "
            "reviewed_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (ticket_id, reviewer, action, confirmed_fault, parts_replaced, notes, now))
        review_id = cursor.lastrowid
        conn.execute("UPDATE tickets SET status = ?, updated_ts = ? WHERE ticket_id = ?",
                     (TICKET_STATUS_FOR_ACTION[action], now, ticket_id))
        if confirmed_fault is not None:
            conn.execute(
                "INSERT INTO labels (device_id, fault_code, source, start_ts, end_ts, review_id, labelled_by, "
                "created_ts) VALUES (?, ?, 'service_confirmed', ?, ?, ?, ?, ?)",
                (ticket["device_id"], confirmed_fault, ticket["ts"] - label_span_s, ticket["ts"] + 1e-6,
                 review_id, reviewer, now))
        audit(conn, reviewer, f"review.{action}", f"ticket:{ticket_id}",
              {"confirmed_fault": confirmed_fault, "parts_replaced": parts_replaced})
    return review_id


def notify(conn, event_id: int, audience: str, channel: str, message: str,
           sent: bool = True, actor: str = "notification_agent") -> int:
    with conn:
        cursor = conn.execute(
            "INSERT INTO notifications (event_id, audience, channel, message, sent_ts) VALUES (?, ?, ?, ?, ?)",
            (event_id, audience, channel, message, _now() if sent else None))
        audit(conn, actor, f"notify.{audience}", f"event:{event_id}", {"channel": channel})
    return cursor.lastrowid


# Training export -------------------------------------------------------------

def training_matrix(conn, feature_names: Iterable[str] | None = None, sources: Iterable[str] | None = None):
    """Labelled windows as (X, y, window_ids, feature_names). Missing features are NaN.

    Use window_ids to look up run_id and device_id, and split by those rather
    than by window: neighbouring windows from one run are not independent.
    """
    query = "SELECT window_id, fault_code FROM labelled_windows"
    params: list = []
    if sources is not None:
        sources = list(sources)
        query += f" WHERE label_source IN ({', '.join('?' * len(sources))})"
        params = sources
    rows = conn.execute(query + " ORDER BY window_id", params).fetchall()
    window_ids = [r["window_id"] for r in rows]
    if feature_names is None:
        feature_names = [r[0] for r in conn.execute(
            "SELECT DISTINCT name FROM feature_values ORDER BY name")]
    feature_names = list(feature_names)
    column = {name: i for i, name in enumerate(feature_names)}
    row_of = {wid: i for i, wid in enumerate(window_ids)}
    X = np.full((len(window_ids), len(feature_names)), np.nan)
    if window_ids:
        for wid, name, value in conn.execute(
                "SELECT window_id, name, value FROM feature_values WHERE window_id IN "
                "(SELECT window_id FROM labelled_windows)"):
            if wid in row_of and name in column:
                X[row_of[wid], column[name]] = value
    y = np.array([r["fault_code"] for r in rows])
    return X, y, window_ids, feature_names
