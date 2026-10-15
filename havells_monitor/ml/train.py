"""Train + evaluate Isolation Forest and XGBoost on the synthetic window table (Module 2).

    python -m havells_monitor.ml.train [--config config/pipeline.yaml] [--rebuild] [--no-robustness]

Leakage rules enforced here: motor-level split manifest (checked), preprocessing fitted on the
training split only, hyper-parameters / thresholds / calibration chosen on validation only,
the test split is touched once for the final report. Sensor-fault windows are kept OUT of the
fault classifier and evaluated as a data-quality task instead.
"""
from __future__ import annotations

import argparse
import json
import math
import pickle
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.ensemble import IsolationForest
from sklearn.utils.class_weight import compute_sample_weight
from xgboost import XGBClassifier

from ..config import load_yaml, resolve_path
from ..pipeline.build_dataset import build
from ..pipeline.features import FEATURE_VERSION, feature_schema, model_feature_names
from ..pipeline.loader import DatasetLoader
from . import registry
from .metrics import binary_detection, brier, classification_report, expected_calibration_error
from .conditions import apply_condition_stats, fit_condition_stats, keys_for
from .preprocess import Preprocessor, feature_frame
from .splits import apply_manifest, make_manifest, save_manifest

REPORTS = resolve_path("reports/ml")
CONTEXT_FEATURES = ("run_time_s", "running_fraction")


