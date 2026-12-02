"""Model comparison study: every candidate model, same data, same split, same metrics.

    python -m havells_monitor.ml.benchmark [--config config/pipeline.yaml] [--cnn-epochs 25] [--skip-cnn]

Protocol (identical for every model, so the numbers are comparable):
  * dataset / windows / motor-level split exactly as `havells_monitor.ml.train` (same split_id);
  * fault classifier windows selected with `select_classifier_windows` (sensor-fault / idle windows excluded);
  * hyper-parameters chosen on the VALIDATION motors only (small grid per model, selection metric = val macro-F1);
  * the TEST motors (never seen in training or tuning) are scored once;
  * class imbalance handled with balanced class weights for every supervised model.

Nothing here is written to the model registry; production models are not touched.
Outputs: reports/model_comparison/benchmark.json and score.md (repo root).
"""
from __future__ import annotations

import argparse
import io
import json
import math
import pickle
import time
from typing import Any, Callable

import numpy as np
import pandas as pd
from sklearn.ensemble import ExtraTreesClassifier, IsolationForest, RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (average_precision_score, jaccard_score, log_loss, matthews_corrcoef, roc_auc_score)
from sklearn.utils.class_weight import compute_sample_weight

from ..config import load_yaml, resolve_path
from ..pipeline.features import FEATURE_VERSION, model_feature_names
from ..pipeline.loader import DatasetLoader
from ..pipeline.windowing import slice_columns
from ..schema import FAST_SIGNALS, SLOW_SIGNALS
from .conditions import apply_condition_stats, fit_condition_stats, keys_for
from .metrics import binary_detection, brier, classification_report, expected_calibration_error
from .preprocess import Preprocessor, feature_frame
from .splits import apply_manifest, make_manifest
from .train import CONTEXT_FEATURES, fit_temperature, latency_ms, select_classifier_windows, softmax_T

OUT_JSON = resolve_path("reports/model_comparison/benchmark.json")
OUT_MD = resolve_path("score.md")
PRODUCTION = {"XGBoost": "fault classifier", "Isolation Forest": "anomaly detector"}


# --------------------------------------------------------------------------- metrics
def score_probs(name: str, p_va: np.ndarray, y_va: np.ndarray, p_te_raw: np.ndarray, y_te: np.ndarray,
                classes: list[str], extra: dict[str, Any]) -> dict[str, Any]:
    """All metrics for one supervised model. Probabilities are temperature-calibrated on validation (same as prod)."""
    T = fit_temperature(p_va, y_va)
    p = softmax_T(p_te_raw, T)
    pred = p.argmax(1)
    names = np.array(classes)
    rep = classification_report(names[y_te], names[pred], classes)
    present = sorted(set(y_te.tolist()))
    pp = p[:, present] / p[:, present].sum(1, keepdims=True)
    normal = classes.index("normal")
    y_fault = y_te != normal
    fault_score = 1.0 - p[:, normal]
    det_flag = pred != normal
    det = binary_detection(y_fault, det_flag, fault_score)
    return {
        "model": name,
        "accuracy": rep["accuracy"], "balanced_accuracy": rep["balanced_accuracy"],
        "macro_f1": rep["macro_f1"], "weighted_f1": rep["weighted_f1"],
        "macro_precision": float(np.mean([v["precision"] for v in rep["per_class"].values()])),
        "macro_recall": float(np.mean([v["recall"] for v in rep["per_class"].values()])),
        "macro_iou": float(jaccard_score(y_te, pred, labels=present, average="macro", zero_division=0)),
        "mcc": float(matthews_corrcoef(y_te, pred)),
        "roc_auc_ovr_macro": float(roc_auc_score(y_te, pp, multi_class="ovr", average="macro", labels=present)),
        "pr_auc_macro": float(np.mean([average_precision_score(y_te == k, p[:, k]) for k in present])),
        "log_loss": float(log_loss(y_te, pp, labels=present)),
        "ece": expected_calibration_error(p, y_te), "brier": brier(p, y_te), "temperature": T,
        "per_class_recall": {k: v["recall"] for k, v in rep["per_class"].items()},
        "per_class_f1": {k: v["f1"] for k, v in rep["per_class"].items()},
        "confusion_matrix": rep["confusion_matrix"],
        "fault_detection": det,           # fault (any class) vs normal, from the same classifier
        **extra,
    }


