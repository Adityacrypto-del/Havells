"""Fixed-length windowing over a recording's slow and fast streams, by timestamp.

Windows never span recordings. For offline datasets the train/validation/test split
is assigned per motor BEFORE windowing, so overlapping windows cannot leak across splits.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterator, Mapping

import numpy as np


@dataclass(frozen=True)
class Window:
    index: int
    start_s: float
    end_s: float
    slow: slice
    fast: slice


def iter_windows(t_slow: np.ndarray, t_fast: np.ndarray, duration_s: float, window_s: float,
                 hop_s: float, t0: float = 0.0) -> Iterator[Window]:
    """Yield windows [start, start+window) in recording time. Samples are timestamped at
    the END of their sampling interval, so a sample at exactly `start` belongs to the
    previous window."""
    n = int(np.floor((duration_s - t0 - window_s) / hop_s + 1e-9)) + 1
    for i in range(max(n, 0)):
        a = t0 + i * hop_s
        b = a + window_s
        s0, s1 = np.searchsorted(t_slow, [a + 1e-9, b + 1e-9])
        f0, f1 = np.searchsorted(t_fast, [a + 1e-9, b + 1e-9])
        yield Window(i, round(a, 6), round(b, 6), slice(int(s0), int(s1)), slice(int(f0), int(f1)))


def take(columns: Mapping[str, np.ndarray], sl: slice) -> dict[str, np.ndarray]:
    return {k: v[sl] for k, v in columns.items()}


def interval_overlap(a0: float, a1: float, b0: float, b1: float) -> float:
    return max(0.0, min(a1, b1) - max(a0, b0))
