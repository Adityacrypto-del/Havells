"""Offline labeled SYNTHETIC dataset generator.

    python -m havells_monitor.synthetic_data.dataset_generator --config config/dataset.yaml
    python -m havells_monitor.synthetic_data.dataset_generator --config config/dataset.yaml --per-scenario 3 --out datasets/smoke

Outputs (in `output_dir`):
    recordings.csv                      one row per recording: scenario, ground-truth labels, fault timing, split
    sensor_samples/<run>_slow.csv.gz    controller-rate readings + gt_* columns
    sensor_samples/<run>_fast.parquet   3-axis vibration + phase current waveforms
    features.csv.gz                     window-level features + label_* columns (labels from the scenario plan)
    events.csv                          per-recording event log (state changes, injections, simulated trips)
    splits.json                         motor -> train/validation/test (assigned before windowing)
    dataset_manifest.json               config snapshot, seeds, schema, counts, disclaimer
"""
from __future__ import annotations

import argparse
import json
import math
import os
import platform
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from ..config import Configs, load_configs, load_yaml, resolve_path
from ..processing.data_quality import DataQualityMonitor
from ..processing.feature_extraction import FEATURE_COLUMNS, extract_features
from ..processing.windowing import interval_overlap, iter_windows, take
from ..schema import (FAST_COLUMNS, FAST_SIGNALS, RECORDING_COLUMNS, SCHEMA_VERSION, SLOW_COLUMNS, SLOW_SIGNALS,
                      SYNTHETIC_DISCLAIMER, UNITS, DataQuality, MotorCondition, Severity, assert_no_ground_truth)
from .recording import RecordingResult, simulate_recording
from .scenario_scheduler import RecordingPlan, build_plan, fault_params_json, scenario_catalog

LABEL_COLUMNS = ("label_motor_condition", "label_secondary_condition", "label_severity", "label_sensor_condition")
WINDOW_KEY_COLUMNS = ("run_id", "motor_id", "scenario_id", "scenario_name", "split", "window_index",
                      "window_start_s", "window_end_s", "operating_mode", "operating_phase", "dq_label")
SCENARIO_PREFIX = {
    "healthy": "HEALTHY", "variable_load": "VARLOAD", "overload": "OVERLOAD", "imbalance": "IMBAL",
    "overheating": "OVERHEAT", "jar_jam": "JAM", "bearing_degradation": "BEARING", "sensor_fault": "SENSOR",
    "heavy_load_restricted_cooling": "COMBO_LOADHEAT", "imbalance_with_noise_burst": "COMBO_IMBALEMI",
}


# --------------------------------------------------------------------- splits
def assign_splits(motor_ids: list[str], fractions: dict[str, float], seed: int) -> dict[str, str]:
    """Split by motor so that no motor contributes to more than one split."""
    ids = sorted(motor_ids)
    rng = np.random.default_rng(seed)
    rng.shuffle(ids)
    n = len(ids)
    n_val = max(1, int(round(fractions.get("validation", 0.2) * n)))
    n_test = max(1, int(round(fractions.get("test", 0.2) * n)))
    n_train = n - n_val - n_test
    if n_train < 1:
        raise ValueError("not enough motors for a train/validation/test split")
    out = {}
    for i, m in enumerate(ids):
        out[m] = "train" if i < n_train else ("validation" if i < n_train + n_val else "test")
    return out


# ----------------------------------------------------------------- labelling
def window_labels(plan: RecordingPlan, a: float, b: float, min_frac: float) -> dict[str, str]:
    """Window labels come from the scenario plan's intervals, never from signal values."""
    need = min_frac * (b - a)
    motor, secondary = MotorCondition.NORMAL.value, "none"
    for f in plan.faults:
        if interval_overlap(a, b, f.start_s, f.end_s) >= need - 1e-9:
            if motor == MotorCondition.NORMAL.value:
                motor = f.condition
            elif secondary == "none" and f.condition != motor:
                secondary = f.condition
    sensor = DataQuality.VALID.value
    for f in plan.sensor_faults:
        if interval_overlap(a, b, f.start_s, f.end_s) >= need - 1e-9:
            sensor = f.type
            break
    severity = plan.severity if motor != MotorCondition.NORMAL.value else Severity.NONE.value
    return {"label_motor_condition": motor, "label_secondary_condition": secondary,
            "label_severity": severity, "label_sensor_condition": sensor}