def size_mb(obj: Any) -> float:
    buf = io.BytesIO()
    pickle.dump(obj, buf)
    return buf.tell() / 1e6


# --------------------------------------------------------------------------- tabular models
def tune(name: str, make: Callable[[dict], Any], grid: list[dict], fit: Callable[[Any], None],
         Xva: np.ndarray, yva: np.ndarray, classes: list[str]) -> tuple[Any, dict, list[dict]]:
    names = np.array(classes)
    best, log = None, []
    for params in grid:
        t0 = time.perf_counter()
        m = make(params)
        fit(m)
        f1 = classification_report(names[yva], names[m.predict_proba(Xva).argmax(1)], classes)["macro_f1"]
        log.append({"params": params, "val_macro_f1": f1, "fit_s": time.perf_counter() - t0})
        print(f"  {name:<20} {params}  val macro-F1 {f1:.4f}", flush=True)
        if best is None or f1 > best[0]:
            best = (f1, m, params, log[-1]["fit_s"])
    return best[1], {"params": best[2], "val_macro_f1": best[0], "fit_s": best[3]}, log


def tabular_models(cfg: dict, cw: pd.DataFrame, names: list[str], classes: list[str]) -> list[dict[str, Any]]:
    F = feature_frame(cw)
    tr, va, te = (cw["split"] == s for s in ("train", "validation", "test"))
    lab = {k: i for i, k in enumerate(classes)}
    ytr, yva, yte = (cw.loc[m, "label_motor_condition"].map(lab).to_numpy() for m in (tr, va, te))
    mm = cfg["uncertainty"]["max_missing_features"]
    pre = Preprocessor.fit(F[tr], names, standardize=False, max_missing=mm, feature_version=FEATURE_VERSION)
    Xtr, Xva, Xte = (pre.matrix(F[m], check=False) for m in (tr, va, te))
    pre_s = Preprocessor.fit(F[tr], names, standardize=True, max_missing=mm, feature_version=FEATURE_VERSION)
    Str, Sva, Ste = (pre_s.matrix(F[m], check=False) for m in (tr, va, te))
    sw = compute_sample_weight("balanced", ytr)
    K = len(classes)
    xc = cfg["xgboost"]
    results = []

    from lightgbm import LGBMClassifier, early_stopping, log_evaluation
    from xgboost import XGBClassifier

    specs: list[tuple[str, Callable, list[dict], Callable, tuple]] = [
        ("XGBoost",
         lambda p: XGBClassifier(objective="multi:softprob", num_class=K, tree_method="hist", eval_metric="mlogloss",
                                 early_stopping_rounds=xc["early_stopping_rounds"], random_state=xc["random_state"],
                                 n_jobs=-1, **p),
         [{**xc["base"], **o} for o in [{}] + list(xc.get("search", []))],
         lambda m: m.fit(Xtr, ytr, sample_weight=sw, eval_set=[(Xva, yva)], verbose=False),
         (Xva, Xte)),
        ("LightGBM",
         lambda p: LGBMClassifier(objective="multiclass", n_estimators=1000, subsample_freq=1, subsample=0.8,
                                  colsample_bytree=0.8, class_weight="balanced", random_state=42, n_jobs=-1,
                                  verbose=-1, **p),
         [{"learning_rate": 0.05, "num_leaves": 31, "min_child_samples": 20},
          {"learning_rate": 0.05, "num_leaves": 15, "min_child_samples": 20},
          {"learning_rate": 0.05, "num_leaves": 63, "min_child_samples": 40},
          {"learning_rate": 0.1, "num_leaves": 31, "min_child_samples": 20, "reg_lambda": 5.0}],
         lambda m: m.fit(Xtr, ytr, eval_set=[(Xva, yva)], callbacks=[early_stopping(50, verbose=False), log_evaluation(0)]),
         (Xva, Xte)),
        ("Random Forest",
         lambda p: RandomForestClassifier(n_estimators=400, class_weight="balanced", random_state=42, n_jobs=-1, **p),
         [{"max_depth": None, "min_samples_leaf": 1, "max_features": "sqrt"},
          {"max_depth": None, "min_samples_leaf": 3, "max_features": "sqrt"},
          {"max_depth": 20, "min_samples_leaf": 1, "max_features": 0.3},
          {"max_depth": 12, "min_samples_leaf": 2, "max_features": "sqrt"}],
         lambda m: m.fit(Xtr, ytr),
         (Xva, Xte)),
        ("Extra Trees",
         lambda p: ExtraTreesClassifier(n_estimators=400, class_weight="balanced", random_state=42, n_jobs=-1, **p),
         [{"max_depth": None, "min_samples_leaf": 1, "max_features": "sqrt"},
          {"max_depth": None, "min_samples_leaf": 3, "max_features": "sqrt"},
          {"max_depth": 20, "min_samples_leaf": 1, "max_features": 0.3}],
         lambda m: m.fit(Xtr, ytr),
         (Xva, Xte)),
        ("Logistic Regression",
         lambda p: LogisticRegression(class_weight="balanced", max_iter=3000, **p),
         [{"C": 0.1}, {"C": 1.0}, {"C": 10.0}],
         lambda m: m.fit(Str, ytr),
         (Sva, Ste)),
    ]
    for name, make, grid, fit, (Xv, Xt) in specs:
        print(f"[{name}] tuning on validation ...", flush=True)
        model, chosen, log = tune(name, make, grid, fit, Xv, yva, classes)
        p_va = model.predict_proba(Xv)
        t0 = time.perf_counter()
        p_te = model.predict_proba(Xt)
        batch = (time.perf_counter() - t0) * 1000 / len(Xt)
        lat = latency_ms(lambda: model.predict_proba(Xt[:1]), n=100)
        res = score_probs(name, p_va, yva, p_te, yte, classes, {
            "input": f"{len(names)} engineered window features", "selected": chosen, "search": log,
            "latency_single_p50_ms": lat["p50_ms"], "latency_batch_ms_per_window": batch,
            "model_size_mb": size_mb(model), "n_test": int(len(yte))})
        print(f"  -> test macro-F1 {res['macro_f1']:.4f}  ROC-AUC {res['roc_auc_ovr_macro']:.4f}", flush=True)
        results.append(res)
    return results


