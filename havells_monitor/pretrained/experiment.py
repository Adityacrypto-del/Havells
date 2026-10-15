"""TSFM vs XGBoost comparison (Module 3.5 - 3.7).

    python -m havells_monitor.pretrained.experiment [--config config/pipeline.yaml] [--max-windows-per-run N]

Experiments on the SAME held-out motors, classes and windows:
  A  XGBoost, engineered multisensor features (deployed model, loaded from artifacts)
  A' XGBoost, engineered VIBRATION-only features (controlled "engineered vs learned vibration")
  B  frozen TSFM embeddings (x and y axes, 2 x 192) + classification head (logistic regression or MLP,
     selected on validation macro-F1)
  C  XGBoost on TSFM embeddings (optional, cheap)
Comparison windows: classifier-eligible windows (same selection as XGBoost training) taken with a
1 s hop (non-overlapping), restricted to windows where TSFM's input is suitable.
"""
from __future__ import annotations

import argparse
import json
import pickle
import time
import tracemalloc
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.neural_network import MLPClassifier
from sklearn.preprocessing import StandardScaler
from sklearn.utils.class_weight import compute_sample_weight
from xgboost import XGBClassifier

from ..config import load_configs, load_yaml, resolve_path
from ..ml import registry
from ..ml.inference import _softmax_T
from ..ml.metrics import classification_report
from ..ml.preprocess import Preprocessor, feature_frame
from ..ml.splits import apply_manifest
from ..ml.train import select_classifier_windows
from ..pipeline.features import extract_window_features
from ..pipeline.loader import DatasetLoader
from ..pipeline.processor import motor_constants
from ..pipeline.windowing import slice_columns
from .tsfm import TSFMEncoder

OUT = resolve_path("reports/model_comparison")


def comparison_windows(cfg: dict[str, Any], w: pd.DataFrame, classes: list[str]) -> pd.DataFrame:
    cw, _ = select_classifier_windows(w, classes, cfg["windowing"]["min_running_fraction_for_classifier"])
    hop = float(cfg["tsfm"].get("eval_hop_s", 1.0))
    step = max(1, int(round(hop / (cfg["windowing"]["window_s"] * (1 - cfg["windowing"]["overlap"])))))
    cw = cw[(cw["window_index"] % step == 0) & cw["suit_tsfm"].astype(bool)]
    return cw.reset_index(drop=True)


def extract_embeddings(enc: TSFMEncoder, loader: DatasetLoader, cw: pd.DataFrame, cache: Path) -> np.ndarray:
    if cache.exists():
        z = np.load(cache, allow_pickle=True)
        if z["sha256"].item() == enc.sha256 and list(z["window_id"]) == list(cw["window_id"]):
            return z["emb"]
    emb = np.zeros((len(cw), enc.dim * len(enc.axes)), np.float32)
    pos = {wid: i for i, wid in enumerate(cw["window_id"])}
    t0 = time.time()
    done = 0
    for rec in loader.iter_recordings(run_ids=set(cw["run_id"])):
        g = cw[cw["run_id"] == rec.run_id]
        specs, idx = [], []
        for _, r in g.iterrows():
            fw = slice_columns(rec.fast["t_s"], {a: rec.fast[a] for a in enc.axes}, r["start_s"], r["end_s"])
            specs.append(enc.spectrograms(fw, rec.sample_rates_hz["fast"]))
            idx.append(pos[r["window_id"]])
        if specs:
            S = np.concatenate(specs)                      # (n_windows * n_axes, 224, 224)
            E = enc.embed(S).reshape(len(idx), -1)
            emb[idx] = E
        done += len(idx)
        if done and done % 500 < len(idx):
            print(f"  embeddings {done}/{len(cw)} ({time.time() - t0:.0f}s)", flush=True)
    cache.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(cache, emb=emb, window_id=np.array(cw["window_id"]), sha256=np.array(enc.sha256))
    return emb


