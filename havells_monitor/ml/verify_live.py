"""Continuous-simulation verification: run the full live stack (simulators -> telemetry ingestion -> pipeline ->
IF + XGBoost -> storage) as fast as possible for N simulated minutes, then score the stored predictions against
the simulator's per-window ground truth.

    python -m havells_monitor.ml.verify_live --minutes 15 [--db runs/verify_live.db]
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from fastapi.testclient import TestClient

from ..backend.ingestion_api import create_app
from ..config import resolve_path
from .live_eval import evaluate


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--minutes", type=float, default=15.0, help="simulated minutes per motor")
    ap.add_argument("--db", default="runs/verify_live.db")
    ap.add_argument("--seed", type=int, default=2026)
    a = ap.parse_args()
    db = resolve_path(a.db)
    for suffix in ("", "-wal", "-shm"):
        Path(str(db) + suffix).unlink(missing_ok=True)
    app = create_app(db_path=str(db), autostart=False, load_tsfm=False,
                     simulator_overrides={"time_scale": 0, "persistence": {"enabled": False}, "seed": a.seed})
    t0 = time.time()
    with TestClient(app) as c:
        c.post("/api/v1/simulator/start", json={})
        while True:
            st = c.get("/api/v1/simulator/status").json()
            if st.get("sim_time_s", 0) >= a.minutes * 60:
                break
            time.sleep(1.0)
        c.post("/api/v1/simulator/stop")
        health = c.get("/api/v1/health").json()
    res = evaluate(str(db))
    res["run"] = {"simulated_minutes_per_motor": a.minutes, "motors": list(health.get("simulators", {})),
                  "wall_seconds": round(time.time() - t0, 1), "pipeline_stats": health["pipeline"]["stats"],
                  "ingestion": health["ingestion"]}
    out = resolve_path("reports/ml/live_verification.json")
    out.write_text(json.dumps(res, indent=1, default=str))
    c_ = res.get("classifier_on_certain", {})
    print(json.dumps({"windows": res["windows"], "status_counts": res["status_counts"],
                      "uncertain_fraction": res["uncertain_fraction"], "macro_f1": c_.get("macro_f1"),
                      "accuracy": c_.get("accuracy"), "anomaly": {k: res.get("anomaly", {}).get(k) for k in
                                                                    ("false_positive_rate_healthy", "recall_abnormal", "roc_auc")},
                      "run": res["run"]}, indent=1, default=str))
    print(f"report -> {out}")


if __name__ == "__main__":
    main()
