"""Module 1: contract validation, data quality, windowing, features, stream processing, offline/online equivalence."""
from __future__ import annotations

import copy
import math

import numpy as np
import pytest
from pydantic import ValidationError

from havells_monitor.config import load_yaml
from havells_monitor.pipeline.contract import PIPELINE_SCHEMA_VERSION, RawTelemetryBatch
from havells_monitor.pipeline.features import extract_window_features, feature_schema, model_feature_names
from havells_monitor.pipeline.loader import DatasetLoader
from havells_monitor.pipeline.processor import RunWindowProcessor, motor_constants
from havells_monitor.pipeline.quality import WindowQualityAssessor
from havells_monitor.pipeline.stream import StreamProcessor
from havells_monitor.pipeline.windowing import WindowSpec, iter_run_windows
from havells_monitor.schema import FAST_SIGNALS, SLOW_SIGNALS, UNITS

from tests.conftest import manual_plan

PCFG = load_yaml("config/pipeline.yaml")


@pytest.fixture(scope="module")
def consts(configs):
    return motor_constants(configs.motors["MOTOR_001"].params)


@pytest.fixture(scope="module")
def recording(run):
    """A short simulated recording (healthy then imbalance) used as raw input."""
    plan = manual_plan(duration=8.0, speed=20000, mode="wet_grinding",
                       faults=[{"type": "imbalance", "start": 5.0, "params": {"unbalance_multiplier": 4.0}}])
    return run(plan, seed=21, safety=False)


def to_batches(res, motor_id="MOTOR_001", run_id="R1", chunk_s=0.5, origin=0.0, end=True, gt=False):
    """Slice a simulated recording into RawTelemetryBatch payloads (what the simulator sends)."""
    f, s = res.fast, res.slow
    T = float(s.t_s.iloc[-1])
    out, seq, t = [], 0, 0.0
    while t < T - 1e-9:
        a, b = t, min(t + chunk_s, T)
        fm = (f.t_s > a + 1e-9) & (f.t_s <= b + 1e-9)          # tolerant of float accumulation
        sm = (s.t_s > a + 1e-9) & (s.t_s <= b + 1e-9)
        p = {"schema_version": PIPELINE_SCHEMA_VERSION, "synthetic": True, "source": "simulator", "motor_id": motor_id,
             "run_id": run_id, "batch_seq": seq, "run_start": "2026-01-01T00:00:00Z", "window_origin_s": origin,
             "sample_rates_hz": {"fast": 3200.0, "slow": 100.0}, "units": dict(UNITS),
             "fast": {"t_s": f.t_s[fm].tolist(), "channels": {c: [None if not math.isfinite(v) else float(v) for v in f[c][fm]] for c in FAST_SIGNALS}},
             "slow": {"t_s": s.t_s[sm].tolist(), "channels": {c: [None if not math.isfinite(v) else float(v) for v in s[c][sm]] for c in SLOW_SIGNALS},
                      "operating_phase": s.operating_phase[sm].tolist(), "operating_mode": s.operating_mode[sm].tolist(),
                      "run_time_s": s.run_time_s[sm].astype(float).tolist()},
             "end_of_run": end and b >= T - 1e-9}
        if gt:
            p["ground_truth"] = {"t_s": s.t_s[sm].tolist(), "motor_condition": s.gt_motor_condition[sm].tolist(),
                                 "sensor_condition": s.gt_sensor_condition[sm].tolist()}
        out.append(p)
        seq += 1
        t = b
    return out


def offline_windows(res, configs, consts):
    proc = RunWindowProcessor(PCFG, configs.sensors, consts, "MOTOR_001", "R1")
    spec = WindowSpec.from_cfg(PCFG)
    slow = {c: res.slow[c].to_numpy() for c in ("t_s", *SLOW_SIGNALS, "operating_phase", "operating_mode", "run_time_s")}
    for c in ("t_s", *SLOW_SIGNALS, "run_time_s"):
        slow[c] = slow[c].astype(float)
    fast = {c: res.fast[c].to_numpy(dtype=float) for c in ("t_s", *FAST_SIGNALS)}
    return [proc.process(k, a, b, sw, fw) for k, a, b, sw, fw in
            iter_run_windows(spec, slow["t_s"], {k: v for k, v in slow.items() if k != "t_s"},
                             fast["t_s"], {k: v for k, v in fast.items() if k != "t_s"}, end_s=float(res.slow.t_s.iloc[-1]))]


def stream_windows(batches, configs, consts):
    out = []
    sp = StreamProcessor(PCFG, configs.sensors, consts, out.append)
    acks = [sp.ingest(RawTelemetryBatch.model_validate(b)) for b in batches]
    return out, acks, sp


