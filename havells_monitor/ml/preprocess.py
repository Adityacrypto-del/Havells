"""Feature preprocessing fitted on TRAINING data only and persisted with each model.

Steps: fixed feature order (from the versioned feature schema) -> reject vectors with too
many missing model features -> median imputation (training medians) -> optional
standardisation. Robust per-feature statistics (median / IQR from training) are kept for the
out-of-distribution check at inference time.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np
import pandas as pd

FEATURE_PREFIX = "f__"


class InvalidFeatures(ValueError):
    """Raised when a feature vector cannot be used for inference."""


@dataclass
class Preprocessor:
    feature_names: list[str]
    medians: dict[str, float] = field(default_factory=dict)
    means: dict[str, float] = field(default_factory=dict)
    stds: dict[str, float] = field(default_factory=dict)
    iqr: dict[str, float] = field(default_factory=dict)
    lo: dict[str, float] = field(default_factory=dict)      # 0.1 % training quantile (OOD reference)
    hi: dict[str, float] = field(default_factory=dict)      # 99.9 % training quantile
    max_missing: float = 0.2
    standardize: bool = False
    feature_version: str = ""

    # ------------------------------------------------------------------ fit
    @classmethod
    def fit(cls, X: pd.DataFrame, feature_names: Sequence[str], *, standardize: bool, max_missing: float,
            feature_version: str) -> "Preprocessor":
        names = list(feature_names)
        M = X[names].astype(float)
        med = M.median(skipna=True)
        # a feature with no finite training value cannot be imputed meaningfully -> 0 (documented)
        med = med.fillna(0.0)
        filled = M.fillna(med)
        q1, q3 = filled.quantile(0.25), filled.quantile(0.75)
        return cls(names, med.to_dict(), filled.mean().to_dict(), filled.std(ddof=0).replace(0, 1.0).fillna(1.0).to_dict(),
                   (q3 - q1).to_dict(), filled.quantile(0.001).to_dict(), filled.quantile(0.999).to_dict(),
                   max_missing, standardize, feature_version)

    # ------------------------------------------------------------ transform
    def matrix(self, X: pd.DataFrame | Mapping[str, Any] | list[Mapping[str, Any]], *, check: bool = True) -> np.ndarray:
        if isinstance(X, Mapping):
            X = [X]
        df = X if isinstance(X, pd.DataFrame) else pd.DataFrame(list(X))
        missing_cols = [c for c in self.feature_names if c not in df.columns]
        if missing_cols and check:
            raise InvalidFeatures(f"feature vector lacks {len(missing_cols)} schema features, e.g. {missing_cols[:3]}")
        for c in missing_cols:
            df[c] = np.nan
        M = df[self.feature_names].astype(float).to_numpy(copy=True)
        M[~np.isfinite(M)] = np.nan
        if check:
            frac = np.isnan(M).mean(axis=1)
            if (frac > self.max_missing).any():
                bad = int((frac > self.max_missing).sum())
                raise InvalidFeatures(f"{bad} vector(s) have more than {self.max_missing:.0%} missing model features")
        med = np.array([self.medians[c] for c in self.feature_names])
        M = np.where(np.isnan(M), med, M)
        if self.standardize:
            mu = np.array([self.means[c] for c in self.feature_names])
            sd = np.array([self.stds[c] for c in self.feature_names])
            M = (M - mu) / sd
        return M

    def missing_fraction(self, x: Mapping[str, Any]) -> float:
        vals = [x.get(c) for c in self.feature_names]
        return float(np.mean([v is None or not math.isfinite(float(v)) for v in vals]))

    def ood_features(self, x: Mapping[str, Any], tolerance: float) -> list[dict[str, float]]:
        """Features outside the TRAINING range [q0.1%, q99.9%] by more than `tolerance` x that range.

        Training data includes every fault class, so a strong but known fault stays in range; only values
        the model has never seen anything like are flagged."""
        out = []
        for c in self.feature_names:
            v = x.get(c)
            if v is None or not math.isfinite(float(v)) or c not in self.lo:
                continue
            lo, hi = self.lo[c], self.hi[c]
            span = max(hi - lo, 1e-9, abs(self.medians[c]) * 1e-3)
            d = max(lo - float(v), float(v) - hi, 0.0) / span
            if d > tolerance:
                out.append({"feature": c, "value": float(v), "range_excess": round(d, 2), "train_range": [lo, hi]})
        return sorted(out, key=lambda r: -r["range_excess"])

    # ----------------------------------------------------------- persistence
    def save(self, path: Path) -> None:
        path.write_text(json.dumps(self.__dict__, indent=1))

    @classmethod
    def load(cls, path: Path) -> "Preprocessor":
        return cls(**json.loads(path.read_text()))


def feature_frame(windows: pd.DataFrame) -> pd.DataFrame:
    """Window table (f__ prefixed columns) -> plain feature-name columns."""
    cols = [c for c in windows.columns if c.startswith(FEATURE_PREFIX)]
    return windows[cols].rename(columns=lambda c: c[len(FEATURE_PREFIX):])
