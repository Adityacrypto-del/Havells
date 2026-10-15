"""Module 2: Isolation Forest + XGBoost artifacts, inference service, uncertainty, splits, reproducibility.

Uses the trained artifacts in artifacts/models (python -m havells_monitor.ml.train) and the window
table artifacts/features/windows_fx2.parquet; tests are skipped when those have not been produced.
"""
from __future__ import annotations

import copy
import json
import random
import time

import numpy as np
import pandas as pd
import pytest

from havells_monitor.config import load_yaml, resolve_path
from havells_monitor.ml import registry
from havells_monitor.ml.inference import InferenceService
from havells_monitor.ml.preprocess import InvalidFeatures, Preprocessor, feature_frame
from havells_monitor.ml.splits import LeakageError, apply_manifest, check_no_leakage, make_manifest
from havells_monitor.ml.train import select_classifier_windows, train_xgboost
from havells_monitor.pipeline.contract import RawTelemetryBatch
from havells_monitor.pipeline.stream import StreamProcessor

from tests.conftest import manual_plan
from tests.test_pipeline_module1 import PCFG, to_batches

WINDOWS = resolve_path(PCFG["dataset"]["window_cache"])
needs_models = pytest.mark.skipif(not (registry.ROOT / "registry.json").exists(), reason="train models first")
needs_windows = pytest.mark.skipif(not WINDOWS.exists(), reason="build the window table first")


@pytest.fixture(scope="module")
def svc():
    return InferenceService(PCFG)


@pytest.fixture(scope="module")
def windows():
    return pd.read_parquet(WINDOWS)


def window_record(row: pd.Series, quality_state="valid") -> dict:
    feats = {k[3:]: (None if pd.isna(v) else float(v)) for k, v in row.items() if k.startswith("f__")}
    suit = {m: {"suitable": True, "degraded_input": False, "reason": None} for m in ("isolation_forest", "xgboost", "tsfm")}
    return {"motor_id": row["motor_id"], "run_id": row["run_id"], "window_id": row["window_id"], "window_s": 1.0,
            "running_fraction": float(row["running_fraction"]),
            "timestamp_end": "2026-01-01T00:00:01.000Z", "operating_mode": row["operating_mode"],
            "operating_phase": row["operating_phase"], "feature_version": "fx-2.0.0", "features": feats,
            "quality": {"state": quality_state, "label": "valid", "flags": [], "model_suitability": suit}}


@needs_models
def test_models_load_with_versions(svc):
    st = svc.status
    assert st["isolation_forest"]["loaded"] and st["xgboost"]["loaded"]
    assert st["xgboost"]["classes"][0] == "normal" and len(st["xgboost"]["classes"]) >= 5
    d = registry.current("xgboost")
    for f in ("model.json", "preprocessor.json", "label_map.json", "metadata.json", "feature_schema.json", "metrics.json"):
        assert (d / f).exists()
    meta = registry.read_json(d, "metadata.json")
    assert meta["dataset_id"] and meta["split_id"] and meta["calibration"]["temperature"] > 0


def test_missing_artifacts_give_explicit_unavailable(tmp_path):
    s = InferenceService(PCFG, root=tmp_path)
    assert not s.status["xgboost"]["loaded"] and "registry" in s.status["xgboost"]["error"]
    rec = {"motor_id": "M", "run_id": "R", "window_id": "W", "window_s": 1.0, "features": {"rpm_mean": 1.0},
           "quality": {"state": "valid", "label": "valid", "flags": [],
                       "model_suitability": {m: {"suitable": True, "degraded_input": False, "reason": None}
                                             for m in ("isolation_forest", "xgboost", "tsfm")}}}
    out = s.infer(rec)
    assert out["anomaly_detection"]["status"] == "unavailable"
    assert out["fault_classification"]["status"] == "unavailable"
    assert "predicted_class" not in out["fault_classification"]        # never fabricated


