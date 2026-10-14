import sqlite3
import tempfile
import unittest
from pathlib import Path

import numpy as np

from database import db
from database.demo import run_demo
from database.fault_capture import FaultCapture


class DatabaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.conn = db.init_db(self.root / "test.db")
        db.add_device(self.conn, "bench-01", "Havells Grace Plus BLDC")

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    def test_init_is_idempotent_and_seeds_reference_data(self):
        db.init_db(self.root / "test.db").close()
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM fault_types").fetchone()[0],
                         len(db.FAULT_TYPES))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM kg_edges").fetchone()[0], len(db.KG_EDGES))

    def test_run_label_covers_its_windows_and_overlaps_are_excluded(self):
        run = db.start_run(self.conn, "bench-01", started_ts=100.0)
        db.add_label(self.conn, "bench-01", "imbalance", "seeded", run_id=run)
        for ts in (100.0, 101.0, 102.0):
            db.add_feature_window(self.conn, "bench-01", ts, 1000, {"vib_1x_amp": 0.5}, run_id=run)
        db.add_label(self.conn, "bench-01", "bearing_wear", "expert", start_ts=102.0, end_ts=103.0)

        X, y, _, names = db.training_matrix(self.conn)

        self.assertEqual(list(y), ["imbalance", "imbalance"])
        self.assertEqual(names, ["vib_1x_amp"])
        np.testing.assert_allclose(X[:, 0], 0.5)

    def test_confirmed_review_becomes_training_label_and_is_audited(self):
        event = db.log_event(self.conn, "bench-01", 1, "reflex_stop", "emergency", "reflex_controller",
                             ts=1000.0, motor_stopped=True)
        db.add_feature_window(self.conn, "bench-01", 999.0, 1000, {"current_rms": 9.0}, event_id=event)
        ticket = db.create_ticket(self.conn, event)

        db.record_review(self.conn, ticket, "engineer", "approve", confirmed_fault="jar_jam")

        _, y, _, _ = db.training_matrix(self.conn, sources=["service_confirmed"])
        self.assertEqual(list(y), ["jar_jam"])
        status = self.conn.execute("SELECT status FROM tickets WHERE ticket_id = ?", (ticket,)).fetchone()[0]
        self.assertEqual(status, "approved")
        actions = [r[0] for r in self.conn.execute("SELECT action FROM audit_log ORDER BY audit_id")]
        self.assertEqual(actions, ["event.reflex_stop", "ticket.draft", "review.approve"])

    def test_audit_log_is_append_only(self):
        with self.conn:
            db.audit(self.conn, "tester", "noop")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("DELETE FROM audit_log")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE audit_log SET actor = 'someone else'")

    def test_model_cannot_be_deployed_without_approval(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("INSERT INTO model_versions (model_name, version, trained_ts, deployed) "
                              "VALUES ('xgb_fault', 'v1', 0, 1)")

    def test_waveform_round_trip_and_checksum(self):
        samples = {"x": np.arange(10.0), "y": np.ones(10)}
        run = db.start_run(self.conn, "bench-01", started_ts=1000.0)
        waveform = db.save_waveform(self.conn, self.root / "wf", "bench-01", 1000.0, 3200, samples, run_id=run)
        loaded = db.load_waveform(self.conn, self.root / "wf", waveform)
        np.testing.assert_array_equal(loaded["x"], samples["x"])

        path = self.root / "wf" / self.conn.execute("SELECT path FROM waveforms").fetchone()[0]
        path.write_bytes(b"corrupted")
        with self.assertRaises(ValueError):
            db.load_waveform(self.conn, self.root / "wf", waveform)

    def test_invalid_values_are_rejected_by_the_schema(self):
        with self.assertRaises(sqlite3.IntegrityError):
            db.log_event(self.conn, "bench-01", 1, "reflex_stop", "catastrophic", "reflex_controller")
        with self.assertRaises(sqlite3.IntegrityError):
            db.add_label(self.conn, "bench-01", "not_a_fault", "seeded", start_ts=0, end_ts=1)
        with self.assertRaises(ValueError):
            db.add_device(self.conn, "x", "y", **{"notes) VALUES (1); --": "z"})

    def test_schema_rejects_non_fault_data(self):
        with self.assertRaises(sqlite3.IntegrityError):  # window with no fault event or fault run
            db.add_feature_window(self.conn, "bench-01", 0.0, 1000, {"current_rms": 4.0})
        with self.assertRaises(sqlite3.IntegrityError):
            db.add_label(self.conn, "bench-01", "healthy", "seeded", start_ts=0, end_ts=1)
        with self.assertRaises(ValueError):  # caught before the file is written
            db.save_waveform(self.conn, self.root / "wf", "bench-01", 0.0, 10, {"x": np.ones(3), "y": np.ones(2)})

    def test_healthy_recording_is_skipped_and_fault_recording_stored(self):
        windows = [(float(t), 1000, {"vib_1x_amp": 0.5}) for t in range(3)]
        self.assertIsNone(db.store_fault_recording(self.conn, self.root / "wf", "bench-01", "healthy", windows))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM feature_windows").fetchone()[0], 0)

        run = db.store_fault_recording(self.conn, self.root / "wf", "bench-01", "imbalance", windows,
                                       raw={"x": np.zeros(30)}, sample_rate_hz=10)
        _, y, _, _ = db.training_matrix(self.conn)
        self.assertEqual(list(y), ["imbalance"] * 3)
        ended = self.conn.execute("SELECT ended_ts FROM runs WHERE run_id = ?", (run,)).fetchone()[0]
        self.assertEqual(ended, 3.0)

    def test_live_capture_stores_only_the_seconds_around_a_fault(self):
        capture = FaultCapture(self.conn, self.root / "wf", "bench-01", sample_rate_hz=10, pre_s=3, post_s=2)
        for t in range(20):
            capture.push_samples(float(t), {"x": np.full(10, float(t))})
            capture.push_window(float(t), 1000, {"current_rms": float(t)})
            if t == 9:
                self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM feature_windows").fetchone()[0], 0)
                event = capture.fault(9.5, 1, "reflex_stop", "emergency", "reflex_controller")
        capture.close()

        stored = [r[0] for r in self.conn.execute(
            "SELECT ts FROM feature_windows WHERE event_id = ? ORDER BY ts", (event,))]
        self.assertEqual(stored, [6.0, 7.0, 8.0, 9.0, 10.0, 11.0])
        self.assertEqual(self.conn.execute("SELECT window_id FROM events").fetchone()[0],
                         self.conn.execute("SELECT window_id FROM feature_windows WHERE ts = 9").fetchone()[0])
        waveform = self.conn.execute("SELECT waveform_id, start_ts FROM waveforms").fetchone()
        raw = db.load_waveform(self.conn, self.root / "wf", waveform["waveform_id"])["x"]
        self.assertEqual(waveform["start_ts"], 7.0)        # 3 s before the end of the buffer at 10.0
        self.assertEqual(len(raw), 3 * 10 + 15)            # 3 s before + up to 11.5 s after
        self.assertEqual((raw[0], raw[-1]), (7.0, 11.0))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM waveforms").fetchone()[0], 1)

    def test_demo_populates_every_path(self):
        summary = run_demo(self.root / "demo.db", self.root / "demo_wf")
        self.assertEqual(summary["labels"], {"imbalance": 30, "jar_jam": 11})
        self.assertEqual(summary["skipped_recordings"], 1)
        self.assertEqual(summary["live_windows_stored"], 16)


if __name__ == "__main__":
    unittest.main()
