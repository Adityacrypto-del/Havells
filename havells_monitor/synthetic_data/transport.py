"""Batch transport for the real-time simulator.

* HttpSink      - POSTs each telemetry batch to the ingestion API. When the backend
                  is unreachable, batches are spooled to a local JSONL file and
                  flushed in order once it is back (no event is lost while the
                  spool is below its size limit).
* CallableSink  - hands the batch to an in-process function (the backend's own
                  ingestion service), so both paths share the same validation.
* NullSink      - discards (useful for tests / offline runs with persistence only).
* RunPersistence- appends every batch and event to JSONL files for replay.
"""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Callable, Optional

import httpx


class Sink:
    stats: dict[str, Any]

    def send(self, batch: dict[str, Any]) -> bool:  # pragma: no cover - interface
        raise NotImplementedError

    def close(self) -> None:
        pass


class NullSink(Sink):
    def __init__(self) -> None:
        self.stats = {"sent": 0}
        self.batches: list[dict[str, Any]] = []

    def send(self, batch: dict[str, Any]) -> bool:
        self.stats["sent"] += 1
        return True


class ListSink(NullSink):
    """Keeps every batch in memory (tests)."""

    def send(self, batch: dict[str, Any]) -> bool:
        self.batches.append(batch)
        return super().send(batch)


class CallableSink(Sink):
    def __init__(self, fn: Callable[[dict[str, Any]], Any]) -> None:
        self.fn = fn
        self.stats = {"sent": 0, "rejected": 0, "last_error": None}

    def send(self, batch: dict[str, Any]) -> bool:
        try:
            self.fn(batch)
            self.stats["sent"] += 1
            return True
        except Exception as exc:  # validation errors are reported, not fatal for the simulator
            self.stats["rejected"] += 1
            self.stats["last_error"] = str(exc)[:500]
            return False


class HttpSink(Sink):
    def __init__(self, url: str, *, timeout_s: float = 2.0, buffer_dir: str | Path = "runs/live/buffer",
                 max_buffer_batches: int = 20000, client: Optional[httpx.Client] = None) -> None:
        self.url = url
        self.client = client or httpx.Client(timeout=timeout_s)
        self.buffer_path = Path(buffer_dir) / "spool.jsonl"
        self.buffer_path.parent.mkdir(parents=True, exist_ok=True)
        self.max_buffer = max_buffer_batches
        self.lock = threading.Lock()
        self.stats = {"sent": 0, "buffered": self._count_spool(), "rejected": 0, "dropped": 0, "online": None,
                      "last_error": None}

    def _count_spool(self) -> int:
        if not self.buffer_path.exists():
            return 0
        with open(self.buffer_path, encoding="utf-8") as fh:
            return sum(1 for _ in fh)

    def _post(self, payload: str) -> str:
        """Return 'ok', 'rejected' (4xx: do not retry) or 'offline'."""
        try:
            r = self.client.post(self.url, content=payload, headers={"content-type": "application/json"})
        except httpx.HTTPError as exc:
            self.stats["last_error"] = f"{type(exc).__name__}: {exc}"[:300]
            return "offline"
        if r.status_code < 300:
            return "ok"
        self.stats["last_error"] = f"HTTP {r.status_code}: {r.text[:300]}"
        return "rejected" if 400 <= r.status_code < 500 else "offline"

    def _flush_spool(self) -> bool:
        if not self.buffer_path.exists() or self.stats["buffered"] == 0:
            return True
        lines = self.buffer_path.read_text(encoding="utf-8").splitlines()
        remaining = list(lines)
        for line in lines:
            res = self._post(line)
            if res == "offline":
                break
            remaining.pop(0)
            self.stats["sent" if res == "ok" else "rejected"] += 1
        self.buffer_path.write_text("".join(l + "\n" for l in remaining), encoding="utf-8")
        self.stats["buffered"] = len(remaining)
        return not remaining

    def send(self, batch: dict[str, Any]) -> bool:
        payload = json.dumps(batch, separators=(",", ":"), default=str)
        with self.lock:
            if self.stats["buffered"] and not self._flush_spool():
                return self._spool(payload)
            res = self._post(payload)
            if res == "ok":
                self.stats["sent"] += 1
                self.stats["online"] = True
                return True
            if res == "rejected":
                self.stats["rejected"] += 1
                self.stats["online"] = True
                return False
            return self._spool(payload)

    def _spool(self, payload: str) -> bool:
        self.stats["online"] = False
        if self.stats["buffered"] >= self.max_buffer:
            self.stats["dropped"] += 1
            return False
        with open(self.buffer_path, "a", encoding="utf-8") as fh:
            fh.write(payload + "\n")
        self.stats["buffered"] += 1
        return False

    def close(self) -> None:
        self.client.close()


class RunPersistence:
    def __init__(self, root: str | Path, session_id: str) -> None:
        self.dir = Path(root) / session_id
        self.dir.mkdir(parents=True, exist_ok=True)
        self._batches = open(self.dir / "batches.jsonl", "a", encoding="utf-8")
        self._events = open(self.dir / "events.jsonl", "a", encoding="utf-8")

    def write(self, batch: dict[str, Any]) -> None:
        self._batches.write(json.dumps(batch, separators=(",", ":"), default=str) + "\n")
        for e in batch.get("events", []):
            self._events.write(json.dumps({"run_id": batch["run_id"], **e}, default=str) + "\n")
        self._batches.flush()
        self._events.flush()

    def write_meta(self, meta: dict[str, Any]) -> None:
        (self.dir / "session.json").write_text(json.dumps(meta, indent=2, default=str), encoding="utf-8")

    def close(self) -> None:
        self._batches.close()
        self._events.close()