def recording_features(res: RecordingResult, configs: Configs, split: str, window_s: float, hop_s: float,
                       min_frac: float) -> list[dict[str, Any]]:
    slow_cols = ["t_s", *SLOW_SIGNALS, "operating_phase", "operating_mode", "run_time_s"]
    assert_no_ground_truth(slow_cols)
    slow = {c: res.slow[c].to_numpy() for c in slow_cols}
    fast = {c: res.fast[c].to_numpy(dtype=float) for c in ("t_s", *FAST_SIGNALS)}
    p = configs.motors[res.motor_id].params
    dq = DataQualityMonitor(configs.sensors)
    dq.settings["pole_pairs"] = p["electrical"]["pole_pairs"]
    rows = []
    for w in iter_windows(slow["t_s"], fast["t_s"], res.plan.duration_s, window_s, hop_s):
        sw, fw = take(slow, w.slow), take(fast, w.fast)
        quality = dq.check(sw, fw, (w.start_s, w.end_s))
        feats = extract_features(sw, fw, fast_rate_hz=configs.sensors.fast_rate_hz,
                                 pole_pairs=p["electrical"]["pole_pairs"], blade_count=p["mechanical"]["blade_count"],
                                 bpfo_order=p["vibration"]["bearing_bpfo_order"])
        phases = list(sw["operating_phase"])
        row = {
            "run_id": res.run_id, "motor_id": res.motor_id, "scenario_id": res.plan.scenario_id,
            "scenario_name": res.plan.scenario_name, "split": split, "window_index": w.index,
            "window_start_s": w.start_s, "window_end_s": w.end_s, "operating_mode": res.plan.mode,
            "operating_phase": max(set(phases), key=phases.count) if phases else "unknown",
            "dq_label": quality["label"],
        }
        row.update(feats)
        row.update(window_labels(res.plan, w.start_s, w.end_s, min_frac))
        rows.append(row)
    return rows


# ---------------------------------------------------------------------- jobs
def _job(job: dict[str, Any]) -> dict[str, Any]:
    cfg, configs = job["cfg"], job["configs"]
    motor = configs.motors[job["motor_id"]]
    sc = job["scenario_cfg"]
    plan_rng = np.random.default_rng(np.random.SeedSequence([job["seed"], 1]))
    plan = build_plan(job["scenario_name"], sc, motor, plan_rng, scenario_id=job["scenario_id"], variant=job["variant"])
    start_time = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(minutes=job["index"])
    res = simulate_recording(plan, motor, configs.sensors, seed=job["seed"], run_id=job["run_id"],
                             safety_rules=configs.safety_rules if cfg.get("apply_reflex_safety", True) else None,
                             start_time=start_time)
    out_dir = Path(job["out_dir"])
    storage = cfg.get("storage", {})
    slow_name = f"sensor_samples/{job['run_id']}_slow.csv.gz"
    res.slow.to_csv(out_dir / slow_name, index=False, float_format="%.5g", compression="gzip")
    fast_name = ""
    if storage.get("save_fast_waveforms", True):
        if storage.get("fast_format", "parquet") == "parquet" and job["has_parquet"]:
            fast_name = f"sensor_samples/{job['run_id']}_fast.parquet"
            res.fast.to_parquet(out_dir / fast_name, index=False, compression="zstd")
        else:
            fast_name = f"sensor_samples/{job['run_id']}_fast.csv.gz"
            res.fast.to_csv(out_dir / fast_name, index=False, float_format="%.5g", compression="gzip")

    primary = plan.fault_interval(plan.primary_condition)
    secondary = plan.fault_interval(plan.secondary_condition) if plan.secondary_condition != "none" else None
    sf = plan.sensor_faults[0] if plan.sensor_faults else None
    rec = {
        "run_id": job["run_id"], "motor_id": motor.motor_id, "scenario_id": plan.scenario_id,
        "scenario_name": plan.scenario_name, "scenario_category": plan.category,
        "primary_condition": plan.primary_condition, "secondary_condition": plan.secondary_condition,
        "fault_start_s": primary.start_s if primary else None, "fault_end_s": primary.end_s if primary else None,
        "secondary_fault_start_s": secondary.start_s if secondary else None,
        "secondary_fault_end_s": secondary.end_s if secondary else None,
        "severity_label": plan.severity, "operating_mode": plan.mode, "speed_setting_rpm": plan.speed_setting_rpm,
        "load_level": plan.load_level, "ambient_c": plan.ambient_c, "initial_winding_temp_c": plan.initial_winding_temp_c,
        "data_quality_label": plan.data_quality_label(),
        "sensor_fault_channels": ";".join(sf.channels) if sf else "",
        "sensor_fault_start_s": sf.start_s if sf else None, "sensor_fault_end_s": sf.end_s if sf else None,
        "duration_s": plan.duration_s, "seed": job["seed"], "split": job["split"], "split_group_id": motor.motor_id,
        "simulated_trip_s": res.simulated_trip_s, "simulated_trip_reason": res.simulated_trip_reason,
        "fault_params_json": fault_params_json(plan), "slow_file": slow_name, "fast_file": fast_name,
        "synthetic": True, "schema_version": SCHEMA_VERSION,
    }
    feats: list[dict[str, Any]] = []
    fcfg = cfg.get("features", {})
    if fcfg.get("enabled", True):
        feats = recording_features(res, configs, job["split"], fcfg.get("window_s", 0.5), fcfg.get("hop_s", 0.25),
                                   fcfg.get("label_overlap_fraction", 0.5))
    events = [{"run_id": job["run_id"], "t_s": e["t"], "type": e["type"], "severity": e["severity"],
               "message": e["message"], "data_json": json.dumps(e["data"], default=str)} for e in res.events]
    return {"recording": rec, "features": feats, "events": events, "plan": plan.to_json()}