def fit_head(kind: str, Xtr, ytr, Xva, yva, classes, seed=42):
    scaler = StandardScaler().fit(Xtr)
    if kind == "logistic_regression":
        best = None
        for C in (0.01, 0.1, 1.0):
            m = LogisticRegression(C=C, max_iter=3000, class_weight="balanced", random_state=seed)
            m.fit(scaler.transform(Xtr), ytr)
            f1 = classification_report(yva, m.predict(scaler.transform(Xva)), classes)["macro_f1"]
            if best is None or f1 > best[0]:
                best = (f1, m, {"C": C})
    else:
        best = None
        for alpha in (1e-4, 1e-3):
            m = MLPClassifier(hidden_layer_sizes=(128,), alpha=alpha, max_iter=400, early_stopping=True, random_state=seed)
            m.fit(scaler.transform(Xtr), ytr)
            f1 = classification_report(yva, m.predict(scaler.transform(Xva)), classes)["macro_f1"]
            if best is None or f1 > best[0]:
                best = (f1, m, {"alpha": alpha, "hidden": 128})
    return {"val_macro_f1": best[0], "model": best[1], "params": best[2], "scaler": scaler, "kind": kind}


def per_window_latency(fn, n=30) -> dict[str, float]:
    ts = []
    for _ in range(n):
        t0 = time.perf_counter()
        fn()
        ts.append((time.perf_counter() - t0) * 1000)
    return {"p50_ms": float(np.percentile(ts, 50)), "p95_ms": float(np.percentile(ts, 95))}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default="config/pipeline.yaml")
    a = ap.parse_args()
    cfg = load_yaml(a.config)
    OUT.mkdir(parents=True, exist_ok=True)
    w = pd.read_parquet(resolve_path(cfg["dataset"]["window_cache"]))
    manifest = json.loads(resolve_path("artifacts/splits/split_manifest.json").read_text())
    w = apply_manifest(w, manifest)
    xd = registry.current("xgboost")
    classes = registry.read_json(xd, "label_map.json")["classes"]
    cw = comparison_windows(cfg, w, classes)
    loader = DatasetLoader(cfg["dataset"]["root"])
    configs = load_configs(load_yaml("config/dataset.yaml"))

    tracemalloc.start()
    enc = TSFMEncoder(cfg)
    print(f"TSFM {enc.info()['variant']} loaded: {enc.info()["parameters_estimate_from_bytes"]:,} params (estimated from size), dim {enc.dim}, sha256 {enc.sha256[:12]} on {enc.device}")
    print(f"embedding {len(cw)} windows x {len(enc.axes)} axes ...", flush=True)
    E = extract_embeddings(enc, loader, cw, resolve_path(f"artifacts/tsfm/embeddings_{enc.variant}_{manifest['split_id']}.npz"))
    y = cw["label_motor_condition"].to_numpy()
    sp = cw["split"].to_numpy()
    tr, va, te = (sp == s for s in ("train", "validation", "test"))

    results: dict[str, Any] = {}
    # ---- A / A': deployed XGBoost artifacts evaluated on the comparison windows
    def eval_xgb(tag: str) -> dict[str, Any]:
        d = registry.current(tag)
        m = XGBClassifier()
        m.load_model(str(d / "model.json"))
        pre = Preprocessor.load(d / "preprocessor.json")
        meta = registry.read_json(d, "metadata.json")
        T = float(meta["calibration"]["temperature"])
        cls = registry.read_json(d, "label_map.json")["classes"]
        F = feature_frame(cw)
        p = _softmax_T(m.predict_proba(pre.matrix(F[te], check=False)), T)
        rep = classification_report(y[te], np.array(cls)[p.argmax(1)], cls)
        x1 = pre.matrix(F[te].iloc[:1], check=False)
        rep["latency_model_only"] = per_window_latency(lambda: m.predict_proba(x1), 100)
        rep["model_bytes"] = (d / "model.json").stat().st_size
        rep["inputs"] = f"{len(pre.feature_names)} engineered features" + (" (vibration only)" if "vibration" in tag else " (vibration, current, speed, temperature, voltage, context)")
        rep["version"] = meta["version"]
        return rep
    results["A_xgboost_multisensor"] = eval_xgb("xgboost")
    results["A2_xgboost_vibration_only"] = eval_xgb("xgboost_vibration_only")

    # ---- B: TSFM + head (head chosen on validation)
    heads = [fit_head(k, E[tr], y[tr], E[va], y[va], classes) for k in ("logistic_regression", "mlp")]
    head = max(heads, key=lambda h: h["val_macro_f1"])
    pred = head["model"].predict(head["scaler"].transform(E[te]))
    repB = classification_report(y[te], pred, classes)
    repB["head"] = {"selected": head["kind"], "params": head["params"],
                    "validation_macro_f1": {h["kind"]: h["val_macro_f1"] for h in heads}}
    # latency on the full path: spectrogram + encoder + head, per window
    rec = next(loader.iter_recordings(run_ids={cw[te]["run_id"].iloc[0]}))
    r0 = cw[te].iloc[0]
    fw = slice_columns(rec.fast["t_s"], {k: rec.fast[k] for k in enc.axes}, r0["start_s"], r0["end_s"])
    repB["latency_full_path_cpu"] = per_window_latency(
        lambda: head["model"].predict_proba(head["scaler"].transform(enc.window_embedding(fw, 3200.0)[None, :])), 20)
    repB["encoder"] = enc.info()
    repB["inputs"] = "frozen TSFM embeddings of vibration X and Y spectrograms (no current/speed/temperature)"
    results["B_tsfm_head"] = repB

    # ---- C: XGBoost on TSFM embeddings
    c = cfg["xgboost"]
    mC = XGBClassifier(objective="multi:softprob", tree_method="hist", eval_metric="mlogloss", n_jobs=-1,
                       early_stopping_rounds=c["early_stopping_rounds"], random_state=c["random_state"], **c["base"])
    lab = {k: i for i, k in enumerate(classes)}
    mC.fit(E[tr], np.array([lab[v] for v in y[tr]]), sample_weight=compute_sample_weight("balanced", y[tr]),
           eval_set=[(E[va], np.array([lab[v] for v in y[va]]))], verbose=False)
    results["C_xgboost_on_tsfm_embeddings"] = classification_report(y[te], np.array(classes)[mC.predict(E[te])], classes)

    # feature-extraction latency (engineered path) for the same window
    slow = slice_columns(rec.slow["t_s"], {k: v for k, v in rec.slow.items() if k != "t_s"}, r0["start_s"], r0["end_s"])
    fast_all = slice_columns(rec.fast["t_s"], {k: v for k, v in rec.fast.items() if k != "t_s"}, r0["start_s"], r0["end_s"])
    consts = motor_constants(next(iter(configs.motors.values())).params)
    results["A_xgboost_multisensor"]["latency_feature_extraction"] = per_window_latency(
        lambda: extract_window_features({k: v for k, v in slow.items() if k != "operating_mode"}, fast_all, fast_rate_hz=3200,
                                        slow_rate_hz=100, operating_mode=str(r0["operating_mode"]), **consts), 20)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()

    # ---- persist the head (separately from the encoder)
    version = registry.new_version("tsfm_head", {"enc": enc.sha256, "kind": head["kind"], "params": head["params"]})
    d = registry.version_dir("tsfm_head", version)
    with open(d / "head.pkl", "wb") as fh:
        pickle.dump({"model": head["model"], "scaler": head["scaler"], "classes": classes}, fh)
    registry.write_json(d, "metadata.json", {"version": version, "encoder": enc.info(), "head": repB["head"],
                                             "axes": enc.axes, "stft": cfg["tsfm"]["stft"], "classes": classes,
                                             "split_id": manifest["split_id"], "synthetic_only": True})
    registry.set_current("tsfm_head", version)

    summary = {
        "synthetic_only": True, "split_id": manifest["split_id"],
        "comparison_windows": {"total": len(cw), "train": int(tr.sum()), "validation": int(va.sum()), "test": int(te.sum()),
                               "selection": "classifier-eligible windows, 1 s hop, TSFM-suitable vibration"},
        "classes": classes, "results": results,
        "resources": {"tsfm_parameters": enc.params or enc.info()["parameters_estimate_from_bytes"], "tsfm_checkpoint_bytes": enc.info()["bytes"],
                      "python_heap_peak_mb_during_experiment": round(peak / 2**20, 1), "device": enc.device},
        "tsfm_head_version": version,
    }
    sel = recommend(summary)
    summary["recommendation"] = sel
    (OUT / "comparison.json").write_text(json.dumps(summary, indent=1, default=str))
    (OUT / "comparison.md").write_text(markdown(summary))
    for k in ("A_xgboost_multisensor", "A2_xgboost_vibration_only", "B_tsfm_head", "C_xgboost_on_tsfm_embeddings"):
        r = results[k]
        print(f"{k:32s} macro-F1 {r['macro_f1']:.3f}  bal-acc {r['balanced_accuracy']:.3f}  acc {r['accuracy']:.3f}")
    print("recommendation:", sel["deployed_classifier"], "-", sel["reason"])


