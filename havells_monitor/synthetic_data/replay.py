"""Replay a persisted live session (runs/live/<session>/batches.jsonl) into the ingestion API.

    python -m havells_monitor.synthetic_data.replay runs/live/<session_id> --url http://127.0.0.1:8020/api/v1/ingest/batch

Batches are re-sent with source="replay"; ingestion is idempotent per (motor, run, batch_seq),
so replaying into a database that already holds the session only adds what is missing.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import httpx


def replay(session_dir: str | Path, url: str, *, rate_hz: float = 0.0, run_suffix: str = "") -> dict[str, int]:
    stats = {"sent": 0, "duplicate": 0, "rejected": 0}
    with httpx.Client(timeout=5.0) as client, open(Path(session_dir) / "batches.jsonl", encoding="utf-8") as fh:
        for line in fh:
            b = json.loads(line)
            b["source"] = "replay"
            if run_suffix:
                b["run_id"] = b["run_id"] + run_suffix
            r = client.post(url, json=b)
            if r.status_code >= 300:
                stats["rejected"] += 1
            elif r.json().get("status") == "duplicate":
                stats["duplicate"] += 1
            else:
                stats["sent"] += 1
            if rate_hz > 0:
                time.sleep(1.0 / rate_hz)
    return stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("session_dir")
    ap.add_argument("--url", default="http://127.0.0.1:8020/api/v1/ingest/batch")
    ap.add_argument("--rate", type=float, default=0.0, help="batches per second (0 = as fast as possible)")
    ap.add_argument("--run-suffix", default="", help="append to run_id to replay as a new run")
    a = ap.parse_args()
    print(replay(a.session_dir, a.url, rate_hz=a.rate, run_suffix=a.run_suffix))


if __name__ == "__main__":
    main()