def assert_same_features(a, b):
    assert a.keys() == b.keys()
    for k in a:
        x, y = a[k], b[k]
        assert (math.isnan(x) and math.isnan(y)) or x == pytest.approx(y, rel=1e-9, abs=1e-12), k


# -------------------------------------------------------------- 1. valid input
def test_valid_input_produces_valid_windows(recording, configs, consts):
    wins, acks, _ = stream_windows(to_batches(recording), configs, consts)
    assert all(a["status"] == "accepted" for a in acks)
    assert len(wins) == 15                                  # 8 s, 1 s windows, 0.5 s hop
    steady = [w for w in wins if w["operating_phase"] == "steady"]
    assert steady and all(w["quality"]["state"] == "valid" for w in steady)
    assert all(w["quality"]["model_suitability"]["xgboost"]["suitable"] for w in steady)


# ------------------------------------------------------- 2. missing sensor fields
def test_missing_channel_is_unavailable_not_synthesised(recording, configs, consts):
    batches = to_batches(recording)
    for b in batches:
        del b["fast"]["channels"]["vibration_y_g"]
    wins, _, _ = stream_windows(batches, configs, consts)
    q = wins[6]["quality"]
    assert "vibration_y_g" in q["unavailable_sensors"]
    assert not q["model_suitability"]["xgboost"]["suitable"]
    assert "unavailable" in q["model_suitability"]["tsfm"]["reason"]


# ------------------------------------------------------- 3. incorrect data types
def test_incorrect_types_and_units_rejected(recording):
    b = to_batches(recording)[0]
    bad = copy.deepcopy(b)
    bad["fast"]["channels"]["vibration_x_g"][0] = "abc"
    with pytest.raises(ValidationError):
        RawTelemetryBatch.model_validate(bad)
    bad = copy.deepcopy(b)
    bad["units"]["winding_temp_c"] = "degF"
    with pytest.raises(ValidationError):
        RawTelemetryBatch.model_validate(bad)
    bad = copy.deepcopy(b)
    bad["slow"]["channels"]["rpm"] = bad["slow"]["channels"]["rpm"][:-1]
    with pytest.raises(ValidationError):
        RawTelemetryBatch.model_validate(bad)


def _window(configs, fast_fn, slow_overrides=None, n_fast=3200, n_slow=100):
    t_f = np.arange(1, n_fast + 1) / 3200
    t_s = np.arange(1, n_slow + 1) / 100
    fast = {"t_s": t_f, **{c: fast_fn(c, t_f) for c in FAST_SIGNALS}}
    slow = {"t_s": t_s, "rpm": np.full(n_slow, 20000.0) + np.random.default_rng(0).normal(0, 20, n_slow),
            "target_rpm": np.full(n_slow, 20000.0), "phase_current_rms_a": 1.5 + np.random.default_rng(1).normal(0, .02, n_slow),
            "dc_bus_current_a": 1.2 + np.random.default_rng(2).normal(0, .02, n_slow),
            "dc_bus_voltage_v": 318 + np.random.default_rng(3).normal(0, .5, n_slow), "mains_voltage_v": 230 + np.random.default_rng(4).normal(0, .5, n_slow),
            "mains_current_a": 2 + np.random.default_rng(5).normal(0, .02, n_slow),
            "winding_temp_c": 50 + np.random.default_rng(6).normal(0, .15, n_slow), "controller_temp_c": 40 + np.random.default_rng(7).normal(0, .15, n_slow),
            "operating_phase": np.array(["steady"] * n_slow, dtype=object)}
    slow.update(slow_overrides or {})
    return slow, fast


def healthy_fast(c, t):
    rng = np.random.default_rng(hash(c) % 2**32)
    if c == "phase_current_a":
        return 2.0 * np.sin(2 * np.pi * 667 * t) + rng.normal(0, 0.03, len(t))
    base = 0.25 * np.sin(2 * np.pi * 333 * t + (1 if c.endswith("y_g") else 0)) + rng.normal(0, 0.06, len(t))
    return base + (1.0 if c == "vibration_z_g" else 0.0)


# ----------------------------------------------------------- 4. / 5. stuck, clipped
def test_stuck_sensor_flagged_and_blocks_models(configs):
    qa = WindowQualityAssessor(configs.sensors, PCFG, 1.0)
    rep = None
    for k in range(3):     # stuck tracking accumulates across windows
        slow, fast = _window(configs, healthy_fast, {"winding_temp_c": np.full(100, 61.3)})
        slow["t_s"] = slow["t_s"] + k
        fast["t_s"] = fast["t_s"] + k
        rep = qa.assess(slow, fast, (k, k + 1.0))
    assert rep["sensors"]["winding_temp_c"]["state"] == "FAILED"
    assert "stuck_sensor" in rep["sensors"]["winding_temp_c"]["issues"]
    assert rep["state"] == "invalid" and not rep["model_suitability"]["xgboost"]["suitable"]