@needs_models
@needs_windows
def test_output_schema_and_feature_order_independence(svc, windows):
    row = windows[(windows["label_motor_condition"] == "imbalance") & (windows["dq_state"] == "valid")].iloc[0]
    rec = window_record(row)
    out = svc.infer(rec)
    for k in ("motor_id", "window_id", "timestamp", "data_quality", "anomaly_detection", "fault_classification",
              "source", "status", "model_versions"):
        assert k in out
    assert out["source"] == "synthetic" and out["status"] == "diagnostic_result_only"
    c = out["fault_classification"]
    assert c["status"] == "ok" and abs(sum(c["probabilities"].values()) - 1) < 1e-3
    assert c["top_features"] and all("contribution" in f for f in c["top_features"])
    shuffled = copy.deepcopy(rec)
    items = list(shuffled["features"].items())
    random.Random(1).shuffle(items)
    shuffled["features"] = dict(items)
    assert svc.infer(shuffled)["fault_classification"]["probabilities"] == c["probabilities"]


@needs_models
@needs_windows
def test_invalid_features_and_invalid_quality_rejected(svc, windows):
    rec = window_record(windows.iloc[100])
    bad = copy.deepcopy(rec)
    for k in list(bad["features"])[:60]:
        bad["features"][k] = None
    out = svc.infer(bad)
    assert out["fault_classification"]["status"] == "rejected" and out["anomaly_detection"]["status"] == "rejected"
    inv = copy.deepcopy(rec)
    inv["quality"]["model_suitability"]["xgboost"] = {"suitable": False, "degraded_input": False, "reason": "required sensors FAILED: rpm"}
    assert svc.infer(inv)["fault_classification"]["status"] == "not_run"


@needs_models
def test_class_label_mapping_roundtrip():
    d = registry.current("xgboost")
    lm = registry.read_json(d, "label_map.json")
    assert [lm["classes"][i] for i in sorted(lm["index"].values())] == lm["classes"]
    assert "sensor_disconnect" not in lm["classes"] and "valid" not in lm["classes"]   # sensor faults are not motor classes


@needs_models
@needs_windows
def test_isolation_forest_score_direction(svc, windows):
    t = windows[(windows["split"] == "test") & (windows["dq_state"] == "valid") & (windows["running_fraction"] >= 0.5)]
    norm = t[t["label_motor_condition"] == "normal"].sample(200, random_state=0)
    fault = t[t["label_motor_condition"].isin(["imbalance", "bearing_degradation", "overload"])].sample(200, random_state=0)
    s_n = [svc.infer(window_record(r))["anomaly_detection"]["anomaly_score"] for _, r in norm.iterrows()]
    s_f = [svc.infer(window_record(r))["anomaly_detection"]["anomaly_score"] for _, r in fault.iterrows()]
    assert np.mean(s_f) > np.mean(s_n)       # higher = more abnormal


@needs_models
@needs_windows
def test_low_confidence_returns_uncertain(windows):
    cfg = copy.deepcopy(PCFG)
    cfg["uncertainty"]["min_confidence"] = 0.999999
    s = InferenceService(cfg)
    out = s.infer(window_record(windows[windows["running_fraction"] >= 0.5].iloc[50]))
    c = out["fault_classification"]
    assert c["predicted_class"] == "uncertain" and c["uncertain"] and c["top_class"] in c["probabilities"]


@needs_windows
def test_motor_level_split_integrity(windows):
    m = make_manifest(windows, "test")
    motors = [set(v) for v in m["motors"].values()]
    assert len(motors) == 3 and not (motors[0] & motors[1]) and not (motors[0] & motors[2]) and not (motors[1] & motors[2])
    leaky = windows.copy()
    leaky.loc[leaky.index[:5], "split"] = "test" if leaky.loc[leaky.index[0], "split"] != "test" else "train"
    with pytest.raises(LeakageError):
        check_no_leakage(leaky)
    assert (apply_manifest(windows, m)["split"] == windows["split"]).all()


