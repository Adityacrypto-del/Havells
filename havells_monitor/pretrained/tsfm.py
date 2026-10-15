"""Pretrained TSFM vibration encoder (Module 3) - experimental challenger only.

Source: https://github.com/minseokChae1811/TSFM (verified 2026-10-15)
  * checkpoints: tsfm_ms_traced.pt (multi-scale, main model, 14,790,083 bytes) and
    tsfm_ss_traced.pt (single-scale, 11,440,654 bytes) - self-contained TorchScript files
  * input: single-channel STFT magnitude spectrograms, float32, shape (B, 1, 224, 224)
  * output: 192-dim embedding per spectrogram; intended as a FROZEN feature extractor
  * licence: CC BY-NC 4.0 - NON-COMMERCIAL use only. Commercial use (e.g. a Havells product)
    needs a separate licence from the authors. Research / demo use only here.
  * the encoder is NOT a fault classifier for our classes; a separate head is trained.

Preprocessing caveat: the repository does not publish its exact STFT parameters. The bundled
CWRU sample spectrograms show: shape (N, 224, 224) with axis 1 = time and axis 2 = frequency,
values min-max scaled to [0, 1] per spectrogram, roughly log-like value distribution (mean
0.46) and ~2 % pixels at exactly 0 (a dB floor). This module reproduces those observable
properties (log magnitude, fixed dynamic-range floor, per-spectrogram min-max, 224 x 224,
(time, frequency) layout). It is a documented approximation, not the authors' pipeline.
"""
from __future__ import annotations

import hashlib
import time
from pathlib import Path
from typing import Any, Optional

import numpy as np

from ..config import resolve_path

EXPECTED_BYTES = {"tsfm_ms_traced.pt": 14_790_083, "tsfm_ss_traced.pt": 11_440_654}
SIDE = 224


class TSFMUnavailable(RuntimeError):
    pass


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def spectrogram(x: np.ndarray, fs: float, nperseg: int = 446, hop: int = 12, dynamic_range_db: float = 80.0) -> np.ndarray:
    """Waveform window -> (224 time, 224 freq) float32 in [0, 1]."""
    x = np.asarray(x, dtype=np.float64)
    if not np.isfinite(x).all():
        ok = np.isfinite(x)
        if ok.mean() < 0.8:
            raise ValueError("too many missing samples for a spectrogram")
        idx = np.arange(len(x))
        x = np.interp(idx, idx[ok], x[ok])
    if len(x) < nperseg + hop:
        raise ValueError(f"window has {len(x)} samples; need >= {nperseg + hop} at {fs} Hz")
    x = x - x.mean()
    win = np.hanning(nperseg)
    n_frames = 1 + (len(x) - nperseg) // hop
    idx = np.arange(nperseg)[None, :] + hop * np.arange(n_frames)[:, None]
    S = np.abs(np.fft.rfft(x[idx] * win, axis=1))[:, :SIDE]          # (frames, 224 freq)
    db = 20 * np.log10(S + 1e-12)
    db = np.maximum(db, db.max() - dynamic_range_db)
    # resample the time axis to 224 frames
    src = np.linspace(0, 1, n_frames)
    dst = np.linspace(0, 1, SIDE)
    db = np.stack([np.interp(dst, src, db[:, j]) for j in range(SIDE)], axis=1)
    lo, hi = db.min(), db.max()
    out = (db - lo) / (hi - lo) if hi > lo else np.zeros_like(db)
    return out.astype(np.float32)