def build_jobs(cfg: dict[str, Any], configs: Configs, out_dir: Path, per_scenario: int | None,
               scenarios: list[str] | None) -> tuple[list[dict[str, Any]], dict[str, str]]:
    seed = int(cfg["seed"])
    catalog = scenario_catalog(configs.scenarios, include_combined=cfg.get("include_combined", True))
    combined = set(configs.scenarios.get("combined_scenarios", {}))
    motor_ids = sorted(configs.motors)
    splits = assign_splits(motor_ids, cfg.get("split", {}).get("fractions", {}), seed)
    try:
        import pyarrow  # noqa: F401
        has_parquet = True
    except ImportError:
        has_parquet = False
    jobs, counter = [], 0
    for s_idx, (name, sc) in enumerate(catalog.items()):
        if scenarios and name not in scenarios:
            continue
        if per_scenario is not None:
            n = per_scenario
        elif name in combined:
            n = int(cfg.get("recordings_per_combined_scenario", 20))
        else:
            n = int(cfg.get("recordings_per_scenario_override", {}).get(name, cfg.get("recordings_per_scenario", 50)))
        prefix = SCENARIO_PREFIX.get(name, name.upper())
        for i in range(n):
            counter += 1
            rec_seed = int(np.random.SeedSequence([seed, s_idx, i]).generate_state(1)[0])
            motor_id = motor_ids[(i + s_idx) % len(motor_ids)]
            jobs.append({
                "cfg": cfg, "configs": configs, "scenario_name": name, "scenario_cfg": sc,
                "scenario_id": f"{prefix}_{i + 1:03d}", "run_id": f"RUN_{counter:05d}", "index": counter,
                "motor_id": motor_id, "split": splits[motor_id], "seed": rec_seed, "variant": i,
                "out_dir": str(out_dir), "has_parquet": has_parquet,
            })
    return jobs, splits