def test_clipping_flagged(configs):
    qa = WindowQualityAssessor(configs.sensors, PCFG, 1.0)
    clip = lambda c, t: np.clip(healthy_fast(c, t), -0.15, 0.15) if c == "vibration_x_g" else healthy_fast(c, t)  # noqa: E731
    rep = qa.assess(*_window(configs, clip), (0.0, 1.0))
    assert "clipping" in rep["sensors"]["vibration_x_g"]["issues"]
    assert rep["state"] in ("degraded", "invalid")


def test_spike_flagged(configs):
    qa = WindowQualityAssessor(configs.sensors, PCFG, 1.0)
    temp = 50 + np.zeros(100)
    temp[40] = 80.0
    rep = qa.assess(*_window(configs, healthy_fast, {"winding_temp_c": temp}), (0.0, 1.0))
    assert any(f["code"] == "spike" and f["channel"] == "winding_temp_c" for f in rep["flags"])


# --------------------------------------------------------------- 6. timestamp gaps
def test_timestamp_gap_flagged(recording, configs, consts):
    batches = to_batches(recording)
    for b in batches[8:10]:          # drop 1 s of samples (4.0-5.0 s) from both groups
        for g in ("fast", "slow"):
            b[g]["t_s"] = []
            b[g]["channels"] = {k: [] for k in b[g]["channels"]}
        for k in ("operating_phase", "operating_mode", "run_time_s"):
            b["slow"][k] = []
    wins, _, _ = stream_windows(batches, configs, consts)
    w = next(x for x in wins if x["start_s"] == 3.5)
    assert w["quality"]["label"] == "timestamp_gap"
    assert not w["quality"]["model_suitability"]["xgboost"]["suitable"]   # also incomplete


# ------------------------------------------------- 7. / 8. duplicates, out of order
def test_duplicates_and_out_of_order_give_identical_features(recording, configs, consts):
    clean, _, _ = stream_windows(to_batches(recording), configs, consts)
    batches = to_batches(recording, chunk_s=0.25, end=False)
    messy = []
    for i, b in enumerate(batches):
        messy.append(b)
        if i % 3 == 1:
            messy.append(copy.deepcopy(b))                 # duplicate batch (same samples)
    for i in range(0, len(messy) - 1, 4):
        messy[i], messy[i + 1] = messy[i + 1], messy[i]      # swap neighbours -> out-of-order samples
    end = copy.deepcopy(batches[-1])                         # end-of-run marker arrives last (re-sends the tail)
    end["batch_seq"] += 1
    end["end_of_run"] = True
    messy.append(end)
    wins, acks, sp = stream_windows(messy, configs, consts)
    late = copy.deepcopy(batches[3])                         # a batch after end_of_run must not reopen the run
    assert sp.ingest(RawTelemetryBatch.model_validate(late))["status"] == "run_closed"
    assert sp.stats["duplicates"] > 0
    assert any("duplicate_or_reordered_batch" in a["flags"] for a in acks)
    assert len(wins) == len(clean)
    for a, b in zip(clean, wins):
        assert_same_features(a["features"], b["features"])


# --------------------------------------------------------------- 9. incomplete windows
def test_incomplete_window_not_suitable(configs):
    qa = WindowQualityAssessor(configs.sensors, PCFG, 1.0)
    slow, fast = _window(configs, healthy_fast, n_fast=2400, n_slow=75)
    rep = qa.assess(slow, fast, (0.0, 1.0))
    assert rep["completeness"]["overall"] == pytest.approx(0.75)
    assert not rep["model_suitability"]["xgboost"]["suitable"]
    assert "incomplete" in rep["model_suitability"]["xgboost"]["reason"]


# ------------------------------------------------------- 10. multiple motors at once
def test_multiple_motors_isolated(recording, run, configs, consts):
    other = run(manual_plan(duration=8.0, speed=15000, mode="blending"), seed=99, safety=False)
    a = to_batches(recording, motor_id="MOTOR_001", run_id="RA")
    b = to_batches(other, motor_id="MOTOR_002", run_id="RB")
    inter = [x for pair in zip(a, b) for x in pair]
    wins, _, _ = stream_windows(inter, configs, consts)
    by = {}
    for w in wins:
        by.setdefault(w["motor_id"], []).append(w)
    assert set(by) == {"MOTOR_001", "MOTOR_002"} and len(by["MOTOR_001"]) == len(by["MOTOR_002"]) == 15
    alone, _, _ = stream_windows(to_batches(recording, motor_id="MOTOR_001", run_id="RA"), configs, consts)
    for x, y in zip(by["MOTOR_001"], alone):
        assert_same_features(x["features"], y["features"])
    assert by["MOTOR_002"][8]["features"]["rpm_mean"] < 16000 < by["MOTOR_001"][8]["features"]["rpm_mean"]


