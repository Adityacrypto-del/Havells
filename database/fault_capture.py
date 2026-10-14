"""
Fault-triggered capture for live data
-------------------------------------
Live data is stored only when a fault occurs. While the motor runs normally,
FaultCapture keeps the last `pre_s` seconds of raw samples and feature
windows in memory and lets older data fall away, so nothing reaches the
database. When loop 1 or loop 2 reports a fault, fault() logs the event and
writes the buffered seconds before it, then keeps recording for `post_s`
seconds after it, all linked to that event.

These saved windows are the input for fault classification. They become
training data once a service engineer confirms the fault (db.record_review),
or straight away for synthetic data, whose simulator truth can be passed as
each window's `label`.

Usage, per device:
    capture = FaultCapture(conn, waveform_root, "field-0042", sample_rate_hz=3200)
    capture.push_samples(ts, {"x": ..., "y": ..., "z": ...})   # every raw chunk
    capture.push_window(ts, 1000, features)                    # every feature window
    capture.fault(ts, loop=1, kind="reflex_stop", severity="emergency",
                  actor="reflex_controller", rule="stall_jam", motor_stopped=True)
    capture.close()                                            # on shutdown

Raw chunks are assumed contiguous; a gap in the stream is not recorded.
"""
from __future__ import annotations

from collections import deque
from pathlib import Path
from typing import Mapping

import numpy as np

from database import db


class FaultCapture:
    def __init__(self, conn, waveform_root: str | Path, device_id: str, sample_rate_hz: float,
                 pre_s: float = 10.0, post_s: float = 5.0):
        self.conn = conn
        self.waveform_root = Path(waveform_root)
        self.device_id = device_id
        self.rate = sample_rate_hz
        self.pre_s = pre_s
        self.post_s = post_s
        self._windows: deque = deque()          # (ts, window_ms, features, context)
        self._raw: dict[str, np.ndarray] = {}   # pre-fault ring buffer
        self._raw_start: float | None = None
        self._until = 0.0                       # end of the current recording
        self._window_event: int | None = None   # windows being recorded for this event
        self._raw_event: int | None = None      # raw samples being recorded for this event
        self._captured: dict[str, list[np.ndarray]] = {}
        self._captured_start: float | None = None

    @property
    def capturing(self) -> bool:
        return self._window_event is not None or self._raw_event is not None

    @property
    def event_id(self) -> int | None:
        """The event whose data is being recorded, if any."""
        return self._window_event if self._window_event is not None else self._raw_event

    def push_window(self, ts: float, window_ms: float, features: Mapping[str, float],
                    label: Mapping[str, str] | None = None, **context) -> None:
        """label: optional known truth for this window, e.g. {"fault_code": "imbalance",
        "source": "synthetic", "severity": "high"}; stored only if the window is."""
        if self._window_event is not None and ts > self._until:
            self._window_event = None
        if self._window_event is not None:
            self._store_window(ts, window_ms, features, label, context, self._window_event)
            return
        self._windows.append((ts, window_ms, dict(features), label, context))
        while self._windows and self._windows[0][0] < ts - self.pre_s:
            self._windows.popleft()

    def push_samples(self, ts: float, arrays: Mapping[str, np.ndarray]) -> None:
        arrays = {name: np.asarray(a) for name, a in arrays.items()}
        if self._raw_event is not None:
            n = len(next(iter(arrays.values())))
            keep = min(n, max(0, int(np.ceil((self._until - ts) * self.rate))))
            if self._captured_start is None:
                self._captured_start = ts
            for name, a in arrays.items():
                self._captured.setdefault(name, []).append(a[:keep])
            if keep == n:
                return
            self._finish()
            ts += keep / self.rate
            arrays = {name: a[keep:] for name, a in arrays.items()}
        if not self._raw:
            self._raw, self._raw_start = arrays, ts
        else:
            self._raw = {name: np.concatenate([self._raw[name], a]) for name, a in arrays.items()}
        excess = len(next(iter(self._raw.values()))) - int(self.pre_s * self.rate)
        if excess > 0:
            self._raw = {name: a[excess:] for name, a in self._raw.items()}
            self._raw_start += excess / self.rate

    def fault(self, ts: float, loop: int, kind: str, severity: str, actor: str, **event_fields) -> int:
        """Log the fault event and save the data around it. Returns the event_id.

        A fault raised while an earlier one is still being recorded is logged
        as its own event and extends the recording, which stays linked to the
        first event.
        """
        event = db.log_event(self.conn, self.device_id, loop, kind, severity, actor, ts=ts, **event_fields)
        if self.capturing:
            self._until = max(self._until, ts + self.post_s)
            return event

        self._window_event = self._raw_event = event
        self._until = ts + self.post_s
        last_window = None
        for w_ts, window_ms, features, label, context in self._windows:
            last_window = self._store_window(w_ts, window_ms, features, label, context, event)
        self._windows.clear()
        if last_window is not None and event_fields.get("window_id") is None:
            with self.conn:
                self.conn.execute("UPDATE events SET window_id = ? WHERE event_id = ?", (last_window, event))
        self._captured = {name: [a] for name, a in self._raw.items()}
        self._captured_start = self._raw_start
        self._raw, self._raw_start = {}, None
        if self.post_s <= 0:
            self._window_event = None
            self._finish()
        return event

    def close(self) -> None:
        """Write out a recording still in progress (e.g. on shutdown)."""
        self._window_event = None
        if self._raw_event is not None:
            self._finish()

    def _store_window(self, ts, window_ms, features, label, context, event) -> int:
        window = db.add_feature_window(self.conn, self.device_id, ts, window_ms, features,
                                       event_id=event, **context)
        if label is not None:
            label = dict(label)
            db.add_label(self.conn, self.device_id, label.pop("fault_code"), label.pop("source"),
                         start_ts=ts, end_ts=ts + 1e-6, **label)   # covers exactly this window
        return window

    def _finish(self) -> None:
        arrays = {name: np.concatenate(parts) for name, parts in self._captured.items()}
        if arrays and len(next(iter(arrays.values()))):
            db.save_waveform(self.conn, self.waveform_root, self.device_id, self._captured_start,
                             self.rate, arrays, event_id=self._raw_event)
        self._raw_event, self._captured, self._captured_start = None, {}, None
