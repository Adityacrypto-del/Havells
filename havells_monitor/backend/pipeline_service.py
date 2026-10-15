"""Online data pipeline service: raw telemetry -> quality -> windows -> features -> IF + XGBoost
(+ optional TSFM challenger) -> storage + live event stream.

Used by POST /api/v1/telemetry/batch AND by the in-process simulator (same function), and by
the replay endpoint. Errors in one window are logged and stored; they never stop the stream.
"""
from __future__ import annotations

import json
import logging
import queue
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import numpy as np

from ..config import Configs
from ..ml.inference import InferenceService
from ..pipeline.contract import PIPELINE_SCHEMA_VERSION, RawTelemetryBatch
from ..pipeline.loader import DatasetLoader
from ..pipeline.processor import motor_constants
from ..pipeline.stream import StreamProcessor
from ..schema import FAST_SIGNALS, SLOW_SIGNALS, UNITS, utc_iso
from .storage import Storage

log = logging.getLogger("havells_monitor.pipeline")


class PipelineService:
    def __init__(self, cfg: dict[str, Any], configs: Configs, storage: Storage, *, load_tsfm: bool = True) -> None:
        self.cfg, self.configs, self.storage = cfg, configs, storage
        self.known = set(configs.motors)
        consts = motor_constants(next(iter(configs.motors.values())).params)
        self.stream = StreamProcessor(cfg, configs.sensors, consts, self._on_window)
        tsfm = None
        if load_tsfm and cfg["inference"].get("tsfm_enabled", True):
            try:
                from ..pretrained.tsfm import TSFMChallenger
                tsfm = TSFMChallenger(cfg, configs.sensors.fast_rate_hz)
            except Exception as exc:          # torch missing etc.: TSFM is optional
                log.warning("TSFM challenger disabled: %s", exc)
        self.inference = InferenceService(cfg, tsfm=tsfm)
        self.latest: dict[str, dict[str, Any]] = {}
        self.history: dict[str, deque] = {}
        self.subscribers: list[queue.Queue] = []
        self.sub_lock = threading.Lock()
        self.stats = {"batches": 0, "rejected": 0, "windows": 0, "predictions": 0, "inference_errors": 0}
        self._stop = threading.Event()
        self._idle = threading.Thread(target=self._idle_loop, daemon=True, name="pipeline-idle")
        self._idle.start()

    # ---------------------------------------------------------------- ingest
    def ingest_raw(self, payload: dict[str, Any] | RawTelemetryBatch) -> dict[str, Any]:
        b = payload if isinstance(payload, RawTelemetryBatch) else RawTelemetryBatch.model_validate(payload)
        if b.motor_id not in self.known:
            self.stats["rejected"] += 1
            raise ValueError(f"unknown motor_id {b.motor_id!r}")
        ack = self.stream.ingest(b)
        self.stats["batches"] += 1
        return ack

    def _on_window(self, rec: dict[str, Any]) -> None:
        raw_fast = {k: rec["_raw_fast"][k] for k in rec.get("_raw_fast", {})} if "_raw_fast" in rec else None
        rec.pop("_raw_fast", None)
        gt = rec.pop("ground_truth", None)
        self.stats["windows"] += 1
        try:
            res = self.inference.infer(rec, raw_fast)
            self.stats["predictions"] += 1
        except Exception as exc:
            self.stats["inference_errors"] += 1
            log.exception("inference failed for %s", rec.get("window_id"))
            res = {"motor_id": rec["motor_id"], "run_id": rec["run_id"], "window_id": rec["window_id"],
                   "timestamp": rec.get("timestamp_end"), "status": "error", "error": str(exc),
                   "data_quality": rec["quality"]["state"]}
        try:
            self.storage.store_pipeline_window(rec, res, gt)
        except Exception:
            log.exception("storing window %s failed", rec.get("window_id"))
        mid = rec["motor_id"]
        entry = {"prediction": res, "quality": rec["quality"], "features": rec["features"],
                 "ground_truth": gt, "window": {k: rec.get(k) for k in ("window_id", "run_id", "start_s", "end_s",
                                                                        "timestamp_start", "timestamp_end", "operating_phase",
                                                                        "operating_mode", "running_fraction")}}
        self.latest[mid] = entry
        self.history.setdefault(mid, deque(maxlen=600)).append(_compact(res))
        msg = json.dumps({"type": "prediction", **_compact(res)}, default=str)
        with self.sub_lock:
            for q in list(self.subscribers):
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    pass

    # ------------------------------------------------------------ subscribers
    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=500)
        with self.sub_lock:
            self.subscribers.append(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self.sub_lock:
            if q in self.subscribers:
                self.subscribers.remove(q)

    def _idle_loop(self) -> None:
        while not self._stop.wait(2.0):
            for key in self.stream.check_idle():
                log.info("run %s/%s idle -> released (simulator disconnected or run ended)", *key)

    def close(self) -> None:
        self._stop.set()

    def status(self) -> dict[str, Any]:
        return {"schema_version": PIPELINE_SCHEMA_VERSION, "models": self.inference.status, "stats": self.stats,
                "stream": self.stream.stats, "buffered_runs": self.stream.buffered_runs(),
                "windowing": self.cfg["windowing"], "routing": self.inference.routing}

    # ----------------------------------------------------------------- replay
    def replay(self, root: str, run_id: str, *, speed: float = 0.0, chunk_s: float = 0.5,
               motor_id: Optional[str] = None) -> dict[str, Any]:
        """Replay a saved dataset recording through the SAME ingestion path (source='replay')."""
        loader = DatasetLoader(root)
        rows = loader.recordings[loader.recordings["run_id"] == run_id]
        if rows.empty:
            raise ValueError(f"unknown recording {run_id}")
        rec = loader.load(rows.iloc[0])
        mid = motor_id or str(rec.meta["motor_id"])
        rid = f"REPLAY_{run_id}_{int(time.time())}"
        start = datetime.now(timezone.utc)

        def run() -> None:
            t_end = float(rec.meta["duration_s"])
            seq, t = 0, 0.0
            while t < t_end - 1e-9:
                a, b = t, min(t + chunk_s, t_end)
                # (a, b] with a tolerance: the last sample sits at duration + float error
                fs = (rec.fast["t_s"] > a + 1e-9) & (rec.fast["t_s"] <= b + 1e-9)
                ss = (rec.slow["t_s"] > a + 1e-9) & (rec.slow["t_s"] <= b + 1e-9)
                payload = {
                    "schema_version": PIPELINE_SCHEMA_VERSION, "synthetic": True, "source": "replay", "motor_id": mid,
                    "run_id": rid, "batch_seq": seq, "run_start": utc_iso(start), "window_origin_s": 0.0,
                    "sample_rates_hz": rec.sample_rates_hz, "units": dict(UNITS),
                    "fast": {"t_s": rec.fast["t_s"][fs].tolist(),
                             "channels": {c: _nan_list(rec.fast[c][fs]) for c in FAST_SIGNALS}},
                    "slow": {"t_s": rec.slow["t_s"][ss].tolist(),
                             "channels": {c: _nan_list(rec.slow[c][ss]) for c in SLOW_SIGNALS},
                             "operating_phase": [str(v) for v in rec.slow["operating_phase"][ss]],
                             "operating_mode": [str(v) for v in rec.slow["operating_mode"][ss]],
                             "run_time_s": [float(v) for v in rec.slow["run_time_s"][ss]]},
                    "end_of_run": b >= t_end - 1e-9,
                }
                try:
                    self.ingest_raw(payload)
                except Exception:
                    log.exception("replay batch %d failed", seq)
                seq += 1
                t = b
                if speed > 0:
                    time.sleep(chunk_s / speed)

        threading.Thread(target=run, daemon=True, name=f"replay-{run_id}").start()
        return {"replay_run_id": rid, "motor_id": mid, "source_recording": run_id,
                "duration_s": float(rec.meta["duration_s"]), "speed": speed or "as fast as possible",
                "scenario": rec.meta.get("scenario_name")}


def _nan_list(a: np.ndarray) -> list:
    a = np.asarray(a, dtype=float)
    return [None if not np.isfinite(v) else float(v) for v in a]


def _compact(res: dict[str, Any]) -> dict[str, Any]:
    a = res.get("anomaly_detection") or {}
    c = res.get("fault_classification") or {}
    t = res.get("tsfm_challenger") or {}
    return {"motor_id": res.get("motor_id"), "run_id": res.get("run_id"), "window_id": res.get("window_id"),
            "timestamp": res.get("timestamp"), "data_quality": res.get("data_quality"),
            "data_quality_label": res.get("data_quality_label"),
            "data_quality_flags": [{"code": f.get("code"), "channel": f.get("channel"), "explanation": f.get("explanation")}
                                   for f in (res.get("data_quality_flags") or [])[:4]],
            "operating_phase": res.get("operating_phase"), "operating_mode": res.get("operating_mode"),
            "anomaly": {"status": a.get("status"), "is_anomaly": a.get("is_anomaly"), "score": a.get("anomaly_score"),
                        "threshold": a.get("threshold"), "reason": a.get("reason")},
            "classification": {"status": c.get("status"), "predicted_class": c.get("predicted_class"),
                               "top_class": c.get("top_class"), "confidence": c.get("confidence"),
                               "uncertain": c.get("uncertain"), "reason": c.get("reason"),
                               "uncertainty_reasons": c.get("uncertainty_reasons"),
                               "top_features": [f.get("feature") for f in (c.get("top_features") or [])[:3]]},
            "tsfm": {"status": t.get("status"), "predicted_class": t.get("predicted_class"), "confidence": t.get("confidence")} if t else None,
            "model_versions": res.get("model_versions")}
