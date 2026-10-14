"""Offline generator: files, manifest, labels, split integrity, reproducibility."""
from __future__ import annotations

import json

import pandas as pd
import pytest

from havells_monitor.processing.feature_extraction import FEATURE_COLUMNS
from havells_monitor.schema import RECORDING_COLUMNS, assert_no_ground_truth
from havells_monitor.synthetic_data.dataset_generator import LABEL_COLUMNS, assign_splits, generate


@pytest.fixture(scope="module")
def small_dataset(dataset_cfg, tmp_path_factory):
    out = tmp_path_factory.mktemp("ds")
    generate(dataset_cfg, out=str(out), per_scenario=2, workers=1, quiet=True)
    return out


def test_files_and_manifest(small_dataset):
    rec = pd.read_csv(small_dataset / "recordings.csv")
    assert list(rec.columns) == list(RECORDING_COLUMNS)
    assert len(rec) == 20 and rec.synthetic.all()
    for _, r in rec.iterrows():
        assert (small_dataset / r.slow_file).exists() and (small_dataset / r.fast_file).exists()
    man = json.loads((small_dataset / "dataset_manifest.json").read_text())
    assert man["synthetic"] is True and man["parameters_verified"] is False
    assert "SYNTHETIC" in man["disclaimer"]
    assert man["counts"]["recordings"] == 20
    assert set(man["schema"]["feature_columns"]) == set(FEATURE_COLUMNS)
    assert all(not m["verified"] for m in man["motors"].values())


def test_recording_labels_match_scenarios(small_dataset):
    rec = pd.read_csv(small_dataset / "recordings.csv")
    by = rec.set_index("scenario_name")
    assert set(by.loc["healthy"].primary_condition) == {"normal"}
    assert set(by.loc["jar_jam"].primary_condition) == {"jar_jam"}
    assert by.loc["jar_jam"].simulated_trip_reason.notna().all()
    assert set(by.loc["sensor_fault"].primary_condition) == {"normal"}
    assert (by.loc["sensor_fault"].data_quality_label != "valid").all()
    faulty = rec[rec.primary_condition != "normal"]
    assert (faulty.fault_start_s < faulty.fault_end_s).all()
    assert set(rec[rec.scenario_name == "heavy_load_restricted_cooling"].secondary_condition) == {"overheating"}


def test_split_by_motor_without_leakage(small_dataset):
    rec = pd.read_csv(small_dataset / "recordings.csv")
    assert (rec.groupby("motor_id").split.nunique() == 1).all()
    feats = pd.read_csv(small_dataset / "features.csv.gz")
    per_split = {s: set(g.motor_id) for s, g in feats.groupby("split")}
    splits = list(per_split.values())
    for i in range(len(splits)):
        for j in range(i + 1, len(splits)):
            assert not splits[i] & splits[j]
    assert (feats.groupby("run_id").split.nunique() == 1).all()


def test_assign_splits_is_deterministic_and_complete():
    ids = [f"MOTOR_{i:03d}" for i in range(1, 16)]
    a, b = assign_splits(ids, {"train": 0.6, "validation": 0.2, "test": 0.2}, 7), \
        assign_splits(ids, {"train": 0.6, "validation": 0.2, "test": 0.2}, 7)
    assert a == b and set(a) == set(ids)
    assert sorted(list(a.values()).count(s) for s in ("train", "validation", "test")) == [3, 3, 9]


def test_features_have_labels_but_feature_columns_are_clean(small_dataset):
    feats = pd.read_csv(small_dataset / "features.csv.gz")
    assert_no_ground_truth(FEATURE_COLUMNS)
    for c in LABEL_COLUMNS:
        assert c in feats.columns
    jam = feats[feats.scenario_name == "jar_jam"]
    assert "jar_jam" in set(jam.label_motor_condition)
    sf = feats[feats.scenario_name == "sensor_fault"]
    assert set(sf.label_motor_condition) == {"normal"}
    assert (sf.label_sensor_condition != "valid").any()


def test_generation_is_reproducible(dataset_cfg, tmp_path):
    a = generate(dataset_cfg, out=str(tmp_path / "a"), per_scenario=1, scenarios=["overload", "sensor_fault"], workers=1, quiet=True)
    b = generate(dataset_cfg, out=str(tmp_path / "b"), per_scenario=1, scenarios=["overload", "sensor_fault"], workers=1, quiet=True)
    pd.testing.assert_frame_equal(pd.read_csv(a / "recordings.csv"), pd.read_csv(b / "recordings.csv"))
    pd.testing.assert_frame_equal(pd.read_csv(a / "features.csv.gz"), pd.read_csv(b / "features.csv.gz"))
    run = pd.read_csv(a / "recordings.csv").iloc[0]
    pd.testing.assert_frame_equal(pd.read_parquet(a / run.fast_file), pd.read_parquet(b / run.fast_file))
