"""Time-based windowing shared by the offline loader and the online stream processor.

Convention (same as processing.windowing): samples are timestamped at the END of their
sampling interval, a window is the half-open interval (start, end], and windows are
aligned to the run's ``origin``: start_k = origin + k * hop. Using the same slicing
function on identical samples guarantees identical windows offline and online.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterator, Mapping

import numpy as np

from ..schema import FAST_SIGNALS, SLOW_SIGNALS

RUNNING_PHASES = {"startup", "steady", "speed_change"}
SLOW_CONTEXT = ("operating_phase", "operating_mode", "run_time_s")


@dataclass(frozen=True)
class WindowSpec:
    window_s: float = 1.0
    overlap: float = 0.5

    @property
    def hop_s(self) -> float:
        hop = self.window_s * (1.0 - self.overlap)
        if hop <= 0:
            raise ValueError("overlap must be < 1")
        return hop

    @classmethod
    def from_cfg(cls, cfg: dict[str, Any]) -> "WindowSpec":
        w = cfg["windowing"]
        return cls(float(w["window_s"]), float(w["overlap"]))


def window_bounds(spec: WindowSpec, origin: float, k: int) -> tuple[float, float]:
    a = round(origin + k * spec.hop_s, 9)
    return a, round(a + spec.window_s, 9)


def slice_columns(t: np.ndarray, cols: Mapping[str, Any], a: float, b: float) -> dict[str, Any]:
    i0, i1 = np.searchsorted(t, [a + 1e-9, b + 1e-9])
    out: dict[str, Any] = {"t_s": t[i0:i1]}
    for k, v in cols.items():
        out[k] = v[i0:i1]
    return out


def iter_run_windows(spec: WindowSpec, t_slow: np.ndarray, slow_cols: Mapping[str, Any], t_fast: np.ndarray,
                     fast_cols: Mapping[str, Any], *, origin: float = 0.0, end_s: float | None = None
                     ) -> Iterator[tuple[int, float, float, dict[str, Any], dict[str, Any]]]:
    """Offline: every complete window of a finished recording."""
    end = end_s if end_s is not None else max(float(t_slow[-1]) if len(t_slow) else 0.0,
                                              float(t_fast[-1]) if len(t_fast) else 0.0)
    k = 0
    while True:
        a, b = window_bounds(spec, origin, k)
        if b > end + 1e-6:
            return
        yield k, a, b, slice_columns(t_slow, slow_cols, a, b), slice_columns(t_fast, fast_cols, a, b)
        k += 1


def phase_summary(slow: Mapping[str, Any]) -> dict[str, Any]:
    phases = [str(p) for p in slow.get("operating_phase", [])]
    if not phases:
        return {"operating_phase": "unknown", "running_fraction": 0.0, "phase_transition": False}
    dom = max(set(phases), key=phases.count)
    return {"operating_phase": dom,
            "running_fraction": sum(p in RUNNING_PHASES for p in phases) / len(phases),
            "phase_transition": len(set(phases)) > 1}


__all__ = ["WindowSpec", "window_bounds", "slice_columns", "iter_run_windows", "phase_summary",
           "FAST_SIGNALS", "SLOW_SIGNALS", "SLOW_CONTEXT", "RUNNING_PHASES"]
