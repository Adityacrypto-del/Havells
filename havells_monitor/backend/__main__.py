"""Run the ingestion API + dashboard (and, by default, the in-process real-time simulator)."""
from __future__ import annotations

import argparse
import logging

import uvicorn

from .ingestion_api import create_app


def main() -> None:
    ap = argparse.ArgumentParser(description="Havells mixer-grinder monitor backend (SYNTHETIC DATA)")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8020)
    ap.add_argument("--config", default="config/simulator.yaml", help="simulator config")
    ap.add_argument("--db", default="data/monitor.db")
    ap.add_argument("--no-simulator", action="store_true", help="do not autostart the in-process simulator")
    ap.add_argument("--time-scale", type=float, help="override simulator time_scale")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    overrides = {"time_scale": a.time_scale} if a.time_scale is not None else {}
    app = create_app(simulator_config=a.config, db_path=a.db, autostart=False if a.no_simulator else None,
                     simulator_overrides=overrides)
    uvicorn.run(app, host=a.host, port=a.port, log_level="warning")


if __name__ == "__main__":
    main()
