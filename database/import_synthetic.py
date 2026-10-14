"""
Import a synthetic dataset (havells_monitor.synthetic_data, e.g. data/synthetic_v1)
-------------------------------------------------------------------------------
Only fault windows are stored. A window counts as a fault when its simulator
truth (label_motor_condition, or label_sensor_condition for a sensor fault) is
not normal; normal windows, including the healthy start of a fault recording,
are skipped. Each recording with at least one fault window becomes one run with
its split, and each stretch of windows with the same fault becomes one label
with source 'synthetic'.

Window times are seconds from the start of the recording, as in features.csv.gz.
Only the manifest's feature_columns are stored as features; gt_/label_ columns
are simulator truth and never become features.

With raw=True, the recording's sensor_samples are saved as waveforms, cut to
the stretch covered by its fault windows: 'fast' (vibration and phase current)
and 'slow' (rpm, voltages, currents, temperatures). Parquet fast files need
pyarrow. Importing the same dataset again skips recordings already stored.

Run from the repository root:
    python -m database.import_synthetic data/synthetic_v1 --db data/mixer/mixer.db --raw
"""
from __future__ import annotations

import argparse
import csv
import gzip
import json
import math
from pathlib import Path

import numpy as np

from database import db

# Simulator conditions -> fault codes (db.FAULT_TYPES).
CONDITION_TO_FAULT = {
    "overload": "overload",
    "imbalance": "imbalance",
    "overheating": "blocked_ventilation",   # the simulator's 'overheating' is restricted cooling
    "jar_jam": "jar_jam",
    "bearing_degradation": "bearing_wear",
}
MODE_TO_JAR = {"dry_grinding": "dry", "wet_grinding": "wet", "chutney": "chutney", "blending": "blender"}
FAST_CHANNELS = ("vibration_x_g", "vibration_y_g", "vibration_z_g", "phase_current_a")
SLOW_CHANNELS = ("rpm", "target_rpm", "dc_bus_voltage_v", "dc_bus_current_a", "phase_current_rms_a",
                 "mains_voltage_v", "mains_current_a", "winding_temp_c", "controller_temp_c", "run_time_s")


def synthetic_label(motor_condition: str, sensor_condition: str, severity: str | None = None,
                    secondary_condition: str | None = None, scenario: str | None = None) -> dict | None:
    """The label for one window of simulator truth, or None for a normal window.

    A motor fault takes priority over a sensor fault in the same window; the
    other conditions are kept in the label's notes.
    """
    notes = {"scenario": scenario} if scenario else {}
    if secondary_condition in (None, "", "none", "normal"):
        secondary_condition = None
    if motor_condition != "normal":
        code = CONDITION_TO_FAULT[motor_condition]
        if secondary_condition:
            notes["secondary_condition"] = secondary_condition
        if sensor_condition != "valid":
            notes["sensor_condition"] = sensor_condition
    elif sensor_condition != "valid":
        code = "sensor_fault"
        notes["sensor_condition"] = sensor_condition
    else:
        return None
    return {"fault_code": code, "source": "synthetic", "severity": severity,
            "labelled_by": "simulator", "notes": json.dumps(notes)}


def _read_csv(path: Path) -> list[dict[str, str]]:
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", newline="") as f:
        return list(csv.DictReader(f))


def _number(text: str) -> float:
    return float(text) if text not in ("", None) else math.nan


def _columns(path: Path, names) -> dict[str, np.ndarray]:
    """Read t_s and the named numeric columns from a .csv.gz or .parquet sample file."""
    names = ["t_s", *names]
    if path.suffix == ".parquet":
        import pyarrow.parquet as pq   # only needed for parquet fast files
        table = pq.read_table(path, columns=names)
        return {n: table.column(n).to_numpy(zero_copy_only=False).astype(float) for n in names}
    rows = _read_csv(path)
    return {n: np.array([_number(r[n]) for r in rows]) for n in names}


def _save_raw(conn, waveform_root, motor, run, path: Path, names, start_s, end_s, name) -> None:
    arrays = _columns(path, names)
    t = arrays.pop("t_s")
    keep = (t >= start_s) & (t < end_s)
    if keep.sum() < 2:
        return
    rate = round(1 / float(np.median(np.diff(t))), 3)
    db.save_waveform(conn, waveform_root, motor, float(t[keep][0]), rate,
                     {n: a[keep] for n, a in arrays.items()}, run_id=run, name=name)