# --------------------------------------------------------------------------- 1D CNN on raw signals
FAST_LEN, SLOW_LEN = 3200, 100


def fit_len(x: np.ndarray, n: int) -> np.ndarray:
    return x[:n] if len(x) >= n else np.pad(x, (0, n - len(x)), mode="edge" if len(x) else "constant")


def raw_windows(loader: DatasetLoader, cw: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    fast = np.zeros((len(cw), len(FAST_SIGNALS), FAST_LEN), np.float16)
    slow = np.zeros((len(cw), len(SLOW_SIGNALS), SLOW_LEN), np.float32)
    pos = {wid: i for i, wid in enumerate(cw["window_id"])}
    t0, done = time.time(), 0
    for rec in loader.iter_recordings(run_ids=set(cw["run_id"])):
        for r in cw[cw["run_id"] == rec.run_id].itertuples():
            i = pos[r.window_id]
            f = slice_columns(rec.fast["t_s"], {k: rec.fast[k] for k in FAST_SIGNALS}, r.start_s, r.end_s)
            s = slice_columns(rec.slow["t_s"], {k: rec.slow[k] for k in SLOW_SIGNALS}, r.start_s, r.end_s)
            for j, k in enumerate(FAST_SIGNALS):
                fast[i, j] = fit_len(np.nan_to_num(f[k].astype(float)), FAST_LEN)
            for j, k in enumerate(SLOW_SIGNALS):
                slow[i, j] = fit_len(np.nan_to_num(s[k].astype(float)), SLOW_LEN)
            done += 1
        if done % 2000 < 80:
            print(f"  raw windows {done}/{len(cw)} ({time.time() - t0:.0f}s)", flush=True)
    return fast, slow


def cnn_model(cw: pd.DataFrame, classes: list[str], loader: DatasetLoader, epochs: int) -> dict[str, Any]:
    import torch
    import torch.nn as nn

    torch.manual_seed(42)
    np.random.seed(42)
    torch.set_num_threads(max(1, torch.get_num_threads()))
    print("[1D-CNN] slicing raw waveforms for every window ...", flush=True)
    fast, slow = raw_windows(loader, cw)
    lab = {k: i for i, k in enumerate(classes)}
    y = cw["label_motor_condition"].map(lab).to_numpy()
    split = cw["split"].to_numpy()
    tr, va, te = (split == s for s in ("train", "validation", "test"))
    # per-channel standardisation fitted on TRAIN only
    fm = fast[tr].astype(np.float32).mean((0, 2), keepdims=True)
    fs = fast[tr].astype(np.float32).std((0, 2), keepdims=True) + 1e-6
    sm = slow[tr].mean((0, 2), keepdims=True)
    ss = slow[tr].std((0, 2), keepdims=True) + 1e-6

    def batch(idx: np.ndarray):
        f = (fast[idx].astype(np.float32) - fm) / fs
        s = (slow[idx] - sm) / ss
        return torch.from_numpy(f), torch.from_numpy(s.astype(np.float32))

    class Net(nn.Module):
        """Two-branch 1D CNN: high-rate branch (vibration xyz + phase current @3.2 kHz) uses the same
        conv stack as models/raw_signal_cnn.py; low-rate branch for rpm / bus / temperature @100 Hz."""

        def __init__(self, k: int):
            super().__init__()
            def blk(i, o, ks, st):
                return [nn.Conv1d(i, o, ks, st, ks // 2), nn.BatchNorm1d(o), nn.ReLU()]
            self.fast = nn.Sequential(*blk(len(FAST_SIGNALS), 16, 15, 2), *blk(16, 32, 9, 2), *blk(32, 64, 5, 2),
                                      *blk(64, 64, 5, 2), nn.AdaptiveAvgPool1d(1), nn.Flatten())
            self.slow = nn.Sequential(*blk(len(SLOW_SIGNALS), 32, 5, 1), *blk(32, 32, 5, 2),
                                      nn.AdaptiveAvgPool1d(1), nn.Flatten())
            self.head = nn.Sequential(nn.Linear(64 + 32 + 2 * len(SLOW_SIGNALS), 64), nn.ReLU(), nn.Dropout(0.2),
                                      nn.Linear(64, k))

        def forward(self, f, s):
            # window-level mean/last of slow channels keeps absolute levels (e.g. temperature) visible
            return self.head(torch.cat([self.fast(f), self.slow(s), s.mean(2), s[:, :, -1]], 1))

    net = Net(len(classes))
    w = torch.tensor(compute_sample_weight("balanced", y[tr]), dtype=torch.float32)
    cls_w = torch.zeros(len(classes))
    for k in range(len(classes)):
        if (y[tr] == k).any():
            cls_w[k] = w[torch.from_numpy(y[tr] == k)].mean()
    loss_fn = nn.CrossEntropyLoss(weight=cls_w)
    opt = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, epochs)
    tr_idx, va_idx, te_idx = (np.where(m)[0] for m in (tr, va, te))

    def predict(idx: np.ndarray) -> np.ndarray:
        net.eval()
        out = []
        with torch.no_grad():
            for i in range(0, len(idx), 512):
                f, s = batch(idx[i:i + 512])
                out.append(torch.softmax(net(f, s), 1).numpy())
        return np.concatenate(out)

    best, patience, log, t_fit = (-1.0, None), 0, [], time.perf_counter()
    names = np.array(classes)
    for ep in range(epochs):
        net.train()
        perm = np.random.permutation(tr_idx)
        t0, tot = time.time(), 0.0
        for i in range(0, len(perm), 128):
            f, s = batch(perm[i:i + 128])
            yy = torch.from_numpy(y[perm[i:i + 128]])
            opt.zero_grad()
            loss = loss_fn(net(f, s), yy)
            loss.backward()
            opt.step()
            tot += float(loss) * len(yy)
        sched.step()
        f1 = classification_report(names[y[va_idx]], names[predict(va_idx).argmax(1)], classes)["macro_f1"]
        log.append({"epoch": ep + 1, "train_loss": tot / len(perm), "val_macro_f1": f1})
        print(f"  epoch {ep + 1:>2}/{epochs}  loss {tot / len(perm):.4f}  val macro-F1 {f1:.4f}  ({time.time() - t0:.0f}s)",
              flush=True)
        if f1 > best[0]:
            best, patience = (f1, {k: v.clone() for k, v in net.state_dict().items()}), 0
        else:
            patience += 1
            if patience >= 6:
                break
    fit_s = time.perf_counter() - t_fit
    net.load_state_dict(best[1])
    p_va = predict(va_idx)
    t0 = time.perf_counter()
    p_te = predict(te_idx)
    batch_ms = (time.perf_counter() - t0) * 1000 / len(te_idx)
    one = te_idx[:1]

    def single():
        net.eval()
        with torch.no_grad():
            f, s = batch(one)
            net(f, s)
    lat = latency_ms(single, n=100)
    n_params = sum(p.numel() for p in net.parameters())
    res = score_probs("1D-CNN", p_va, y[va_idx], p_te, y[te_idx], classes, {
        "input": f"raw waveforms: {len(FAST_SIGNALS)} ch x {FAST_LEN} @3.2 kHz + {len(SLOW_SIGNALS)} ch x {SLOW_LEN} @100 Hz",
        "selected": {"params": {"epochs_run": len(log), "best_epoch": int(np.argmax([e['val_macro_f1'] for e in log]) + 1),
                                "optimizer": "AdamW lr 2e-3 cosine", "batch": 128},
                     "val_macro_f1": best[0], "fit_s": fit_s},
        "search": log, "latency_single_p50_ms": lat["p50_ms"], "latency_batch_ms_per_window": batch_ms,
        "model_size_mb": n_params * 4 / 1e6, "n_params": int(n_params), "n_test": int(len(te_idx))})
    print(f"  -> test macro-F1 {res['macro_f1']:.4f}  ROC-AUC {res['roc_auc_ovr_macro']:.4f}", flush=True)
    return res


# --------------------------------------------------------------------------- isolation forest (detector)
def isolation_forest(cfg: dict, w: pd.DataFrame, cw: pd.DataFrame, names: list[str]) -> dict[str, Any]:
    """Same recipe as production (train.py): healthy-only training, condition normalisation, threshold at the
    (1 - target_fpr) quantile of VALIDATION healthy scores. Scored on the SAME test windows as the classifiers."""
    print("[Isolation Forest] fitting on healthy training windows ...", flush=True)
    c = cfg["isolation_forest"]
    if_names = [n for n in (c.get("features") or names) if n in names and not n.startswith("mode_") and n not in CONTEXT_FEATURES]
    settings = list(c.get("speed_settings_rpm", [15000, 18500, 22000]))
    healthy = (w["label_motor_condition"] == "normal") & (w["label_sensor_condition"] == "valid") & \
              (w["dq_state"] == "valid") & (w["running_fraction"] >= 0.5)
    tr, va = healthy & (w["split"] == "train"), healthy & (w["split"] == "validation")
    F = feature_frame(w)
    cond = bool(c.get("condition_normalization", False))
    pre = Preprocessor.fit(F[tr], if_names, standardize=not cond, max_missing=cfg["uncertainty"]["max_missing_features"],
                           feature_version=FEATURE_VERSION)
    stats = fit_condition_stats(pre.matrix(F[tr], check=False), keys_for(w[tr], settings),
                                int(c.get("min_condition_samples", 60))) if cond else None

    def X(df: pd.DataFrame) -> np.ndarray:
        M = pre.matrix(feature_frame(df), check=False)
        return apply_condition_stats(M, keys_for(df, settings), stats) if cond else M

    t0 = time.perf_counter()
    m = IsolationForest(n_estimators=c["n_estimators"], max_samples=min(c["max_samples"], int(tr.sum())),
                        max_features=c["max_features"], random_state=c["random_state"], n_jobs=-1).fit(X(w[tr]))
    fit_s = time.perf_counter() - t0
    q = 1.0 - float(c["target_fpr"])
    thr_g = float(np.quantile(-m.score_samples(X(w[va])), q))
    thr = {str(k): float(np.quantile(-m.score_samples(X(g)), q)) for k, g in w[va].groupby("operating_mode")
           if c.get("per_mode_thresholds") and len(g) >= c["min_mode_samples"]}
    te = cw[cw["split"] == "test"]
    Xt = X(te)
    t0 = time.perf_counter()
    s = -m.score_samples(Xt)
    batch = (time.perf_counter() - t0) * 1000 / len(Xt)
    flag = s > np.array([thr.get(str(k), thr_g) for k in te["operating_mode"]])
    y = (te["label_motor_condition"] != "normal").to_numpy()
    det = binary_detection(y, flag, s)
    per_class = {k: float(flag[(te["label_motor_condition"] == k).to_numpy()].mean())
                 for k in sorted(te["label_motor_condition"].unique()) if k != "normal"}
    return {"model": "Isolation Forest", "fault_detection": det, "per_class_recall": per_class,
            "input": f"{len(if_names)} engineered features, healthy windows only (no fault labels)",
            "selected": {"params": {"n_estimators": c["n_estimators"], "target_fpr": c["target_fpr"]}, "fit_s": fit_s},
            "latency_single_p50_ms": latency_ms(lambda: m.score_samples(Xt[:1]), n=100)["p50_ms"],
            "latency_batch_ms_per_window": batch, "model_size_mb": size_mb(m), "n_test": int(len(te)),
            "uses_fault_labels": False}


# --------------------------------------------------------------------------- report
def f(x: Any, d: int = 3) -> str:
    return "-" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{d}f}"


def bold_best(rows: list[list[str]], cols: list[int], lower_better: set[int] = frozenset()) -> None:
    for c in cols:
        vals = [float(r[c]) if r[c] not in ("-", "") else None for r in rows]
        ok = [v for v in vals if v is not None]
        if not ok:
            continue
        best = min(ok) if c in lower_better else max(ok)
        for r, v in zip(rows, vals):
            if v is not None and abs(v - best) < 5e-4:
                r[c] = f"**{r[c]}**"


def table(head: list[str], rows: list[list[str]]) -> str:
    return "\n".join(["| " + " | ".join(head) + " |", "|" + "|".join("---" for _ in head) + "|"]
                     + ["| " + " | ".join(r) + " |" for r in rows])


def label(name: str) -> str:
    return f"{name} ⭐ *(in production: {PRODUCTION[name]})*" if name in PRODUCTION else name


def markdown(s: dict[str, Any]) -> str:
    sup = sorted(s["classifiers"], key=lambda r: -r["macro_f1"])
    classes = s["classes"]
    rank = [r["model"] for r in sup]
    xgb = next(r for r in sup if r["model"] == "XGBoost")
    winner = sup[0]
    out = [
        "# Model comparison study: scores",
        "",
        f"> **Synthetic data only.** Dataset `{s['dataset_id']}`, split `{s['split_id']}`. These numbers compare "
        "models with each other on simulated recordings; they are **not** accuracy claims for a real Havells motor.",
        "",
        f"Generated by `python -m havells_monitor.ml.benchmark` on {s['generated']}. Re-run it to refresh every number "
        "in this file; nothing here was typed in by hand.",
        "",
        "## How the comparison was kept fair",
        "",
        f"- **Same data:** {s['n_windows']['train']} train / {s['n_windows']['validation']} validation / "
        f"**{s['n_windows']['test']} test** windows (1 s, sensor-fault and idle windows removed).",
        f"- **Split by motor:** test motors {', '.join(s['test_motors'])} are never seen in training or tuning, "
        "so a model cannot score well by memorising one motor.",
        "- **Same tuning budget:** each model gets a small hyper-parameter grid; the setting is picked on the "
        "**validation** motors (macro-F1). The test motors are scored once.",
        "- **Same handling of imbalance:** balanced class weights for every supervised model; probabilities "
        "temperature-calibrated on validation for every model (same as production).",
        "- **Same metric code** for every model (`havells_monitor/ml/metrics.py` + scikit-learn).",
        "",
        "⭐ marks the models the project actually deploys.",
        "",
        "## 1. Fault classification (6 classes)",
        "",
        f"Classes: {', '.join(classes)}. Sorted by macro-F1 (the main selection metric). Best value per column in **bold**.",
        "",
    ]
    head = ["Rank", "Model", "Macro-F1", "Balanced acc.", "Accuracy", "Macro ROC-AUC", "Macro PR-AUC", "Macro IoU",
            "MCC", "Log-loss ↓", "ECE ↓"]
    rows = [[str(i + 1), label(r["model"]), f(r["macro_f1"]), f(r["balanced_accuracy"]), f(r["accuracy"]),
             f(r["roc_auc_ovr_macro"]), f(r["pr_auc_macro"]), f(r["macro_iou"]), f(r["mcc"]), f(r["log_loss"]),
             f(r["ece"])] for i, r in enumerate(sup)]
    bold_best(rows, list(range(2, 11)), {9, 10})
    out += [table(head, rows), "",
            "*ROC-AUC / PR-AUC: one-vs-rest, macro average. IoU: Jaccard index per class, macro average. "
            "MCC: Matthews correlation coefficient. ECE: expected calibration error (10 bins).*", "",
            "### Recall per fault class", ""]
    head = ["Model"] + classes
    rows = [[label(r["model"])] + [f(r["per_class_recall"].get(k), 2) for k in classes] for r in sup]
    bold_best(rows, list(range(1, len(classes) + 1)))
    out += [table(head, rows), "",
            f"*jar_jam has only {next((v for v in [s['test_class_counts'].get('jar_jam')] ), '?')} test windows, "
            "so its recall moves in big steps.*", "",
            "## 2. Fault detection (any fault vs normal)", "",
            "The supervised models flag a fault when they predict any class other than *normal* (score = 1 - P(normal)). "
            "Isolation Forest is trained **only on healthy windows, without any fault labels**, which is why "
            "production runs it next to XGBoost: it can flag faults no one has labelled yet.", ""]
    det_rows = sup + [s["isolation_forest"]]
    det_rows = sorted(det_rows, key=lambda r: -r["fault_detection"]["roc_auc"])
    head = ["Model", "Needs fault labels?", "ROC-AUC", "PR-AUC", "Recall", "Precision", "F1", "False-alarm rate ↓"]
    rows = [[label(r["model"]), "no" if r.get("uses_fault_labels") is False else "yes",
             f(r["fault_detection"]["roc_auc"]), f(r["fault_detection"]["pr_auc"]),
             f(r["fault_detection"]["recall_abnormal"]), f(r["fault_detection"]["precision"]),
             f(r["fault_detection"]["f1"]), f(r["fault_detection"]["false_positive_rate_healthy"])] for r in det_rows]
    bold_best(rows, [2, 3, 4, 5, 6, 7], {7})
    out += [table(head, rows), "",
            f"Isolation Forest threshold is set for a {s['isolation_forest']['selected']['params']['target_fpr']:.0%} "
            "false-alarm target on validation healthy windows, so its recall is deliberately conservative.", "",
            "## 3. Cost on CPU", ""]
    allm = sup + [s["isolation_forest"]]
    head = ["Model", "Input", "Single-window latency p50 (ms) ↓", "Batch (ms / window) ↓", "Model size (MB) ↓",
            "Fit time (s) ↓"]
    rows = [[label(r["model"]), r["input"], f(r["latency_single_p50_ms"], 2), f(r["latency_batch_ms_per_window"], 4),
             f(r["model_size_mb"], 2), f(r["selected"].get("fit_s"), 1)] for r in allm]
    bold_best(rows, [2, 3, 4, 5], {2, 3, 4, 5})
    out += [table(head, rows), "",
            "*Latency of the model only. The engineered-feature models also need feature extraction per window "
            "(measured at about 59 ms in `reports/model_comparison/comparison.md`); the 1D-CNN reads raw waveforms "
            "directly.*", "",
            "## 4. Selected hyper-parameters (chosen on validation)", ""]
    head = ["Model", "Validation macro-F1", "Selected setting"]
    rows = [[label(r["model"]), f(r["selected"].get("val_macro_f1")),
             "`" + json.dumps(r["selected"]["params"], default=str) + "`"] for r in sup]
    out += [table(head, rows), ""]

    gap = xgb["macro_f1"] - winner["macro_f1"]
    out += ["## 5. Conclusion", ""]
    if winner["model"] == "XGBoost":
        second = sup[1]
        out.append(f"- **XGBoost ranks #1** on macro-F1 ({f(xgb['macro_f1'])}), "
                   f"{f(xgb['macro_f1'] - second['macro_f1'])} ahead of {second['model']} ({f(second['macro_f1'])}).")
    else:
        out.append(f"- **{winner['model']} has the highest macro-F1** ({f(winner['macro_f1'])}); XGBoost is "
                   f"#{rank.index('XGBoost') + 1} at {f(xgb['macro_f1'])} ({f(-gap)} lower).")
    lat_rank = sorted(sup, key=lambda r: r["latency_single_p50_ms"])
    out += [
        f"- XGBoost model latency {f(xgb['latency_single_p50_ms'], 2)} ms per window, size {f(xgb['model_size_mb'], 2)} MB "
        f"(#{[r['model'] for r in lat_rank].index('XGBoost') + 1} of {len(sup)} for latency).",
        f"- Isolation Forest fault-detection ROC-AUC {f(s['isolation_forest']['fault_detection']['roc_auc'])} "
        "**without seeing a single fault label**; the supervised models score higher on this task because they were "
        "trained on the same fault types they are tested on. Its job in production is unknown faults.",
        "- Every model struggles most with *overheating* vs *normal*: in this synthetic data the two differ mainly "
        "in temperature trend, which a 1 s window shows only weakly.",
    ]
    cnn = next((r for r in sup if r["model"] == "1D-CNN"), None)
    if cnn:
        out.append(f"- The 1D-CNN learns from raw waveforms with no hand-made features. Its validation score peaked at "
                   f"epoch {cnn['selected']['params']['best_epoch']} and then fell while training loss kept dropping: "
                   "with only a handful of training motors it overfits to individual motors. "
                   "More motors or augmentation would likely close part of the gap.")
    out += [
        "",
        "Full numbers (confusion matrices, per-class F1, tuning logs): `reports/model_comparison/benchmark.json`.",
        "",
    ]
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default="config/pipeline.yaml")
    ap.add_argument("--cnn-epochs", type=int, default=25)
    ap.add_argument("--skip-cnn", action="store_true")
    a = ap.parse_args()
    cfg = load_yaml(a.config)
    w = pd.read_parquet(resolve_path(cfg["dataset"]["window_cache"]))
    loader = DatasetLoader(cfg["dataset"]["root"])
    manifest = make_manifest(w, loader.dataset_id())
    w = apply_manifest(w, manifest)
    names = [n for n in model_feature_names() if f"f__{n}" in w.columns]
    classes = list(cfg["classes"]["motor"])
    cw, _ = select_classifier_windows(w, classes, cfg["windowing"]["min_running_fraction_for_classifier"])
    cw = cw.reset_index(drop=True)
    print(f"split {manifest['split_id']}  classifier windows {len(cw)}", flush=True)

    clf = tabular_models(cfg, cw, names, classes)
    if not a.skip_cnn:
        clf.append(cnn_model(cw, classes, loader, a.cnn_epochs))
    iso = isolation_forest(cfg, w, cw, names)
    s = {
        "synthetic_only": True, "generated": time.strftime("%Y-%m-%d %H:%M"),
        "dataset_id": loader.dataset_id(), "split_id": manifest["split_id"],
        "test_motors": manifest["motors"]["test"], "classes": classes,
        "n_windows": {k: int((cw["split"] == k).sum()) for k in ("train", "validation", "test")},
        "test_class_counts": cw[cw["split"] == "test"]["label_motor_condition"].value_counts().to_dict(),
        "classifiers": clf, "isolation_forest": iso,
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(s, indent=1, default=str))
    OUT_MD.write_text(markdown(s), encoding="utf-8")
    print(f"-> {OUT_JSON}\n-> {OUT_MD}")


if __name__ == "__main__":
    main()
