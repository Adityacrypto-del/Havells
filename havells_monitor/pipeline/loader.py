"""Offline ingestion of the generated dataset (Module 1.2).

Reads the generator's actual on-disk format: recordings.csv, plans.jsonl (ground-truth
intervals), splits.json, dataset_manifest.json, and per-recording
sensor_samples/<run>_slow.csv.gz + <run>_fast.parquet (csv.gz fallback). Recordings are
loaded one at a time (``iter_recordings``) so the dataset never has to fit in memory.

Validation: required files and columns, dtypes, monotonic run-clock timestamps, sample
intervals consistent with the declared rates (fast and slow are validated separately -
the groups have different rates), and readable files. Problems are collected in a
``ValidationReport`` instead of failing silently; a corrupted recording is skipped with
an explicit error.
"""
from __future__ import annotations

import argparse
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator, Optional

import numpy as np
import pandas as pd

from ..config import resolve_path
from ..schema import FAST_SIGNALS, RECORDING_COLUMNS, SLOW_SIGNALS, UNITS

REQUIRED_FILES = ("recordings.csv", "plans.jsonl", "splits.json", "dataset_manifest.json")
SLOW_REQUIRED = ("t_s", *SLOW_SIGNALS, "operating_phase", "operating_mode", "run_time_s")
FAST_REQUIRED = ("t_s", *FAST_SIGNALS)
NUMERIC = set(SLOW_SIGNALS) | set(FAST_SIGNALS) | {"t_s", "run_time_s"}


@dataclass
class ValidationReport:
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    recordings_ok: int = 0
    recordings_failed: int = 0

    @property
    def ok(self) -> bool:
        return not self.errors

    def to_dict(self) -> dict[str, Any]:
        return {"ok": self.ok, "errors": self.errors[:200], "warnings": self.warnings[:200],
                "recordings_ok": self.recordings_ok, "recordings_failed": self.recordings_failed}


@dataclass
class Recording:
    meta: dict[str, Any]                    # recordings.csv row (ids, split, scenario metadata)
    labels: dict[str, Any]                  # ground-truth intervals from plans.jsonl - kept separate
    slow: dict[str, np.ndarray]             # measurements + controller context only (no gt_ columns)
    fast: dict[str, np.ndarray]
    sample_rates_hz: dict[str, float]

    @property
    def run_id(self) -> str:
        return str(self.meta["run_id"])


