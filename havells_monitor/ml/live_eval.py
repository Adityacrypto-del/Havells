"""Score live predictions against the simulator's per-window ground truth (synthetic runs only).

    python -m havells_monitor.ml.live_eval [--db data/monitor.db] [--motor MOTOR_001]

Reads the backend database (predictions + window_ground_truth are separate tables and are joined here,
for evaluation only). This is how a train/serve mismatch between the offline dataset and the continuous
simulator shows up.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from collections import Counter

from ..config import resolve_path
from .metrics import binary_detection, classification_report


def evaluate(db: str, motor: str | None = None) -> dict:
    con = sqlite3.connect(str(resolve_path(db)))
    sql = ("SELECT p.motor_id, p.classifier_status, p.predicted_class, p.is_anomaly, p.anomaly_score, p.data_quality, "
           "g.motor_condition, g.sensor_condition, g.scenario_name FROM predictions p "
           "JOIN window_ground_truth g ON g.window_id = p.window_id")
    rows = con.execute(sql + (" WHERE p.motor_id = ?" if motor else ""), (motor,) if motor else ()).fetchall()
    cols = ["motor", "clf_status", "pred", "is_anom", "score", "dq", "truth", "sensor", "scenario"]
    rows = [dict(zip(cols, r)) for r in rows]
    clf = [r for r in rows if r["clf_status"] == "ok" and r["sensor"] == "valid"]
    certain = [r for r in clf if r["pred"] != "uncertain"]
    classes = sorted({r["truth"] for r in clf} | {r["pred"] for r in certain})
    out = {"windows": len(rows), "classified": len(clf),
           "status_counts": dict(Counter(r["clf_status"] for r in rows)),
           "uncertain_fraction": 1 - len(certain) / len(clf) if clf else None}
    if certain:
        out["classifier_on_certain"] = {k: v for k, v in classification_report([r["truth"] for r in certain],
                                                                                [r["pred"] for r in certain], classes).items()
                                        if k in ("n", "accuracy", "balanced_accuracy", "macro_f1", "per_class", "confusion_matrix")}
    an = [r for r in rows if r["is_anom"] is not None and r["sensor"] == "valid"]
    if an:
        import numpy as np
        out["anomaly"] = binary_detection(np.array([r["truth"] != "normal" for r in an]), np.array([bool(r["is_anom"]) for r in an]),
                                          np.array([r["score"] for r in an], dtype=float))
    out["by_scenario"] = {s: dict(Counter(r["pred"] for r in clf if r["scenario"] == s)) for s in sorted({r["scenario"] for r in clf})}
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--db", default="data/monitor.db")
    ap.add_argument("--motor")
    a = ap.parse_args()
    print(json.dumps(evaluate(a.db, a.motor), indent=1, default=str))


if __name__ == "__main__":
    main()
