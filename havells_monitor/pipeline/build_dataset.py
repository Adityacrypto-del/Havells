"""Build the window-level table used for training / evaluation (offline path of Module 1).

    python -m havells_monitor.pipeline.build_dataset [--config config/pipeline.yaml] [--limit N]

Every recording goes through DatasetLoader -> iter_run_windows -> RunWindowProcessor, i.e. the
exact quality + feature code the online stream processor uses. Labels are attached from the
scenario plan (window gets a condition if >= 50% of it lies inside the fault interval); they
are stored in label_* columns, apart from features. The split comes from the dataset's motor-level
split manifest, assigned per recording BEFORE windows are created.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from ..config import load_yaml, resolve_path
from ..config import load_configs
from .features import FEATURE_VERSION
from .loader import DatasetLoader, Recording
from .processor import RunWindowProcessor, motor_constants
from .windowing import WindowSpec, iter_run_windows

META_COLS = ("motor_id", "run_id", "split", "scenario_name", "scenario_id", "severity_label", "load_level",
             "speed_setting_rpm", "primary_condition", "data_quality_label")


def _overlap(a0, a1, b0, b1) -> float:
    return max(0.0, min(a1, b1) - max(a0, b0))


def window_labels(labels: dict[str, Any], a: float, b: float, min_frac: float = 0.5) -> dict[str, str]:
    need = min_frac * (b - a)
    motor, secondary = "normal", "none"
    for f in labels.get("faults", []):
        if _overlap(a, b, f["start_s"], f["end_s"]) >= need - 1e-9:
            if motor == "normal":
                motor = f["condition"]
            elif secondary == "none" and f["condition"] != motor:
                secondary = f["condition"]
    sensor = "valid"
    for f in labels.get("sensor_faults", []):
        if _overlap(a, b, f["start_s"], f["end_s"]) > 0:      # any overlap: the data in this window is affected
            sensor = f["type"]
            break
    sev = labels.get("severity", "none") if motor != "normal" else "none"
    return {"label_motor_condition": motor, "label_secondary_condition": secondary,
            "label_severity": sev, "label_sensor_condition": sensor}


def recording_rows(rec: Recording, cfg: dict[str, Any], sensors, consts: dict[str, float]) -> list[dict[str, Any]]:
    spec = WindowSpec.from_cfg(cfg)
    proc = RunWindowProcessor(cfg, sensors, consts, rec.meta["motor_id"], rec.run_id)
    slow_cols = {k: v for k, v in rec.slow.items() if k != "t_s"}
    fast_cols = {k: v for k, v in rec.fast.items() if k != "t_s"}
    rows = []
    for k, a, b, sw, fw in iter_run_windows(spec, rec.slow["t_s"], slow_cols, rec.fast["t_s"], fast_cols,
                                           end_s=float(rec.meta["duration_s"])):
        r = proc.process(k, a, b, sw, fw)
        q = r["quality"]
        row: dict[str, Any] = {m: rec.meta.get(m) for m in META_COLS}
        row.update(window_id=r["window_id"], window_index=k, start_s=a, end_s=b,
                   operating_mode=r["operating_mode"], operating_phase=r["operating_phase"],
                   running_fraction=r["running_fraction"], phase_transition=r["phase_transition"],
                   dq_state=q["state"], dq_label=q["label"], dq_completeness=q["completeness"]["overall"],
                   dq_failed=";".join(sorted(c for c, s in q["sensors"].items() if s["state"] == "FAILED")),
                   **{f"suit_{m}": v["suitable"] for m, v in q["model_suitability"].items()},
                   feature_version=FEATURE_VERSION)
        row.update({f"f__{name}": val for name, val in r["features"].items()})
        row.update(window_labels(rec.labels, a, b))
        rows.append(row)
    return rows


def _work(args: tuple[str, list[str], str]) -> list[dict[str, Any]]:
    root, run_ids, cfg_path = args
    cfg = load_yaml(cfg_path)
    sim_cfg = load_yaml("config/dataset.yaml")
    configs = load_configs(sim_cfg)
    loader = DatasetLoader(root)
    consts = motor_constants(next(iter(configs.motors.values())).params)
    out = []
    for rec in loader.iter_recordings(run_ids=set(run_ids)):
        out.extend(recording_rows(rec, cfg, configs.sensors, consts))
    if loader.report.errors:
        out.append({"__errors__": loader.report.errors})
    return out


def build(cfg_path: str = "config/pipeline.yaml", limit: int | None = None, workers: int | None = None,
          out: str | None = None, quiet: bool = False) -> Path:
    t0 = time.time()
    cfg = load_yaml(cfg_path)
    root = cfg["dataset"]["root"]
    loader = DatasetLoader(root)
    runs = list(loader.recordings["run_id"])
    if limit:
        # keep every scenario represented in quick builds
        runs = list(loader.recordings.groupby("scenario_name").head(limit)["run_id"])
    n = workers or max(1, (os.cpu_count() or 2) - 1)
    chunks = [runs[i::n * 4] for i in range(n * 4)]
    rows, errors = [], []
    with ProcessPoolExecutor(max_workers=n) as ex:
        for part in ex.map(_work, [(root, c, cfg_path) for c in chunks if c]):
            for r in part:
                if "__errors__" in r:
                    errors.extend(r["__errors__"])
                else:
                    rows.append(r)
    df = pd.DataFrame(rows).sort_values(["run_id", "window_index"]).reset_index(drop=True)
    path = resolve_path(out or cfg["dataset"]["window_cache"])
    path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(path, index=False)
    meta = {"dataset_id": loader.dataset_id(), "feature_version": FEATURE_VERSION,
            "windowing": cfg["windowing"], "recordings": len(runs), "windows": len(df),
            "errors": errors, "seconds": round(time.time() - t0, 1)}
    path.with_suffix(".json").write_text(json.dumps(meta, indent=2))
    if not quiet:
        print(f"{len(df)} windows from {len(runs)} recordings -> {path} ({meta['seconds']} s, {len(errors)} errors)")
    return path


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default="config/pipeline.yaml")
    ap.add_argument("--limit", type=int, help="recordings per scenario (quick build)")
    ap.add_argument("--workers", type=int)
    ap.add_argument("--out")
    a = ap.parse_args()
    build(a.config, a.limit, a.workers, a.out)


if __name__ == "__main__":
    main()