class DatasetLoader:
    def __init__(self, root: str | Path) -> None:
        self.root = resolve_path(root)
        self.report = ValidationReport()
        missing = [f for f in REQUIRED_FILES if not (self.root / f).exists()]
        if missing:
            raise FileNotFoundError(f"dataset at {self.root} is missing {missing}")
        self.manifest = json.loads((self.root / "dataset_manifest.json").read_text())
        self.recordings = pd.read_csv(self.root / "recordings.csv")
        cols = [c for c in RECORDING_COLUMNS if c not in self.recordings.columns]
        if cols:
            raise ValueError(f"recordings.csv missing columns {cols}")
        self.plans = {}
        with open(self.root / "plans.jsonl", encoding="utf-8") as fh:
            for line in fh:
                p = json.loads(line)
                self.plans[p["run_id"]] = p
        self.splits = json.loads((self.root / "splits.json").read_text())
        sch = self.manifest.get("schema", {})
        self.rates = {"fast": float(sch.get("fast_rate_hz", 3200)), "slow": float(sch.get("slow_rate_hz", 100))}
        for name, unit in sch.get("units", {}).items():
            if UNITS.get(name) not in (None, unit):
                self.report.errors.append(f"manifest unit for {name} is {unit}, contract says {UNITS[name]}")
        if not self.manifest.get("synthetic", False):
            self.report.warnings.append("manifest does not mark the dataset as synthetic")

    def dataset_id(self) -> str:
        m = self.manifest
        return f"{m.get('dataset')}@{m.get('generated_at')}#seed{m.get('master_seed')}"

    def labels_for(self, run_id: str) -> dict[str, Any]:
        p = self.plans.get(run_id)
        if p is None:
            return {"faults": [], "sensor_faults": [], "severity": "none"}
        return {"faults": p.get("faults", []), "sensor_faults": p.get("sensor_faults", []),
                "severity": p.get("severity", "none"), "primary_condition": p.get("primary_condition"),
                "scenario_name": p.get("scenario_name"), "duration_s": p.get("duration_s")}

    def _check_times(self, run: str, group: str, t: np.ndarray) -> None:
        if len(t) == 0:
            raise ValueError(f"{run}: {group} stream is empty")
        d = np.diff(t)
        if (d <= 0).any():
            raise ValueError(f"{run}: {group} timestamps not strictly increasing")
        nominal = 1.0 / self.rates[group]
        irregular = np.abs(d - nominal) > 0.5 * nominal
        if irregular.any():
            # gaps are legitimate in timestamp-gap scenarios: report, do not fail
            self.report.warnings.append(f"{run}: {group} has {int(irregular.sum())} irregular intervals (max {d.max():.4f} s)")

    def load(self, row: pd.Series | dict[str, Any]) -> Recording:
        row = dict(row)
        run = str(row["run_id"])
        slow_path = self.root / str(row["slow_file"])
        fast_file = str(row.get("fast_file") or "")
        slow_df = pd.read_csv(slow_path)
        miss = [c for c in SLOW_REQUIRED if c not in slow_df.columns]
        if miss:
            raise ValueError(f"{run}: slow file missing columns {miss}")
        if not fast_file:
            raise ValueError(f"{run}: no fast waveform file (raw waveforms required)")
        fp = self.root / fast_file
        fast_df = pd.read_parquet(fp) if fp.suffix == ".parquet" else pd.read_csv(fp)
        miss = [c for c in FAST_REQUIRED if c not in fast_df.columns]
        if miss:
            raise ValueError(f"{run}: fast file missing columns {miss}")
        for df, cols in ((slow_df, SLOW_REQUIRED), (fast_df, FAST_REQUIRED)):
            for c in cols:
                if c in NUMERIC and not pd.api.types.is_numeric_dtype(df[c]):
                    raise TypeError(f"{run}: column {c} is not numeric ({df[c].dtype})")
        slow = {c: slow_df[c].to_numpy() for c in SLOW_REQUIRED}
        for c in NUMERIC & set(slow):
            slow[c] = slow[c].astype(float)
        fast = {c: fast_df[c].to_numpy(dtype=float) for c in FAST_REQUIRED}
        self._check_times(run, "slow", slow["t_s"])
        self._check_times(run, "fast", fast["t_s"])
        return Recording(meta=row, labels=self.labels_for(run), slow=slow, fast=fast, sample_rates_hz=dict(self.rates))

    def iter_recordings(self, split: Optional[str] = None, run_ids: Optional[set[str]] = None) -> Iterator[Recording]:
        rows = self.recordings
        if split is not None:
            rows = rows[rows["split"] == split]
        if run_ids is not None:
            rows = rows[rows["run_id"].isin(run_ids)]
        for _, row in rows.iterrows():
            try:
                rec = self.load(row)
            except Exception as exc:          # corrupted / incomplete file: report and continue
                self.report.errors.append(f"{row['run_id']}: {type(exc).__name__}: {exc}")
                self.report.recordings_failed += 1
                continue
            self.report.recordings_ok += 1
            yield rec

    def validate(self) -> ValidationReport:
        # split integrity: one split per motor
        per_motor = self.recordings.groupby("motor_id")["split"].nunique()
        if (per_motor > 1).any():
            self.report.errors.append(f"motors in several splits: {list(per_motor[per_motor > 1].index)}")
        for _ in self.iter_recordings():
            pass
        return self.report


def main() -> None:
    ap = argparse.ArgumentParser(description="Validate a generated synthetic dataset.")
    ap.add_argument("root", nargs="?", default="datasets/synthetic_v1")
    a = ap.parse_args()
    rep = DatasetLoader(a.root).validate()
    d = rep.to_dict()
    print(json.dumps({k: d[k] for k in ("ok", "recordings_ok", "recordings_failed")}, indent=2))
    for e in d["errors"][:20]:
        print("ERROR  ", e)
    print(f"{len(rep.warnings)} warnings (e.g. timestamp gaps in sensor-fault scenarios)")
    raise SystemExit(0 if rep.ok else 1)


if __name__ == "__main__":
    main()
