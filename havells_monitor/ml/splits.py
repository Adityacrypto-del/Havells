"""Leakage-safe split manifest (Module 2.3).

Splits are assigned per MOTOR (15 simulated motors) by the dataset generator before any window
is created; this module re-checks that assignment against the window table and freezes it in a
manifest with a content hash so every model (XGBoost, Isolation Forest, TSFM head) uses exactly
the same train / validation / test groups.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pandas as pd


class LeakageError(RuntimeError):
    pass


def check_no_leakage(windows: pd.DataFrame) -> dict[str, Any]:
    by_motor = windows.groupby("motor_id")["split"].nunique()
    by_run = windows.groupby("run_id")["split"].nunique()
    if (by_motor > 1).any():
        raise LeakageError(f"motors in more than one split: {list(by_motor[by_motor > 1].index)}")
    if (by_run > 1).any():
        raise LeakageError(f"recordings in more than one split: {list(by_run[by_run > 1].index)[:5]}")
    motors = {s: sorted(g["motor_id"].unique()) for s, g in windows.groupby("split")}
    runs = {s: sorted(g["run_id"].unique()) for s, g in windows.groupby("split")}
    names = list(motors)
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            if set(motors[names[i]]) & set(motors[names[j]]):
                raise LeakageError(f"motor overlap between {names[i]} and {names[j]}")
            if set(runs[names[i]]) & set(runs[names[j]]):
                raise LeakageError(f"recording overlap between {names[i]} and {names[j]}")
    return {"motors": motors, "runs": runs}


def make_manifest(windows: pd.DataFrame, dataset_id: str) -> dict[str, Any]:
    groups = check_no_leakage(windows)
    body = {"split_by": "motor_id", "dataset_id": dataset_id, "motors": groups["motors"],
            "runs_per_split": {k: len(v) for k, v in groups["runs"].items()},
            "windows_per_split": windows["split"].value_counts().to_dict(),
            "note": "assigned per motor by the generator before windowing; overlapping windows never cross splits"}
    digest = hashlib.sha256(json.dumps({"motors": body["motors"], "runs": groups["runs"]}, sort_keys=True).encode()).hexdigest()
    body["split_id"] = f"split-{digest[:12]}"
    body["runs"] = groups["runs"]
    return body


def save_manifest(m: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(m, indent=1))


def apply_manifest(windows: pd.DataFrame, m: dict[str, Any]) -> pd.DataFrame:
    """Re-assign the split column from a saved manifest (fails if a run is unknown)."""
    lookup = {r: s for s, runs in m["runs"].items() for r in runs}
    unknown = set(windows["run_id"]) - set(lookup)
    if unknown:
        raise LeakageError(f"{len(unknown)} recordings not in the split manifest")
    out = windows.copy()
    out["split"] = out["run_id"].map(lookup)
    return out