@needs_windows
def test_reproducible_training(windows):
    cw, _ = select_classifier_windows(windows, PCFG["classes"]["motor"], 0.5)
    runs = cw.groupby("split")["run_id"].unique()
    keep = set()
    for s, ids in runs.items():
        keep.update(sorted(ids)[: {"train": 60, "validation": 20, "test": 20}[s]])
    small = cw[cw["run_id"].isin(keep)]
    cfg = copy.deepcopy(PCFG)
    cfg["xgboost"]["search"] = []
    cfg["xgboost"]["base"]["n_estimators"] = 60
    names = [c[3:] for c in small.columns if c.startswith("f__")][:40]
    ids = {"dataset_id": "t", "split_id": "t"}
    a = train_xgboost(cfg, small, names, PCFG["classes"]["motor"], ids, register=False)
    b = train_xgboost(cfg, small, names, PCFG["classes"]["motor"], ids, register=False)
    X = a["pre"].matrix(feature_frame(small), check=False)
    np.testing.assert_array_equal(a["model"].predict_proba(X), b["model"].predict_proba(X))


@needs_models
@needs_windows
def test_inference_latency(svc, windows):
    rec = window_record(windows.iloc[200])
    svc.infer(rec)
    t0 = time.perf_counter()
    for _ in range(20):
        svc.infer(rec)
    assert (time.perf_counter() - t0) / 20 < 0.2         # < 200 ms per window on CPU (IF + XGB + SHAP)


@needs_models
def test_continuous_multi_window_processing(run, configs, svc):
    from havells_monitor.pipeline.processor import motor_constants
    res = run(manual_plan(duration=10.0, speed=20000, mode="blending",
                          faults=[{"type": "imbalance", "start": 4.0, "params": {"unbalance_multiplier": 6.0}}]), seed=31, safety=False)
    out = []
    sp = StreamProcessor(PCFG, configs.sensors, motor_constants(configs.motors["MOTOR_001"].params),
                         lambda w: out.append(svc.infer({k: v for k, v in w.items() if k != "_raw_fast"})))
    for b in to_batches(res, gt=True):
        sp.ingest(RawTelemetryBatch.model_validate(b))
    assert len(out) == 19
    steady = [o for o in out if o["operating_phase"] == "steady"]
    assert all(o["fault_classification"]["status"] == "ok" for o in steady)
    late = [o for o in steady if o["window_id"].endswith(("W00012", "W00014", "W00016"))]
    assert all(o["anomaly_detection"]["is_anomaly"] for o in late)
    assert sum(o["fault_classification"]["predicted_class"] == "imbalance" for o in late) >= 2
    json.dumps(out, default=str)


@needs_models
@needs_windows
def test_out_of_distribution_inputs_flagged_uncertain(svc, windows):
    rec = window_record(windows[(windows["running_fraction"] >= 0.5) & (windows["dq_state"] == "valid")].iloc[10])
    weird = copy.deepcopy(rec)
    for k in ("vib_1x_g", "vib_overall_rms_g", "i_rms_mean_a", "winding_temp_c", "vib_x_kurtosis"):
        weird["features"][k] = (weird["features"][k] or 1.0) * 100      # far outside anything seen in training
    c = svc.infer(weird)["fault_classification"]
    assert c["out_of_distribution"] and c["predicted_class"] == "uncertain"
    assert not svc.infer(rec)["fault_classification"]["out_of_distribution"]


@needs_models
@needs_windows
def test_fast_isolation_forest_scorer_matches_sklearn(svc, windows):
    pre = svc.iso["pre"]
    X = pre.matrix(feature_frame(windows.sample(300, random_state=1)), check=False)
    ref = svc.iso["model"].score_samples(X)
    np.testing.assert_allclose(svc.iso["scorer"].score_samples(X), ref, rtol=0, atol=1e-12)          # batch path
    single = np.array([svc.iso["scorer"].score_samples(X[i:i + 1])[0] for i in range(len(X))])        # live path
    np.testing.assert_allclose(single, ref, rtol=0, atol=1e-12)


@needs_models
@needs_windows
def test_models_not_asked_about_a_stopped_motor(svc, windows):
    off = windows[windows["running_fraction"] == 0].iloc[0]
    out = svc.infer(window_record(off))
    assert out["fault_classification"]["status"] == "not_run" and out["anomaly_detection"]["status"] == "not_run"
    assert "not running" in out["fault_classification"]["reason"]