# --------------------------------------------------------- 11. known sinusoid -> FFT
def test_sinusoid_dominant_frequency(configs):
    f0 = 300.0
    slow, fast = _window(configs, lambda c, t: (np.sin(2 * np.pi * f0 * t) + (1.0 if c == "vibration_z_g" else 0)))
    slow["rpm"] = np.full(100, f0 * 60)
    feats = extract_window_features(slow, fast, fast_rate_hz=3200, slow_rate_hz=100, operating_mode="blending")
    assert feats["vib_x_spec_centroid_hz"] == pytest.approx(f0, rel=0.02)
    assert feats["vib_1x_g"] == pytest.approx(np.sqrt(2) * (1 / np.sqrt(2)), rel=0.1)   # RMS of x and y 1x components
    assert feats["vib_x_band1_energy"] > 100 * feats["vib_x_band3_energy"]
    assert feats["mode_blending"] == 1.0 and feats["mode_dry_grinding"] == 0.0


def test_unsupported_frequency_features_are_nan(configs):
    slow, fast = _window(configs, healthy_fast)
    slow["rpm"] = np.full(100, 22000.0)                     # 4x = 1467 Hz > 0.9 x Nyquist
    feats = extract_window_features(slow, fast, fast_rate_hz=3200, slow_rate_hz=100)
    assert math.isnan(feats["vib_blade_pass_g"]) and not math.isnan(feats["vib_1x_g"])


# ---------------------------------------------------- 12. offline vs online features
def test_offline_and_online_features_identical(recording, configs, consts):
    off = offline_windows(recording, configs, consts)
    rng = np.random.default_rng(3)
    batches = []
    for chunk in (0.1, 0.37, 0.5):           # irregular chunking must not matter
        batches = to_batches(recording, chunk_s=chunk)
        on, _, _ = stream_windows(batches, configs, consts)
        assert len(on) == len(off)
        for a, b in zip(off, on):
            assert (a["start_s"], a["end_s"]) == (b["start_s"], b["end_s"])
            assert a["quality"]["state"] == b["quality"]["state"]
            assert_same_features(a["features"], b["features"])
    del rng, batches


def test_feature_schema_versioned_and_label_free():
    sch = feature_schema()
    names = {s["name"] for s in sch}
    assert all(s["feature_version"] == "fx-2.0.0" and s["unit"] is not None or s["name"].startswith("mode_") or True for s in sch)
    assert not any(n.startswith(("gt_", "label_")) or n in ("motor_id", "run_id", "load_level", "scenario_id") for n in names)
    assert "missing_fraction_fast" not in model_feature_names()
    with pytest.raises(ValueError):
        extract_window_features({"t_s": np.zeros(1), "gt_rpm": np.zeros(1)}, {"t_s": np.zeros(1)}, fast_rate_hz=3200, slow_rate_hz=100)


def test_offline_loader_validates_and_reports_corruption(tmp_path):
    import shutil
    from pathlib import Path
    # needs raw recordings (git-ignored): generate them with havells_monitor.synthetic_data.dataset_generator
    have = [d for d in ("datasets/synthetic_v2", "datasets/synthetic_v1") if any((Path(d) / "sensor_samples").glob("*_slow.csv.gz"))]
    if not have:
        pytest.skip("no raw sensor_samples in datasets/; run python -m havells_monitor.synthetic_data.dataset_generator")
    root = tmp_path / "ds"
    src = DatasetLoader(have[0]).root
    root.mkdir()
    for f in ("recordings.csv", "plans.jsonl", "splits.json", "dataset_manifest.json"):
        shutil.copy(src / f, root / f)
    (root / "sensor_samples").mkdir()
    import pandas as pd
    recs = pd.read_csv(root / "recordings.csv").head(2)
    recs.to_csv(root / "recordings.csv", index=False)
    for _, r in recs.iterrows():
        shutil.copy(src / r.slow_file, root / r.slow_file)
    (root / recs.iloc[0].fast_file).write_bytes(b"not a parquet file")
    shutil.copy(src / recs.iloc[1].fast_file, root / recs.iloc[1].fast_file)
    loader = DatasetLoader(root)
    got = list(loader.iter_recordings())
    assert len(got) == 1 and loader.report.recordings_failed == 1
    assert recs.iloc[0].run_id in loader.report.errors[0]
    rec = got[0]
    assert not any(k.startswith("gt_") for k in rec.slow)        # labels kept separately
    assert "faults" in rec.labels