def import_dataset(conn, dataset_dir: str | Path, waveform_root: str | Path | None = None,
                   raw: bool = False) -> dict:
    dataset_dir = Path(dataset_dir)
    if raw and waveform_root is None:
        raise ValueError("raw=True needs a waveform_root")
    manifest = json.loads((dataset_dir / "dataset_manifest.json").read_text())
    feature_columns = manifest["schema"]["feature_columns"]
    window_ms = manifest["schema"]["feature_window"]["window_s"] * 1000
    name = manifest.get("dataset", dataset_dir.name)
    recordings = {r["run_id"]: r for r in _read_csv(dataset_dir / "recordings.csv")}
    windows_by_run: dict[str, list[dict[str, str]]] = {}
    for w in _read_csv(dataset_dir / "features.csv.gz"):
        windows_by_run.setdefault(w["run_id"], []).append(w)

    summary = {"recordings": len(recordings), "runs": 0, "already_stored": 0, "skipped_healthy": 0,
               "windows": 0, "skipped_windows": 0, "raw_files": 0, "labels": {}}
    for run_ref in sorted(windows_by_run):
        rec_windows = sorted(windows_by_run[run_ref], key=lambda w: float(w["window_start_s"]))
        rec = recordings[run_ref]
        source_ref = f"{name}/{run_ref}"
        labels = [synthetic_label(w["label_motor_condition"], w["label_sensor_condition"], w["label_severity"],
                                  w["label_secondary_condition"], rec["scenario_id"]) for w in rec_windows]
        if not any(labels):
            summary["skipped_healthy"] += 1
            summary["skipped_windows"] += len(rec_windows)
            continue
        if conn.execute("SELECT 1 FROM runs WHERE source_ref = ?", (source_ref,)).fetchone():
            summary["already_stored"] += 1
            continue
        motor = rec["motor_id"]
        if not conn.execute("SELECT 1 FROM devices WHERE device_id = ?", (motor,)).fetchone():
            db.add_device(conn, motor, "Simulated BLDC mixer-grinder", synthetic=1,
                          notes=f"simulated motor from {name}")
        run = db.start_run(conn, motor, started_ts=0.0, jar_type=MODE_TO_JAR.get(rec["operating_mode"]),
                           speed_setting=str(int(float(rec["speed_setting_rpm"]))), load_desc=rec["load_level"],
                           ambient_c=float(rec["ambient_c"]), split=rec["split"], source_ref=source_ref,
                           notes=json.dumps({"scenario": rec["scenario_id"], "seed": int(rec["seed"])}))

        segment = None   # (label, first_ts, last_ts)
        fault_span = [math.inf, -math.inf]
        for w, label in zip(rec_windows, labels):
            if label is None:
                summary["skipped_windows"] += 1
                continue
            ts = float(w["window_start_s"])
            fault_span = [min(fault_span[0], ts), max(fault_span[1], float(w["window_end_s"]))]
            values = {c: _number(w[c]) for c in feature_columns}
            db.add_feature_window(conn, motor, ts, window_ms, {c: v for c, v in values.items() if not math.isnan(v)},
                                  run_id=run, operating_mode=w["operating_mode"],
                                  operating_phase=w["operating_phase"], quality_label=w["dq_label"])
            summary["windows"] += 1
            if segment and segment[0] == label:
                segment = (label, segment[1], ts)
            else:
                _add_segment(conn, motor, run, segment, summary)
                segment = (label, ts, ts)
        _add_segment(conn, motor, run, segment, summary)

        if raw:
            for key, names, tag in (("fast_file", FAST_CHANNELS, "fast"), ("slow_file", SLOW_CHANNELS, "slow")):
                path = dataset_dir / rec[key]
                if path.exists():
                    _save_raw(conn, waveform_root, motor, run, path, names, *fault_span, tag)
                    summary["raw_files"] += 1
        db.end_run(conn, run, max(float(w["window_end_s"]) for w in rec_windows))
        summary["runs"] += 1
    return summary


def _add_segment(conn, motor, run, segment, summary) -> None:
    if segment is None:
        return
    label, first_ts, last_ts = dict(segment[0]), segment[1], segment[2]
    code = label.pop("fault_code")
    db.add_label(conn, motor, code, label.pop("source"), run_id=run, start_ts=first_ts, end_ts=last_ts + 1e-6,
                 **label)
    summary["labels"][code] = summary["labels"].get(code, 0) + 1


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("dataset", type=Path, help="Dataset folder, e.g. data/synthetic_v1")
    parser.add_argument("--db", type=Path, default=Path("data/mixer/mixer.db"))
    parser.add_argument("--raw", action="store_true", help="Also store the fault stretch of the raw sensor samples")
    parser.add_argument("--waveforms", type=Path, help="Waveform root (default: next to the database)")
    args = parser.parse_args()
    conn = db.init_db(args.db)
    summary = import_dataset(conn, args.dataset, args.waveforms or args.db.parent / "waveforms", raw=args.raw)
    conn.close()
    print(f"Wrote {args.db}")
    print(f"{summary['runs']} fault recordings stored, {summary['skipped_healthy']} healthy recordings skipped, "
          f"{summary['already_stored']} already stored")
    print(f"{summary['windows']} fault windows stored, {summary['skipped_windows']} normal windows skipped")
    if args.raw:
        print(f"{summary['raw_files']} raw sample files stored (fault stretch only)")
    print(f"Label segments: {summary['labels']}")


if __name__ == "__main__":
    main()
