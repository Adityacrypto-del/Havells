"""
Populate a database with one synthetic example of each data path, storing
fault data only:

  1. Dataset: a healthy recording (skipped, nothing stored) and a
     seeded-imbalance recording (stored as a run with features and raw data).
  2. Live: a minute of normal running that stays in memory only, then a
     jar-jam reflex stop (loop 1). The seconds around the jam are saved with
     the event, followed by diagnosis and root cause (loops 2-3), a customer
     popup, a service ticket and a HITL review whose confirmed fault becomes
     a training label.

Run from the repository root:
    python -m database.demo                      # writes data/mixer/mixer.db
    python -m database.demo --db /tmp/demo.db
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

from database import db
from database.fault_capture import FaultCapture

ROOT = Path(__file__).resolve().parents[1]
RATE = 3_200


def _features(rng, vib_1x, current=3.9, rpm=18_000):
    return {"current_rms": current + rng.normal(0, 0.05), "rpm_mean": rpm + rng.normal(0, 50),
            "vib_1x_amp": vib_1x + rng.normal(0, 0.02), "vib_kurtosis": 3.0 + rng.normal(0, 0.1)}


def run_demo(db_path: Path, waveform_root: Path) -> dict:
    conn = db.init_db(db_path)
    rng = np.random.default_rng(7)
    t0 = 1_760_000_000.0

    bench = db.add_device(conn, "bench-01", "Havells Grace Plus BLDC", rated_power_w=800)
    db.add_sensor(conn, bench, "phase_current", sample_rate_hz=10_000, safety_critical=1,
                  mount_location="phase U shunt")
    db.add_sensor(conn, bench, "accelerometer", ["x", "y", "z"], sample_rate_hz=RATE,
                  range_spec="±8 g", mount_location="bearing housing")

    skipped = 0
    for fault, vib_1x, start in (("healthy", 0.20, t0), ("imbalance", 0.55, t0 + 600)):
        run = db.store_fault_recording(
            conn, waveform_root, bench, fault,
            [(start + i, 1000, _features(rng, vib_1x)) for i in range(30)],
            raw={axis: rng.normal(0, 1, RATE * 30) for axis in ("x", "y", "z")}, sample_rate_hz=RATE,
            severity="2 g mass on blade" if fault == "imbalance" else None, labelled_by="bench operator",
            jar_type="dry", speed_setting="3", load_desc="200 g rice", supply_v=230)
        skipped += run is None

    home = db.add_device(conn, "field-0042", "Havells Craft", role="field", rated_power_w=800)
    capture = FaultCapture(conn, waveform_root, home, RATE, pre_s=10, post_s=5)
    live = t0 + 86_400
    jam_at = 60
    for second in range(70):
        ts = live + second
        jammed = jam_at <= second < jam_at + 2
        capture.push_samples(ts, {axis: rng.normal(0, 3 if jammed else 1, RATE) for axis in ("x", "y", "z")})
        capture.push_window(ts, 1000, _features(rng, 1.4 if jammed else 0.2, current=9.8 if jammed else 3.9,
                                                rpm=3_100 if jammed else 18_000),
                            operating_mode="wet", rpm_commanded=18_000)
        if second == jam_at:
            event = capture.fault(ts + 0.9, loop=1, kind="reflex_stop", severity="emergency",
                                  actor="reflex_controller", rule="stall_jam", motor_stopped=True,
                                  details={"rpm_ratio": 0.17, "current_rms": 9.8, "duration_ms": 140})
    capture.close()

    db.add_diagnosis(conn, event, "jar_jam", 0.93, "xgb_fault", "v0",
                     evidence={"current_rms": 9.8, "rpm_mean": 3_100})
    db.add_root_causes(conn, event, [("OVL", 0.71, ["CUR"]), ("BRG", 0.12, ["CUR"])])
    db.notify(conn, event, "customer", "app_popup",
              "The jar got stuck and the motor was stopped to protect it. Reduce the load and restart.")
    ticket = db.create_ticket(conn, event, urgency="low",
                              recommendation={"action": "advise customer on load", "parts": []})
    db.record_review(conn, ticket, "service.engineer@example.com", "approve", confirmed_fault="jar_jam",
                     notes="Overfilled wet jar; no damage found.")

    live_windows = conn.execute("SELECT COUNT(*) FROM feature_windows WHERE event_id = ?", (event,)).fetchone()[0]
    live_seconds = conn.execute("SELECT n_samples / sample_rate_hz FROM waveforms WHERE event_id = ?",
                                (event,)).fetchone()[0]
    X, y, _, names = db.training_matrix(conn)
    counts = dict(zip(*np.unique(y, return_counts=True)))
    conn.close()
    return {"windows": len(y), "features": names, "labels": {str(k): int(v) for k, v in counts.items()},
            "skipped_recordings": skipped, "live_seconds_pushed": 70, "live_windows_stored": live_windows,
            "live_raw_seconds_stored": live_seconds}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--db", type=Path, default=ROOT / "data/mixer/mixer.db")
    parser.add_argument("--waveforms", type=Path, help="Waveform root (default: next to the database)")
    args = parser.parse_args()
    if args.db.exists():
        parser.error(f"{args.db} already exists; pass a new --db path")
    summary = run_demo(args.db, args.waveforms or args.db.parent / "waveforms")
    print(f"Wrote {args.db}")
    print(f"Dataset: {summary['skipped_recordings']} healthy recording skipped")
    print(f"Live: {summary['live_seconds_pushed']} s pushed, {summary['live_windows_stored']} windows and "
          f"{summary['live_raw_seconds_stored']:.0f} s of raw data stored around the fault")
    print(f"Labelled training windows: {summary['windows']} {summary['labels']}")
    print(f"Features: {', '.join(summary['features'])}")


if __name__ == "__main__":
    main()
