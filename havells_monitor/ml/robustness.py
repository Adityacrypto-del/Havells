"""Noise-robustness check: re-extract features from RAW test recordings with extra sensor noise
added to the waveforms, then score the trained classifier (no retraining)."""
from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from ..config import load_configs, load_yaml
from ..pipeline.build_dataset import recording_rows
from ..pipeline.loader import DatasetLoader
from ..pipeline.processor import motor_constants
from .metrics import classification_report
from .preprocess import feature_frame

LEVELS = {"none": (0.0, 0.0), "moderate": (0.05, 0.10), "high": (0.15, 0.30)}   # (vibration g, phase current A) extra noise std


def noise_robustness(cfg: dict[str, Any], loader: DatasetLoader, w: pd.DataFrame, xgb: dict[str, Any],
                     max_runs: int = 30, seed: int = 7) -> dict[str, Any]:
    from .train import select_classifier_windows, softmax_T
    configs = load_configs(load_yaml("config/dataset.yaml"))
    consts = motor_constants(next(iter(configs.motors.values())).params)
    test_runs = w[(w["split"] == "test") & (w["scenario_name"] != "sensor_fault")].groupby("scenario_name")["run_id"].unique()
    rng = np.random.default_rng(seed)
    per = max(1, max_runs // max(1, len(test_runs)))
    runs = set()
    for _, ids in test_runs.items():
        runs.update(rng.choice(ids, size=min(per, len(ids)), replace=False).tolist())
    out = {"runs": len(runs), "levels": {}}
    for name, (sv, si) in LEVELS.items():
        rows = []
        r2 = np.random.default_rng(seed + 1)
        for rec in loader.iter_recordings(run_ids=runs):
            for ch in ("vibration_x_g", "vibration_y_g", "vibration_z_g"):
                rec.fast[ch] = rec.fast[ch] + r2.normal(0, sv, len(rec.fast[ch])) if sv else rec.fast[ch]
            if si:
                rec.fast["phase_current_a"] = rec.fast["phase_current_a"] + r2.normal(0, si, len(rec.fast["phase_current_a"]))
            rows.extend(recording_rows(rec, cfg, configs.sensors, consts))
        df = pd.DataFrame(rows)
        df["split"] = "test"
        cw, _ = select_classifier_windows(df, xgb["classes"], cfg["windowing"]["min_running_fraction_for_classifier"])
        if not len(cw):
            out["levels"][name] = {"windows": 0}
            continue
        p = softmax_T(xgb["model"].predict_proba(xgb["pre"].matrix(feature_frame(cw), check=False)), xgb["T"])
        pred = np.array(xgb["classes"])[p.argmax(1)]
        rep = classification_report(cw["label_motor_condition"], pred, xgb["classes"])
        out["levels"][name] = {"extra_noise_std": {"vibration_g": sv, "phase_current_a": si}, "windows": len(cw),
                               "macro_f1": rep["macro_f1"], "balanced_accuracy": rep["balanced_accuracy"],
                               "windows_blocked_by_quality": int(len(df) - len(cw))}
    return out
