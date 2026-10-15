"""Combined anomaly + fault-classification inference service (Module 2.10).

Loads persisted artifacts (no retraining). For each processed window it:
  1. refuses models whose input-quality policy says the window is unsuitable,
  2. runs Isolation Forest (anomaly score, higher = more abnormal, per-mode threshold),
  3. runs XGBoost when the routing policy permits (parallel | anomaly_first),
  4. applies the uncertainty policy (low confidence / small margin / out of distribution),
  5. explains the prediction with XGBoost TreeSHAP contributions (pred_contribs) from the actual model,
  6. optionally runs the TSFM challenger in parallel (never blocks or replaces XGBoost).
A missing or failing model yields an explicit "unavailable" / "error" block - never a fabricated value.
"""
from __future__ import annotations

import logging
import math
import pickle
import time
from typing import Any, Optional

import numpy as np
import xgboost as xgb

from . import registry
from .conditions import apply_condition_stats, condition_key
from .fast_iforest import FastIsolationForestScorer
from .preprocess import InvalidFeatures, Preprocessor

log = logging.getLogger("havells_monitor.inference")


def _softmax_T(p: np.ndarray, T: float) -> np.ndarray:
    z = np.log(np.clip(p, 1e-12, 1.0)) / T
    z -= z.max(1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(1, keepdims=True)


class InferenceService:
    def __init__(self, cfg: dict[str, Any], root=None, tsfm: Optional[Any] = None) -> None:
        self.cfg = cfg
        self.routing = cfg["inference"].get("routing", "parallel")
        self.u = cfg["uncertainty"]
        self.top_k = int(cfg["inference"].get("explain_top_k", 5))
        self.status: dict[str, Any] = {}
        self.iso = self.xgb = None
        self.tsfm = tsfm
        try:
            d = registry.current("isolation_forest", root)
            with open(d / "model.pkl", "rb") as fh:
                model = pickle.load(fh)
            model.n_jobs = 1          # one window at a time: a thread pool costs far more than it saves
            meta = registry.read_json(d, "metadata.json")
            self.iso = {"model": model, "pre": Preprocessor.load(d / "preprocessor.json"), "meta": meta,
                        "scorer": FastIsolationForestScorer(model)}
            self.status["isolation_forest"] = {"loaded": True, "version": meta["version"], "path": str(d)}
        except Exception as exc:
            self.status["isolation_forest"] = {"loaded": False, "error": str(exc)}
        try:
            d = registry.current("xgboost", root)
            clf = xgb.XGBClassifier()
            clf.load_model(str(d / "model.json"))
            clf.set_params(n_jobs=1)
            meta = registry.read_json(d, "metadata.json")
            labels = registry.read_json(d, "label_map.json")["classes"]
            self.xgb = {"model": clf, "pre": Preprocessor.load(d / "preprocessor.json"), "meta": meta,
                        "classes": labels, "T": float(meta["calibration"]["temperature"])}
            self.status["xgboost"] = {"loaded": True, "version": meta["version"], "classes": labels, "path": str(d)}
        except Exception as exc:
            self.status["xgboost"] = {"loaded": False, "error": str(exc)}
        self.status["tsfm"] = tsfm.status() if tsfm is not None else {"loaded": False, "error": "not configured"}
        self.status["routing"] = self.routing

    # ---------------------------------------------------------------- models
    def _anomaly(self, feats: dict[str, Any], mode: Optional[str], quality: dict[str, Any]) -> dict[str, Any]:
        if self.iso is None:
            return {"model": "isolation_forest", "status": "unavailable", "reason": self.status["isolation_forest"].get("error")}
        suit = quality["model_suitability"]["isolation_forest"]
        if not suit["suitable"]:
            return {"model": "isolation_forest", "status": "not_run", "reason": suit["reason"]}
        try:
            x = self.iso["pre"].matrix(feats)
        except InvalidFeatures as exc:
            return {"model": "isolation_forest", "status": "rejected", "reason": str(exc)}
        cn = self.iso["meta"].get("condition_normalization") or {}
        cond = None
        if cn.get("enabled"):
            cond = condition_key(mode, feats.get("target_rpm_mean"), cn["speed_settings_rpm"])
            x = apply_condition_stats(x, [cond], cn["stats"])
        score = float(-self.iso["scorer"].score_samples(x)[0])
        th = self.iso["meta"]["thresholds"]
        thr = float(th["per_operating_mode"].get(str(mode), th["global"]))
        return {"model": "isolation_forest", "version": self.iso["meta"]["version"], "status": "ok",
                "anomaly_score": round(score, 5), "threshold": round(thr, 5), "is_anomaly": score > thr,
                "score_direction": "higher = more abnormal", "operating_mode": mode, "operating_condition": cond,
                "degraded_input": suit["degraded_input"]}

    def _classify(self, feats: dict[str, Any], quality: dict[str, Any]) -> dict[str, Any]:
        if self.xgb is None:
            return {"model": "xgboost", "status": "unavailable", "reason": self.status["xgboost"].get("error")}
        suit = quality["model_suitability"]["xgboost"]
        if not suit["suitable"]:
            return {"model": "xgboost", "status": "not_run", "reason": suit["reason"]}
        pre: Preprocessor = self.xgb["pre"]
        try:
            x = pre.matrix(feats)
        except InvalidFeatures as exc:
            return {"model": "xgboost", "status": "rejected", "reason": str(exc)}
        t0 = time.perf_counter()
        p = _softmax_T(self.xgb["model"].predict_proba(x), self.xgb["T"])[0]
        classes = self.xgb["classes"]
        order = np.argsort(p)[::-1]
        top, second = float(p[order[0]]), float(p[order[1]]) if len(p) > 1 else 0.0
        ood = pre.ood_features(feats, float(self.u["ood_range_tolerance"]))
        reasons = []
        if top < self.u["min_confidence"]:
            reasons.append(f"max probability {top:.2f} < {self.u['min_confidence']}")
        if top - second < self.u["min_margin"]:
            reasons.append(f"top-2 margin {top - second:.2f} < {self.u['min_margin']}")
        is_ood = len(ood) > int(self.u["ood_max_features"])
        if is_ood:
            reasons.append(f"{len(ood)} features outside the training distribution")
        # TreeSHAP contributions for the predicted class (from the actual model and input)
        booster = self.xgb["model"].get_booster()
        contrib = booster.predict(xgb.DMatrix(x, feature_names=None), pred_contribs=True)
        contrib = np.asarray(contrib)
        cls = int(order[0])
        c = contrib[0, cls, :-1] if contrib.ndim == 3 else contrib[0, :-1]
        idx = np.argsort(-c)[: self.top_k]
        names = pre.feature_names
        top_features = [{"feature": names[i], "value": _num(feats.get(names[i])), "contribution": round(float(c[i]), 4)}
                        for i in idx if c[i] > 0]
        return {
            "model": "xgboost", "version": self.xgb["meta"]["version"], "status": "ok",
            "predicted_class": "uncertain" if reasons else classes[cls],
            "top_class": classes[cls], "confidence": round(top, 4), "margin": round(top - second, 4),
            "probabilities": {classes[i]: round(float(p[i]), 4) for i in range(len(classes))},
            "uncertain": bool(reasons), "uncertainty_reasons": reasons,
            "out_of_distribution": is_ood, "ood_features": ood[:5],
            "top_features": top_features, "explanation_method": "XGBoost TreeSHAP (pred_contribs) for the top class",
            "degraded_input": suit["degraded_input"], "latency_ms": round((time.perf_counter() - t0) * 1000, 2),
            "probability_note": "calibrated on synthetic validation data; not a probability of physical failure",
        }

    # ------------------------------------------------------------------- API
    def infer(self, window: dict[str, Any], raw_fast: Optional[dict[str, np.ndarray]] = None) -> dict[str, Any]:
        q = window["quality"]
        feats = window["features"]
        res: dict[str, Any] = {
            "motor_id": window["motor_id"], "run_id": window["run_id"], "window_id": window["window_id"],
            "timestamp": window.get("timestamp_end"), "window_start": window.get("timestamp_start"),
            "window_s": window["window_s"], "operating_mode": window.get("operating_mode"),
            "operating_phase": window.get("operating_phase"), "running_fraction": window.get("running_fraction"),
            "data_quality": q["state"], "data_quality_label": q["label"],
            "data_quality_flags": [f for f in q["flags"] if f["code"] != "note"][:10],
            "feature_version": window.get("feature_version"),
            "source": "synthetic", "status": "diagnostic_result_only", "routing": self.routing,
        }
        # Both models were trained on windows with the motor running; an off / coasting / tripped motor is
        # outside their scope (Loop 1 already owns that situation), so they are not asked to guess.
        min_run = float(self.cfg["windowing"].get("min_running_fraction_for_classifier", 0.5))
        rf = window.get("running_fraction")
        if rf is not None and rf < min_run:
            reason = f"motor not running in this window (phase {window.get('operating_phase')}); outside the models' training scope"
            res["anomaly_detection"] = {"model": "isolation_forest", "status": "not_run", "reason": reason}
            res["fault_classification"] = {"model": "xgboost", "status": "not_run", "reason": reason}
            if self.tsfm is not None:
                res["tsfm_challenger"] = {"model": "tsfm", "status": "not_run", "reason": reason}
            res["model_versions"] = {k: v.get("version") for k, v in self.status.items() if isinstance(v, dict) and v.get("loaded")}
            return res
        try:
            res["anomaly_detection"] = self._anomaly(feats, window.get("operating_mode"), q)
        except Exception as exc:
            log.exception("isolation forest failed")
            res["anomaly_detection"] = {"model": "isolation_forest", "status": "error", "reason": str(exc)}
        run_clf = True
        if self.routing == "anomaly_first":
            a = res["anomaly_detection"]
            run_clf = a.get("status") == "ok" and bool(a.get("is_anomaly"))
        if run_clf:
            try:
                res["fault_classification"] = self._classify(feats, q)
            except Exception as exc:
                log.exception("xgboost failed")
                res["fault_classification"] = {"model": "xgboost", "status": "error", "reason": str(exc)}
        else:
            res["fault_classification"] = {"model": "xgboost", "status": "skipped", "reason": "anomaly_first routing: window not anomalous"}
        if self.tsfm is not None and self.cfg["inference"].get("tsfm_enabled", True):
            try:
                res["tsfm_challenger"] = self.tsfm.classify(window, raw_fast)
            except Exception as exc:
                res["tsfm_challenger"] = {"model": "tsfm", "status": "error", "reason": str(exc)}
        res["model_versions"] = {k: v.get("version") for k, v in self.status.items() if isinstance(v, dict) and v.get("loaded")}
        return res


def _num(v: Any) -> Optional[float]:
    try:
        f = float(v)
        return round(f, 5) if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None