def softmax_T(p: np.ndarray, T: float) -> np.ndarray:
    z = np.log(np.clip(p, 1e-12, 1.0)) / T
    z -= z.max(1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(1, keepdims=True)


def fit_temperature(p_val: np.ndarray, y_val: np.ndarray) -> float:
    best_T, best_nll = 1.0, math.inf
    for T in np.exp(np.linspace(np.log(0.25), np.log(8.0), 60)):
        q = softmax_T(p_val, T)
        nll = -np.mean(np.log(np.clip(q[np.arange(len(y_val)), y_val], 1e-12, 1)))
        if nll < best_nll:
            best_T, best_nll = float(T), nll
    return best_T


def latency_ms(fn, n: int = 200) -> dict[str, float]:
    ts = []
    for _ in range(n):
        t0 = time.perf_counter()
        fn()
        ts.append((time.perf_counter() - t0) * 1000)
    return {"p50_ms": float(np.percentile(ts, 50)), "p95_ms": float(np.percentile(ts, 95))}


# --------------------------------------------------------------------------- selection
def select_classifier_windows(w: pd.DataFrame, classes: list[str], min_run: float) -> tuple[pd.DataFrame, dict[str, int]]:
    rep: dict[str, int] = {"total": len(w)}
    m_sensor = w["label_sensor_condition"] != "valid"
    m_invalid = (w["dq_state"] == "invalid") | ~w["suit_xgboost"].astype(bool)
    m_idle = w["running_fraction"] < min_run
    m_cls = ~w["label_motor_condition"].isin(classes)
    rep["excluded_sensor_fault_windows (evaluated as data quality)"] = int(m_sensor.sum())
    rep["excluded_invalid_or_unsuitable_quality"] = int((m_invalid & ~m_sensor).sum())
    rep["excluded_motor_not_running (off / tripped / coast-down)"] = int((m_idle & ~m_sensor & ~m_invalid).sum())
    rep["excluded_unsupported_label"] = int((m_cls & ~m_sensor & ~m_invalid & ~m_idle).sum())
    keep = ~(m_sensor | m_invalid | m_idle | m_cls)
    rep["kept"] = int(keep.sum())
    return w[keep].copy(), rep


# --------------------------------------------------------------------------- isolation forest
def train_isolation_forest(cfg: dict[str, Any], w: pd.DataFrame, names: list[str], ids: dict[str, str]) -> dict[str, Any]:
    c = cfg["isolation_forest"]
    if_names = [n for n in (c.get("features") or names) if n in names and not n.startswith("mode_") and n not in CONTEXT_FEATURES]
    F = feature_frame(w)
    healthy = (w["label_motor_condition"] == "normal") & (w["label_sensor_condition"] == "valid") & \
              (w["dq_state"] == "valid") & (w["running_fraction"] >= 0.5)
    tr = healthy & (w["split"] == "train")
    va = healthy & (w["split"] == "validation")
    cond_norm = bool(c.get("condition_normalization", False))
    settings = list(c.get("speed_settings_rpm", [15000, 18500, 22000]))
    pre = Preprocessor.fit(F[tr], if_names, standardize=not cond_norm, max_missing=cfg["uncertainty"]["max_missing_features"],
                           feature_version=FEATURE_VERSION)
    cond_stats = None
    if cond_norm:
        cond_stats = fit_condition_stats(pre.matrix(F[tr], check=False), keys_for(w[tr], settings), int(c.get("min_condition_samples", 60)))

    def transform(mask) -> np.ndarray:
        M = pre.matrix(F[mask], check=False)
        return apply_condition_stats(M, keys_for(w[mask], settings), cond_stats) if cond_norm else M

    model = IsolationForest(n_estimators=c["n_estimators"], max_samples=min(c["max_samples"], int(tr.sum())),
                            max_features=c["max_features"], random_state=c["random_state"], n_jobs=-1)
    model.fit(transform(tr))
    score = lambda mask: -model.score_samples(transform(mask))  # noqa: E731  higher = more abnormal

    q = 1.0 - float(c["target_fpr"])
    s_va = score(va)
    thr_global = float(np.quantile(s_va, q))
    thr_mode = {}
    if c.get("per_mode_thresholds"):
        for mode, g in w[va].groupby("operating_mode"):
            if len(g) >= c["min_mode_samples"]:
                thr_mode[str(mode)] = float(np.quantile(score(w.index.isin(g.index)), q))

    def thresholds_for(df: pd.DataFrame) -> np.ndarray:
        return np.array([thr_mode.get(str(m), thr_global) for m in df["operating_mode"]])

    # ---- held-out test evaluation (valid data, running motor)
    te = (w["split"] == "test") & (w["label_sensor_condition"] == "valid") & (w["dq_state"] != "invalid") & \
         (w["running_fraction"] >= 0.5)
    wt = w[te]
    st = score(te)
    flag = st > thresholds_for(wt)
    y_ab = (wt["label_motor_condition"] != "normal").to_numpy()
    overall = binary_detection(y_ab, flag, st)
    per_mode = {str(m): binary_detection(y_ab[(wt["operating_mode"] == m).to_numpy()], flag[(wt["operating_mode"] == m).to_numpy()],
                                         st[(wt["operating_mode"] == m).to_numpy()]) for m in wt["operating_mode"].unique()}
    per_class_recall = {cl: float(flag[(wt["label_motor_condition"] == cl).to_numpy()].mean())
                        for cl in sorted(wt["label_motor_condition"].unique()) if cl != "normal"}
    # detection delay in replayed (window-by-window) test recordings
    delays: dict[str, list[float]] = {}
    missed: dict[str, int] = {}
    wt2 = wt.assign(_flag=flag)
    loader_labels = ids["_labels"]
    for run, g in wt2.groupby("run_id"):
        lab = loader_labels.get(run, {})
        for f in lab.get("faults", [])[:1]:
            after = g[g["end_s"] > f["start_s"]].sort_values("end_s")
            hit = after[after["_flag"]]
            if len(hit):
                delays.setdefault(f["condition"], []).append(float(hit["end_s"].iloc[0] - f["start_s"]))
            else:
                missed[f["condition"]] = missed.get(f["condition"], 0) + 1
    delay = {k: {"median_s": float(np.median(v)), "p90_s": float(np.percentile(v, 90)), "detected_runs": len(v),
                 "missed_runs": missed.get(k, 0)} for k, v in delays.items()}
    for k, n in missed.items():
        delay.setdefault(k, {"median_s": None, "p90_s": None, "detected_runs": 0, "missed_runs": n})

    version = registry.new_version("isolation_forest", {"c": c, "n": int(tr.sum()), "ids": ids["dataset_id"]})
    d = registry.version_dir("isolation_forest", version)
    with open(d / "model.pkl", "wb") as fh:
        pickle.dump(model, fh)
    pre.save(d / "preprocessor.json")
    meta = {
        "model": "isolation_forest", "version": version, "feature_version": FEATURE_VERSION,
        "condition_normalization": {"enabled": cond_norm, "speed_settings_rpm": settings,
                                    "key": "operating_mode|speed setting from target_rpm_mean (observable)",
                                    "stats": cond_stats},
        "features": if_names, "score_direction": "anomaly_score = -IsolationForest.score_samples(x); HIGHER = MORE ABNORMAL",
        "thresholds": {"global": thr_global, "per_operating_mode": thr_mode,
                       "calibration": f"{q:.3f} quantile of VALIDATION healthy windows (target FPR {c['target_fpr']})"},
        "training": {"config": c, "train_windows_healthy": int(tr.sum()), "validation_windows_healthy": int(va.sum())},
        "dataset_id": ids["dataset_id"], "split_id": ids["split_id"], "synthetic_only": True,
    }
    metrics = {"test_overall": overall, "test_per_operating_mode": per_mode, "test_recall_per_fault_class": per_class_recall,
               "detection_delay_s": delay,
               "note": "synthetic test set; FPR is per 1 s window, not converted to real-world alarm rates"}
    registry.write_json(d, "metadata.json", meta)
    registry.write_json(d, "metrics.json", metrics)
    registry.set_current("isolation_forest", version)
    return {"version": version, "metrics": metrics, "meta": meta}


# --------------------------------------------------------------------------- xgboost
def train_xgboost(cfg: dict[str, Any], w: pd.DataFrame, names: list[str], classes: list[str], ids: dict[str, str],
                  feature_subset: list[str] | None = None, tag: str = "xgboost", register: bool = True) -> dict[str, Any]:
    c = cfg["xgboost"]
    names = feature_subset or names
    present = [k for k in classes if (w["label_motor_condition"] == k).any()]
    excluded = [k for k in classes if k not in present]
    label_to_idx = {k: i for i, k in enumerate(present)}
    F = feature_frame(w)
    tr, va, te = (w["split"] == s for s in ("train", "validation", "test"))
    pre = Preprocessor.fit(F[tr], names, standardize=False, max_missing=cfg["uncertainty"]["max_missing_features"],
                           feature_version=FEATURE_VERSION)
    Xtr, Xva, Xte = pre.matrix(F[tr], check=False), pre.matrix(F[va], check=False), pre.matrix(F[te], check=False)
    ytr = w.loc[tr, "label_motor_condition"].map(label_to_idx).to_numpy()
    yva = w.loc[va, "label_motor_condition"].map(label_to_idx).to_numpy()
    yte = w.loc[te, "label_motor_condition"].map(label_to_idx).to_numpy()
    sw = compute_sample_weight("balanced", ytr) if c.get("class_weighting") == "balanced" else None

    search = []
    best = None
    for i, override in enumerate([{}] + list(c.get("search", []))):
        params = {**c["base"], **override}
        m = XGBClassifier(objective="multi:softprob", num_class=len(present), tree_method="hist", eval_metric="mlogloss",
                          early_stopping_rounds=c["early_stopping_rounds"], random_state=c["random_state"], n_jobs=-1, **params)
        m.fit(Xtr, ytr, sample_weight=sw, eval_set=[(Xva, yva)], verbose=False)
        pv = m.predict_proba(Xva)
        f1 = classification_report([present[k] for k in yva], [present[k] for k in pv.argmax(1)], present)["macro_f1"]
        search.append({"params": params, "best_iteration": int(m.best_iteration), "val_macro_f1": f1})
        if best is None or f1 > best[0]:
            best = (f1, m, params)
    _, model, params = best

    p_va_raw = model.predict_proba(Xva)
    T = fit_temperature(p_va_raw, yva)
    p_va = softmax_T(p_va_raw, T)
    t0 = time.perf_counter()
    p_te = softmax_T(model.predict_proba(Xte), T)
    batch_ms = (time.perf_counter() - t0) * 1000 / max(1, len(Xte))
    pred = np.array(present)[p_te.argmax(1)]
    truth = w.loc[te, "label_motor_condition"].to_numpy()
    report = classification_report(truth, pred, present)
    report["latency"] = {"single_window": latency_ms(lambda: softmax_T(model.predict_proba(Xte[:1]), T)),
                         "batch_mean_ms_per_window": batch_ms}
    # uncertainty policy evaluated on test
    u = cfg["uncertainty"]
    srt = np.sort(p_te, 1)
    certain = (srt[:, -1] >= u["min_confidence"]) & (srt[:, -1] - srt[:, -2] >= u["min_margin"])
    report["uncertainty_policy"] = {
        "fraction_uncertain": float(1 - certain.mean()),
        "accuracy_when_certain": float((pred[certain] == truth[certain]).mean()) if certain.any() else None,
        "accuracy_when_uncertain": float((pred[~certain] == truth[~certain]).mean()) if (~certain).any() else None}
    report["calibration"] = {
        "temperature": T,
        "validation_ece_before": expected_calibration_error(p_va_raw, yva), "validation_ece_after": expected_calibration_error(p_va, yva),
        "test_ece": expected_calibration_error(p_te, yte), "test_brier": brier(p_te, yte),
        "note": "probabilities are calibrated against synthetic labels only; not a probability of physical failure"}
    wt = w[te].assign(_pred=pred)
    breakdown = {}
    for col in ("motor_id", "operating_mode", "load_level", "label_severity", "speed_setting_rpm"):
        breakdown[col] = {str(k): {"n": int(len(g)), "accuracy": float((g["_pred"] == g["label_motor_condition"]).mean()),
                                   "macro_f1": classification_report(g["label_motor_condition"], g["_pred"], present)["macro_f1"]}
                          for k, g in wt.groupby(col)}
    report["breakdown"] = breakdown
    gain = model.get_booster().get_score(importance_type="gain")
    importance = sorted(((names[int(k[1:])], float(v)) for k, v in gain.items()), key=lambda x: -x[1])

    out = {"report": report, "search": search, "selected_params": params, "classes": present,
           "excluded_classes_no_examples": excluded, "importance": importance[:30], "model": model, "pre": pre, "T": T}
    if register:
        version = registry.new_version(tag, {"params": params, "names": names, "ids": ids["dataset_id"]})
        d = registry.version_dir(tag, version)
        model.save_model(str(d / "model.json"))
        pre.save(d / "preprocessor.json")
        registry.write_json(d, "label_map.json", {"classes": present, "index": label_to_idx})
        registry.write_json(d, "metadata.json", {
            "model": tag, "version": version, "feature_version": FEATURE_VERSION, "features": names,
            "objective": "multi:softprob", "best_iteration": int(model.best_iteration), "selected_params": params,
            "hyperparameter_search": search, "selection_metric": "validation macro-F1",
            "calibration": {"method": "temperature scaling on validation", "temperature": T},
            "confidence_thresholds": cfg["uncertainty"], "class_weighting": c.get("class_weighting"),
            "dataset_id": ids["dataset_id"], "split_id": ids["split_id"], "synthetic_only": True,
            "global_importance_gain": importance[:30]})
        registry.write_json(d, "feature_schema.json", feature_schema())
        registry.write_json(d, "metrics.json", {k: v for k, v in report.items()})
        registry.set_current(tag, version)
        out["version"] = version
    return out


# --------------------------------------------------------------------------- data quality eval
def data_quality_eval(w: pd.DataFrame) -> dict[str, Any]:
    out = {}
    for lab, g in w.groupby("label_sensor_condition"):
        out[str(lab)] = {"windows": int(len(g)), "dq_state": g["dq_state"].value_counts().to_dict(),
                         "dq_label": g["dq_label"].value_counts().head(6).to_dict(),
                         "blocked_from_xgboost": float((~g["suit_xgboost"].astype(bool)).mean())}
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default="config/pipeline.yaml")
    ap.add_argument("--rebuild", action="store_true", help="rebuild the window feature table")
    ap.add_argument("--no-robustness", action="store_true")
    a = ap.parse_args()
    cfg = load_yaml(a.config)
    cache = resolve_path(cfg["dataset"]["window_cache"])
    if a.rebuild or not cache.exists():
        build(a.config)
    w = pd.read_parquet(cache)
    loader = DatasetLoader(cfg["dataset"]["root"])
    manifest = make_manifest(w, loader.dataset_id())
    save_manifest(manifest, resolve_path("artifacts/splits/split_manifest.json"))
    w = apply_manifest(w, manifest)
    ids = {"dataset_id": loader.dataset_id(), "split_id": manifest["split_id"],
           "_labels": {r: loader.labels_for(r) for r in w["run_id"].unique()}}
    names = [n for n in model_feature_names() if f"f__{n}" in w.columns]
    classes = list(cfg["classes"]["motor"])
    REPORTS.mkdir(parents=True, exist_ok=True)

    print("training Isolation Forest ...", flush=True)
    iso = train_isolation_forest(cfg, w, names, ids)
    cw, excl = select_classifier_windows(w, classes, cfg["windowing"]["min_running_fraction_for_classifier"])
    print(f"training XGBoost on {excl['kept']} windows ...", flush=True)
    xgb = train_xgboost(cfg, cw, names, classes, ids)
    vib_names = [n for n in names if n.startswith("vib_")]
    xgb_vib = train_xgboost(cfg, cw, names, classes, ids, feature_subset=vib_names, tag="xgboost_vibration_only")

    # Shortcut probe: if "context-only" features (how warm the motor is, how long it has run) can already
    # separate the classes, the synthetic generator is leaking labels through scenario settings.
    probe_feats = [n for n in ("winding_temp_c", "winding_temp_max_c", "controller_temp_c", "run_time_s") if n in names]
    probe = train_xgboost(cfg, cw, names, classes, ids, feature_subset=probe_feats, register=False)["report"]
    shortcut = {"features": probe_feats, "test_macro_f1": probe["macro_f1"],
                "per_class_recall": {k: v["recall"] for k, v in probe["per_class"].items()},
                "warning": probe["macro_f1"] > 0.5,
                "note": "high scores mean temperature level / run time alone reveal the class (dataset shortcut)"}

    rob = None
    if not a.no_robustness:
        from .robustness import noise_robustness
        print("noise robustness ...", flush=True)
        rob = noise_robustness(cfg, loader, w, xgb)

    summary = {
        "synthetic_only": True,
        "dataset_id": ids["dataset_id"], "split_id": manifest["split_id"], "split": {k: v for k, v in manifest.items() if k != "runs"},
        "classifier_window_selection": excl,
        "class_counts": {s: cw[cw["split"] == s]["label_motor_condition"].value_counts().to_dict() for s in ("train", "validation", "test")},
        "isolation_forest": {"version": iso["version"], **iso["metrics"], "thresholds": iso["meta"]["thresholds"]},
        "xgboost": {"version": xgb["version"], "selected_params": xgb["selected_params"], "search": xgb["search"],
                    "excluded_classes_no_examples": xgb["excluded_classes_no_examples"], "test": xgb["report"],
                    "top_features_gain": xgb["importance"][:15]},
        "xgboost_vibration_only": {"version": xgb_vib["version"], "test": {k: xgb_vib["report"][k] for k in
                                   ("accuracy", "balanced_accuracy", "macro_f1", "weighted_f1", "per_class")}},
        "noise_robustness": rob,
        "shortcut_probe": shortcut,
        "data_quality_eval": data_quality_eval(w),
    }
    (REPORTS / "training_report.json").write_text(json.dumps(summary, indent=1, default=str))
    r = xgb["report"]
    print(f"IF   test: FPR {iso['metrics']['test_overall']['false_positive_rate_healthy']:.3f} "
          f"recall {iso['metrics']['test_overall']['recall_abnormal']:.3f} ROC-AUC {iso['metrics']['test_overall'].get('roc_auc', float('nan')):.3f}")
    print(f"XGB  test: macro-F1 {r['macro_f1']:.3f} balanced-acc {r['balanced_accuracy']:.3f} acc {r['accuracy']:.3f}")
    print(f"XGB vib-only macro-F1 {xgb_vib['report']['macro_f1']:.3f}")
    print(f"shortcut probe (temperature + run time only) macro-F1 {shortcut['test_macro_f1']:.3f}"
          + ("  <-- WARNING: dataset shortcut" if shortcut["warning"] else ""))
    print(f"report -> {REPORTS / 'training_report.json'}")


if __name__ == "__main__":
    main()