def recommend(s: dict[str, Any]) -> dict[str, Any]:
    A = s["results"]["A_xgboost_multisensor"]
    B = s["results"]["B_tsfm_head"]
    better = B["macro_f1"] > A["macro_f1"] + 0.02 and B["balanced_accuracy"] >= A["balanced_accuracy"]
    reason = (f"TSFM head macro-F1 {B['macro_f1']:.3f} vs XGBoost {A['macro_f1']:.3f}; " +
              ("TSFM is better on this SYNTHETIC test set but is heavier, vibration-only and CC BY-NC licensed - "
               "keep XGBoost deployed until validated on real Havells data" if better else
               "XGBoost is at least as good, far cheaper on CPU, uses all sensors and has no licence restriction"))
    return {"deployed_classifier": "xgboost", "challenger": "tsfm_head (optional, parallel, experimental)",
            "tsfm_better_on_synthetic": better, "reason": reason}


SHORT = {"normal": "normal", "overload": "overload", "imbalance": "imbal.", "overheating": "overheat",
         "jar_jam": "jam", "bearing_degradation": "bearing"}


def markdown(s: dict[str, Any]) -> str:
    R = s["results"]
    rows = []
    for key, name in (("A_xgboost_multisensor", "A  XGBoost - engineered multisensor"),
                      ("A2_xgboost_vibration_only", "A' XGBoost - engineered vibration only"),
                      ("B_tsfm_head", "B  TSFM (frozen) + " + R["B_tsfm_head"]["head"]["selected"]),
                      ("C_xgboost_on_tsfm_embeddings", "C  XGBoost on TSFM embeddings")):
        r = R[key]
        rows.append(f"| {name} | {r['macro_f1']:.3f} | {r['balanced_accuracy']:.3f} | {r['accuracy']:.3f} | "
                    + " / ".join(f"{SHORT.get(c, c)} {r['per_class'][c]['recall']:.2f}" for c in s["classes"] if c in r["per_class"]) + " |")
    lat_a = R["A_xgboost_multisensor"]
    lat_b = R["B_tsfm_head"]["latency_full_path_cpu"]
    return f"""# TSFM vs XGBoost - synthetic comparison

**Synthetic data only.** These numbers come from simulated recordings with assumed parameters; they say nothing about
accuracy on a real Havells motor.

Same held-out motors (split `{s['split_id']}`), same classes, same {s['comparison_windows']['test']} test windows
(1 s, non-overlapping, classifier-eligible, TSFM-suitable). Inputs differ: XGBoost A uses all sensors, A' and B/C use vibration only.

| Experiment | Macro-F1 | Balanced acc. | Accuracy | Per-class recall |
|---|---|---|---|---|
{chr(10).join(rows)}

| Cost (CPU, per 1 s window) | XGBoost A | TSFM B |
|---|---|---|
| Inference latency p50 | features {lat_a['latency_feature_extraction']['p50_ms']:.1f} ms + model {lat_a['latency_model_only']['p50_ms']:.2f} ms | {lat_b['p50_ms']:.1f} ms (2 spectrograms + encoder + head) |
| Model size | {lat_a['model_bytes'] / 1e6:.2f} MB | {s['resources']['tsfm_checkpoint_bytes'] / 1e6:.1f} MB encoder (~{s['resources']['tsfm_parameters']:,} params, estimated from file size) + head |
| Licence | project code | CC BY-NC 4.0 (non-commercial) |

**Recommendation:** deploy `{s['recommendation']['deployed_classifier']}`. {s['recommendation']['reason']}.

TSFM preprocessing caveat: the authors do not publish their STFT parameters; ours reproduce the observable format
(224x224, time x frequency, log magnitude with an 80 dB floor, per-image min-max to [0, 1]).
"""


if __name__ == "__main__":
    main()
