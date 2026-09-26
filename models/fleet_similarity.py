"""
Fleet Comparison Agent
----------------------
Normalizes feature vectors across different motor ratings, loads, speeds
and drive types (inverter-fed vs. grid-fed), and retrieves the most similar
historical cases from a fleet-wide store.

Why FAISS + a small dense embedding, rather than a full vector database or
a large learned similarity model:
  - The fleet store is small in row count (thousands to low millions of
    feature vectors, not web-scale), so FAISS's flat/IVF index gives exact
    or near-exact nearest neighbours with millisecond latency and no
    external service dependency -- it runs in-process on the same edge
    gateway as everything else, preserving the OT-isolation requirement.
  - A lightweight linear/PCA-style projection is used for the embedding
    instead of a deep encoder: with limited fault-labelled data per motor
    type, a heavier encoder would overfit the embedding space; a simple,
    well-normalized projection is more robust and easier to explain when
    an engineer asks "why did it say this motor looks like MTR-014".

Drift detection compares a motor's current feature distribution against its
own historical baseline (population stability index), not against the
fleet average -- different motor ratings legitimately have different
baselines, and comparing to the fleet average would generate false drift
alarms on perfectly healthy but differently-rated motors.
"""
from __future__ import annotations
import numpy as np


class FleetSimilarityIndex:
    def __init__(self, dim: int):
        import faiss
        self.dim = dim
        self.index = faiss.IndexFlatL2(dim)
        self._means: np.ndarray | None = None
        self._stds: np.ndarray | None = None
        self.metadata: list[dict] = []

    def fit_normalizer(self, X: np.ndarray):
        self._means = X.mean(axis=0)
        self._stds = X.std(axis=0) + 1e-9
        return self

    def _normalize(self, X: np.ndarray) -> np.ndarray:
        return ((X - self._means) / self._stds).astype("float32")

    def add(self, X: np.ndarray, metadata: list[dict]):
        self.index.add(self._normalize(X))
        self.metadata.extend(metadata)

    def nearest(self, x: np.ndarray, k: int = 5) -> list[dict]:
        distances, indices = self.index.search(self._normalize(np.atleast_2d(x)), k)
        return [
            {**self.metadata[i], "distance": float(d)}
            for d, i in zip(distances[0], indices[0]) if i != -1
        ]


def population_stability_index(baseline: np.ndarray, current: np.ndarray, n_bins: int = 10) -> float:
    """
    PSI on a single feature: >0.1 = moderate drift, >0.25 = significant drift.
    Chosen over a simple mean/variance shift check because PSI catches
    distribution-shape changes (e.g. a new bimodal cluster appearing) that a
    mean comparison alone would miss.
    """
    quantiles = np.linspace(0, 100, n_bins + 1)
    edges = np.percentile(baseline, quantiles)
    edges[0], edges[-1] = -np.inf, np.inf

    base_counts, _ = np.histogram(baseline, bins=edges)
    curr_counts, _ = np.histogram(current, bins=edges)
    base_pct = base_counts / (base_counts.sum() + 1e-9) + 1e-6
    curr_pct = curr_counts / (curr_counts.sum() + 1e-9) + 1e-6

    return float(np.sum((curr_pct - base_pct) * np.log(curr_pct / base_pct)))