class TSFMEncoder:
    def __init__(self, cfg: dict[str, Any], device: Optional[str] = None) -> None:
        import warnings

        import torch
        warnings.filterwarnings("ignore", message=".*torch.jit.load.*")
        t = cfg["tsfm"]
        self.variant = t.get("variant", "ms")
        fname = f"tsfm_{self.variant}_traced.pt"
        self.path = resolve_path(t["checkpoint_dir"]) / fname
        if not self.path.exists():
            raise TSFMUnavailable(f"checkpoint {self.path} not found; download it from {t['repo']} (see docs)")
        size = self.path.stat().st_size
        if EXPECTED_BYTES.get(fname) and size != EXPECTED_BYTES[fname]:
            raise TSFMUnavailable(f"{fname} is {size} bytes, expected {EXPECTED_BYTES[fname]} (corrupt or a Git LFS pointer?)")
        self.sha256 = sha256(self.path)
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        torch.manual_seed(0)
        self.model = torch.jit.load(str(self.path), map_location=self.device).eval()
        self.torch = torch
        self.stft = t.get("stft", {})
        self.axes = list(t.get("axes", ["vibration_x_g", "vibration_y_g"]))
        with torch.no_grad():
            dim = self.model(torch.zeros(1, 1, SIDE, SIDE, device=self.device)).shape[-1]
        self.dim = int(dim)
        # traced archives may expose weights only through state_dict (parameters() can be empty)
        self.params = int(sum(t.numel() for t in self.model.state_dict().values())) or None
        self.version = f"tsfm-{self.variant}-{self.sha256[:12]}"

    def info(self) -> dict[str, Any]:
        return {"variant": self.variant, "checkpoint": str(self.path), "sha256": self.sha256, "bytes": self.path.stat().st_size,
                "embedding_dim": self.dim, "parameters": self.params,
                "parameters_estimate_from_bytes": self.path.stat().st_size // 4,   # weights are frozen graph constants
                "device": self.device, "version": self.version,
                "licence": "CC BY-NC 4.0 (non-commercial)", "frozen": True}

    def spectrograms(self, fast: dict[str, np.ndarray], fs: float) -> np.ndarray:
        return np.stack([spectrogram(np.asarray(fast[a], dtype=float), fs, int(self.stft.get("nperseg", 446)),
                                     int(self.stft.get("hop", 12)), float(self.stft.get("dynamic_range_db", 80.0)))
                         for a in self.axes])

    def embed(self, specs: np.ndarray, batch: int = 32) -> np.ndarray:
        out = []
        with self.torch.no_grad():
            for i in range(0, len(specs), batch):
                xb = self.torch.from_numpy(np.ascontiguousarray(specs[i:i + batch])).float().unsqueeze(1).to(self.device)
                out.append(self.model(xb).cpu().numpy())
        return np.concatenate(out, 0) if out else np.zeros((0, self.dim), np.float32)

    def window_embedding(self, fast: dict[str, np.ndarray], fs: float) -> np.ndarray:
        """One window -> concatenated per-axis embeddings (len(axes) * dim)."""
        return self.embed(self.spectrograms(fast, fs)).reshape(-1)


class TSFMChallenger:
    """Optional online challenger: encoder + trained head. Never blocks XGBoost inference."""

    def __init__(self, cfg: dict[str, Any], fast_rate_hz: float) -> None:
        import pickle
        from ..ml import registry
        self.cfg, self.fs = cfg, fast_rate_hz
        self.every = int(cfg["tsfm"].get("online_every_n_windows", 4))
        self._n = 0
        self._status: dict[str, Any] = {"loaded": False}
        try:
            self.encoder = TSFMEncoder(cfg)
            d = registry.current("tsfm_head")
            with open(d / "head.pkl", "rb") as fh:
                self.head = pickle.load(fh)
            self.meta = registry.read_json(d, "metadata.json")
            if self.meta["encoder"]["sha256"] != self.encoder.sha256:
                raise TSFMUnavailable("head was trained on a different encoder checkpoint")
            self._status = {"loaded": True, "version": self.meta["version"], "encoder": self.encoder.version,
                            "role": "experimental challenger (not the deployed classifier)",
                            "runs_every_n_windows": self.every, "licence": "CC BY-NC 4.0"}
        except Exception as exc:
            self._status = {"loaded": False, "error": str(exc)}

    def status(self) -> dict[str, Any]:
        return dict(self._status)

    def classify(self, window: dict[str, Any], raw_fast: Optional[dict[str, np.ndarray]]) -> dict[str, Any]:
        if not self._status.get("loaded"):
            return {"model": "tsfm", "status": "unavailable", "reason": self._status.get("error")}
        suit = window["quality"]["model_suitability"]["tsfm"]
        if not suit["suitable"]:
            return {"model": "tsfm", "status": "not_run", "reason": suit["reason"]}
        if raw_fast is None:
            return {"model": "tsfm", "status": "not_run", "reason": "raw vibration waveform not available for this window"}
        self._n += 1
        if (self._n - 1) % self.every:
            return {"model": "tsfm", "status": "skipped", "reason": f"runs on every {self.every}th window (CPU budget)"}
        t0 = time.perf_counter()
        emb = self.encoder.window_embedding(raw_fast, self.fs)[None, :]
        p = self.head["model"].predict_proba(self.head["scaler"].transform(emb))[0]
        classes = self.head["classes"]
        i = int(np.argmax(p))
        return {"model": "tsfm", "status": "ok", "version": self.meta["version"], "encoder_version": self.encoder.version,
                "predicted_class": classes[i], "confidence": round(float(p[i]), 4),
                "probabilities": {c: round(float(v), 4) for c, v in zip(classes, p)},
                "latency_ms": round((time.perf_counter() - t0) * 1000, 1), "role": "experimental challenger"}