def generate(cfg: dict[str, Any], *, out: str | None = None, per_scenario: int | None = None,
             scenarios: list[str] | None = None, workers: int | None = None, quiet: bool = False) -> Path:
    t_start = time.time()
    configs = load_configs(cfg)
    out_dir = resolve_path(out or cfg["output_dir"])
    (out_dir / "sensor_samples").mkdir(parents=True, exist_ok=True)
    jobs, splits = build_jobs(cfg, configs, out_dir, per_scenario, scenarios)
    n_workers = workers if workers is not None else int(cfg.get("workers", 0))
    if n_workers <= 0:
        n_workers = max(1, (os.cpu_count() or 2) - 1)

    results: list[dict[str, Any]] = []
    if n_workers == 1:
        for k, j in enumerate(jobs, 1):
            results.append(_job(j))
            if not quiet and (k % 25 == 0 or k == len(jobs)):
                print(f"  {k}/{len(jobs)} recordings", flush=True)
    else:
        with ProcessPoolExecutor(max_workers=n_workers) as ex:
            futs = [ex.submit(_job, j) for j in jobs]
            for k, fut in enumerate(as_completed(futs), 1):
                results.append(fut.result())
                if not quiet and (k % 25 == 0 or k == len(jobs)):
                    print(f"  {k}/{len(jobs)} recordings ({time.time() - t_start:.0f}s)", flush=True)
    results.sort(key=lambda r: r["recording"]["run_id"])

    rec_df = pd.DataFrame([r["recording"] for r in results], columns=list(RECORDING_COLUMNS))
    rec_df.to_csv(out_dir / "recordings.csv", index=False)
    feat_rows = [f for r in results for f in r["features"]]
    if feat_rows:
        feat_df = pd.DataFrame(feat_rows, columns=[*WINDOW_KEY_COLUMNS, *FEATURE_COLUMNS, *LABEL_COLUMNS])
        feat_df.to_csv(out_dir / "features.csv.gz", index=False, float_format="%.6g", compression="gzip")
    pd.DataFrame([e for r in results for e in r["events"]]).to_csv(out_dir / "events.csv", index=False)
    with open(out_dir / "plans.jsonl", "w", encoding="utf-8") as fh:
        for r in results:
            fh.write(json.dumps({"run_id": r["recording"]["run_id"], **r["plan"]}, default=str) + "\n")
    (out_dir / "splits.json").write_text(json.dumps({"by": "motor_id", "assignment": splits}, indent=2))

    manifest = {
        "dataset": out_dir.name,
        "schema_version": SCHEMA_VERSION,
        "synthetic": True,
        "disclaimer": SYNTHETIC_DISCLAIMER,
        "parameters_verified": False,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "generation_seconds": round(time.time() - t_start, 1),
        "generator": {"package": "havells_monitor", "python": sys.version.split()[0], "platform": platform.platform(),
                      "numpy": np.__version__, "pandas": pd.__version__},
        "master_seed": int(cfg["seed"]),
        "seeding": "recording seed = SeedSequence([master_seed, scenario_index, recording_index]); "
                   "plan RNG = SeedSequence([recording_seed, 1]); engine streams spawned from recording seed",
        "counts": {
            "recordings": len(rec_df),
            "by_scenario": rec_df["scenario_name"].value_counts().sort_index().to_dict(),
            "by_primary_condition": rec_df["primary_condition"].value_counts().sort_index().to_dict(),
            "by_data_quality_label": rec_df["data_quality_label"].value_counts().sort_index().to_dict(),
            "by_split": rec_df["split"].value_counts().sort_index().to_dict(),
            "simulated_trips": rec_df["simulated_trip_reason"].value_counts().to_dict(),
            "windows": len(feat_rows),
        },
        "splits": {"by": "motor_id", "assignment": splits, "note": "assigned before windowing; no motor in two splits"},
        "files": {"recordings": "recordings.csv", "features": "features.csv.gz" if feat_rows else None,
                  "events": "events.csv", "plans": "plans.jsonl", "splits": "splits.json",
                  "slow_samples": "sensor_samples/<run_id>_slow.csv.gz",
                  "fast_samples": "sensor_samples/<run_id>_fast.(parquet|csv.gz)"},
        "schema": {
            "units": UNITS,
            "sensors": configs.sensors.meta(),
            "fast_rate_hz": configs.sensors.fast_rate_hz,
            "slow_rate_hz": configs.sensors.slow_rate_hz,
            "slow_columns": list(SLOW_COLUMNS),
            "fast_columns": list(FAST_COLUMNS),
            "recording_columns": list(RECORDING_COLUMNS),
            "feature_window": cfg.get("features", {}),
            "window_key_columns": list(WINDOW_KEY_COLUMNS),
            "feature_columns": list(FEATURE_COLUMNS),
            "label_columns": list(LABEL_COLUMNS),
            "ground_truth_rule": "columns prefixed gt_ / label_ are simulator truth and must never be model inputs; "
                                 "dq_label is the output of the data-quality checker (a measurement-derived signal)",
            "outcome_columns": ["simulated_trip_s", "simulated_trip_reason"],
        },
        "motors": {m.motor_id: {"profile": m.profile_name, "verified": m.verified, "variation": m.variation}
                   for m in configs.motors.values()},
        "config": {"dataset": cfg, **configs.raw},
    }
    (out_dir / "dataset_manifest.json").write_text(json.dumps(manifest, indent=2, default=str))
    if not quiet:
        print(f"wrote {len(rec_df)} recordings, {len(feat_rows)} windows to {out_dir} in {time.time() - t_start:.0f}s")
    return out_dir


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Generate a labeled SYNTHETIC mixer-grinder dataset.")
    ap.add_argument("--config", default="config/dataset.yaml")
    ap.add_argument("--out", help="override output_dir")
    ap.add_argument("--per-scenario", type=int, help="override recordings per scenario (quick runs)")
    ap.add_argument("--scenarios", nargs="*", help="only these scenario names")
    ap.add_argument("--workers", type=int, help="process count (1 = serial)")
    ap.add_argument("--seed", type=int, help="override master seed")
    a = ap.parse_args(argv)
    cfg = load_yaml(a.config)
    if a.seed is not None:
        cfg["seed"] = a.seed
    generate(cfg, out=a.out, per_scenario=a.per_scenario, scenarios=a.scenarios, workers=a.workers)


if __name__ == "__main__":
    main()
