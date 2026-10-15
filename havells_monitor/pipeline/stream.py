"""Online stream processor (Module 1.3).

Accepts validated RawTelemetryBatch objects, keeps one bounded buffer per (motor_id, run_id),
de-duplicates samples (by sample index on the run clock), re-orders out-of-order samples,
drops samples that arrive after their window was already emitted (and reports it), detects
dropped batches (batch_seq gaps) and idle/disconnected runs, and emits completed windows
through the SAME windowing + RunWindowProcessor code as the offline path.
"""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

import numpy as np

from ..config import SensorProfile
from ..schema import FAST_SIGNALS, SLOW_SIGNALS
from .contract import RawTelemetryBatch
from .processor import RunWindowProcessor
from .windowing import WindowSpec, slice_columns, window_bounds

SLOW_CTX = ("operating_phase", "operating_mode", "run_time_s")


@dataclass
class _Group:
    rate: float
    keys: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=np.int64))
    t: np.ndarray = field(default_factory=lambda: np.zeros(0))
    cols: dict[str, np.ndarray] = field(default_factory=dict)

    def add(self, t_new: np.ndarray, cols_new: dict[str, np.ndarray], min_t: float) -> dict[str, int]:
        stats = {"accepted": 0, "duplicates": 0, "late": 0, "out_of_order": 0}
        if not len(t_new):
            return stats
        late = t_new <= min_t + 1e-9
        stats["late"] = int(late.sum())
        keep = ~late
        t_new = t_new[keep]
        cols_new = {k: v[keep] for k, v in cols_new.items()}
        k_new = np.round(t_new * self.rate).astype(np.int64)
        # duplicates inside the batch and against the buffer
        _, first = np.unique(k_new, return_index=True)
        in_batch_dup = len(k_new) - len(first)
        sel = np.zeros(len(k_new), dtype=bool)
        sel[first] = True
        if len(self.keys):
            sel &= ~np.isin(k_new, self.keys)
        stats["duplicates"] = int(len(k_new) - sel.sum())
        if not sel.any():
            return stats
        if len(self.keys) and k_new[sel].min() < self.keys.max() or np.any(np.diff(k_new[sel]) < 0):
            stats["out_of_order"] = 1
        keys = np.concatenate([self.keys, k_new[sel]])
        t = np.concatenate([self.t, t_new[sel]])
        def blank(n: int, like: np.ndarray) -> np.ndarray:
            # a channel missing from one batch stays missing (NaN / None), it is never synthesised
            return np.full(n, np.nan) if like.dtype.kind == "f" else np.full(n, None, dtype=object)

        merged = {}
        for k in set(self.cols) | set(cols_new):
            new = cols_new.get(k)
            old = self.cols.get(k)
            if old is None:
                old = blank(len(self.t), new)
            if new is None:
                new = blank(len(k_new), old)
            merged[k] = np.concatenate([old, new[sel]])
        order = np.argsort(keys, kind="stable")
        self.keys, self.t = keys[order], t[order]
        self.cols = {k: v[order] for k, v in merged.items()}
        stats["accepted"] = int(sel.sum())
        del in_batch_dup
        return stats

    def trim_before(self, t0: float) -> None:
        i = int(np.searchsorted(self.t, t0 + 1e-9))
        if i:
            self.keys, self.t = self.keys[i:], self.t[i:]
            self.cols = {k: v[i:] for k, v in self.cols.items()}

    @property
    def t_max(self) -> float:
        return float(self.t[-1]) if len(self.t) else -np.inf


@dataclass
class RunState:
    motor_id: str
    run_id: str
    origin: float
    processor: RunWindowProcessor
    fast: _Group
    slow: _Group
    next_k: int = 0
    last_seq: int = -1
    last_seen: float = field(default_factory=time.monotonic)
    pending_flags: list[dict[str, Any]] = field(default_factory=list)
    closed: bool = False
    ground_truth: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = field(default_factory=list)
    gt_meta: dict[str, Any] = field(default_factory=dict)


class StreamProcessor:
    def __init__(self, cfg: dict[str, Any], sensors: SensorProfile, motor_constants: dict[str, float],
                 on_window: Callable[[dict[str, Any]], None]) -> None:
        self.cfg, self.sensors, self.k = cfg, sensors, motor_constants
        self.spec = WindowSpec.from_cfg(cfg)
        s = cfg["stream"]
        self.max_buffer_s = float(s["max_buffer_s"])
        self.reorder_s = float(s["reorder_tolerance_s"])
        self.idle_s = float(s["idle_timeout_s"])
        self.max_runs = int(s["max_runs"])
        self.on_window = on_window
        self.runs: "OrderedDict[tuple[str, str], RunState]" = OrderedDict()
        self.closed: "OrderedDict[tuple[str, str], float]" = OrderedDict()   # finished runs (bounded memory)
        self.lock = threading.RLock()
        self.stats = {"batches": 0, "windows": 0, "duplicates": 0, "late_dropped": 0, "batch_gaps": 0,
                      "out_of_order_batches": 0, "disconnects": 0, "errors": 0}

    # ---------------------------------------------------------------- ingest
    def ingest(self, b: RawTelemetryBatch) -> dict[str, Any]:
        with self.lock:
            key = (b.motor_id, b.run_id)
            if key in self.closed:
                # the run already ended (end_of_run): a late or duplicate batch must not reopen it
                self.stats["late_dropped"] += len(b.fast.t_s) + len(b.slow.t_s)
                return {"motor_id": b.motor_id, "run_id": b.run_id, "batch_seq": b.batch_seq, "status": "run_closed",
                        "windows_emitted": 0, "flags": ["batch_after_end_of_run_dropped"]}
            st = self.runs.get(key)
            if st is None:
                st = RunState(b.motor_id, b.run_id, float(b.window_origin_s),
                              RunWindowProcessor(self.cfg, self.sensors, self.k, b.motor_id, b.run_id, b.run_start),
                              _Group(float(b.sample_rates_hz["fast"])), _Group(float(b.sample_rates_hz["slow"])))
                self.runs[key] = st
                self._evict()
            self.runs.move_to_end(key)
            st.last_seen = time.monotonic()
            ack = {"motor_id": b.motor_id, "run_id": b.run_id, "batch_seq": b.batch_seq, "status": "accepted",
                   "windows_emitted": 0, "flags": []}
            if b.batch_seq <= st.last_seq:
                ack["flags"].append("duplicate_or_reordered_batch")
            elif st.last_seq >= 0 and b.batch_seq > st.last_seq + 1:
                missing = b.batch_seq - st.last_seq - 1
                st.pending_flags.append({"code": "batch_gap", "channel": None,
                                         "explanation": f"{missing} telemetry batch(es) missing before seq {b.batch_seq}"})
                ack["flags"].append(f"batch_gap:{missing}")
                self.stats["batch_gaps"] += 1
            st.last_seq = max(st.last_seq, b.batch_seq)

            min_t = window_bounds(self.spec, st.origin, st.next_k)[0]
            fast_cols = {c: np.array([np.nan if v is None else v for v in vals], dtype=float)
                         for c, vals in b.fast.channels.items()}
            slow_cols: dict[str, np.ndarray] = {c: np.array([np.nan if v is None else v for v in vals], dtype=float)
                                                for c, vals in b.slow.channels.items()}
            slow_cols["operating_phase"] = np.array([p.value for p in b.slow.operating_phase], dtype=object)
            slow_cols["operating_mode"] = np.array([m.value for m in b.slow.operating_mode], dtype=object)
            slow_cols["run_time_s"] = np.asarray(b.slow.run_time_s, dtype=float)
            fs = st.fast.add(np.asarray(b.fast.t_s, dtype=float), fast_cols, min_t)
            ss = st.slow.add(np.asarray(b.slow.t_s, dtype=float), slow_cols, min_t)
            dup = fs["duplicates"] + ss["duplicates"]
            late = fs["late"] + ss["late"]
            if dup:
                st.pending_flags.append({"code": "duplicate_samples", "channel": None, "explanation": f"{dup} duplicate samples dropped"})
                self.stats["duplicates"] += dup
            if late:
                st.pending_flags.append({"code": "late_samples_dropped", "channel": None,
                                         "explanation": f"{late} samples arrived after their window was processed"})
                self.stats["late_dropped"] += late
            if fs["out_of_order"] or ss["out_of_order"]:
                st.pending_flags.append({"code": "out_of_order_samples", "channel": None, "explanation": "samples re-ordered by timestamp"})
                self.stats["out_of_order_batches"] += 1
            ack.update(accepted_fast=fs["accepted"], accepted_slow=ss["accepted"], duplicates=dup, late_dropped=late)
            if b.ground_truth is not None:
                gt = b.ground_truth
                st.ground_truth.append((np.asarray(gt.t_s), np.asarray(gt.motor_condition, dtype=object),
                                        np.asarray(gt.sensor_condition, dtype=object)))
                st.gt_meta = {"scenario_id": gt.scenario_id, "scenario_name": gt.scenario_name, "severity": gt.severity}
            self.stats["batches"] += 1
            ack["windows_emitted"] = self._emit(st, final=b.end_of_run)
            if b.end_of_run:
                st.closed = True
                self.runs.pop(key, None)
                self.closed[key] = time.monotonic()
                while len(self.closed) > 10 * self.max_runs:
                    self.closed.popitem(last=False)
            self._enforce_buffer(st)
            return ack

    # ---------------------------------------------------------------- windows
    def _emit(self, st: RunState, final: bool) -> int:
        n = 0
        while True:
            a, b = window_bounds(self.spec, st.origin, st.next_k)
            horizon = min(st.fast.t_max, st.slow.t_max)
            ready = horizon >= b + (0.0 if final else self.reorder_s) - 1e-9 or (final and horizon >= b - 1e-9)
            if not ready:
                break
            slow = slice_columns(st.slow.t, st.slow.cols, a, b)
            fast = slice_columns(st.fast.t, st.fast.cols, a, b)
            flags, st.pending_flags = st.pending_flags, []
            try:
                rec = st.processor.process(st.next_k, a, b, slow, {k: v for k, v in fast.items()}, flags)
                rec["ground_truth"] = self._gt_for(st, a, b)
                # raw radial vibration for an optional waveform model (TSFM); never serialised
                rec["_raw_fast"] = {c: fast[c] for c in ("vibration_x_g", "vibration_y_g") if c in fast}
                self.on_window(rec)
            except Exception as exc:          # one bad window must not kill the stream
                self.stats["errors"] += 1
                import logging
                logging.getLogger("havells_monitor.stream").exception("window %s/%d failed: %s", st.run_id, st.next_k, exc)
            st.next_k += 1
            n += 1
            self.stats["windows"] += 1
            nxt = window_bounds(self.spec, st.origin, st.next_k)[0]
            st.fast.trim_before(nxt)
            st.slow.trim_before(nxt)
            st.ground_truth = [g for g in st.ground_truth if len(g[0]) and g[0][-1] > nxt]
        return n

    @staticmethod
    def _gt_for(st: RunState, a: float, b: float) -> Optional[dict[str, Any]]:
        """Simulator truth for the window (majority over its samples). Evaluation only."""
        if not st.ground_truth:
            return None
        t = np.concatenate([g[0] for g in st.ground_truth])
        m = np.concatenate([g[1] for g in st.ground_truth])
        s = np.concatenate([g[2] for g in st.ground_truth])
        sel = (t > a) & (t <= b + 1e-9)
        if not sel.any():
            return None
        mm, sm = list(m[sel]), list(s[sel])
        motor = max(set(mm), key=mm.count)
        return {"motor_condition": motor, "sensor_condition": max(set(sm), key=sm.count), **st.gt_meta}

    def _enforce_buffer(self, st: RunState) -> None:
        for g in (st.fast, st.slow):
            if len(g.t) and g.t[-1] - g.t[0] > self.max_buffer_s:
                g.trim_before(g.t[-1] - self.max_buffer_s)

    def _evict(self) -> None:
        while len(self.runs) > self.max_runs:
            self.runs.popitem(last=False)

    def check_idle(self) -> list[tuple[str, str]]:
        """Mark runs with no data for idle_timeout_s as disconnected and release their buffers."""
        now = time.monotonic()
        gone = []
        with self.lock:
            for key, st in list(self.runs.items()):
                if now - st.last_seen > self.idle_s:
                    gone.append(key)
                    self.runs.pop(key, None)
                    self.stats["disconnects"] += 1
        return gone

    def buffered_runs(self) -> list[dict[str, Any]]:
        with self.lock:
            return [{"motor_id": s.motor_id, "run_id": s.run_id, "next_window": s.next_k,
                     "fast_samples": int(len(s.fast.t)), "slow_samples": int(len(s.slow.t))} for s in self.runs.values()]


__all__ = ["StreamProcessor", "FAST_SIGNALS", "SLOW_SIGNALS"]
