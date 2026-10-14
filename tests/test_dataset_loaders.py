import csv
import tempfile
import unittest
from pathlib import Path

from dataset_loaders import load_estogu, load_uoemd


class DatasetLoaderTests(unittest.TestCase):
    def test_estogu_csv_labels_and_timestamp_rate(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            recording = (Path(temporary_dir) / "ESOGU_Dataset" / "With_Driver"
                         / "BB" / "BB_000_45.csv")
            recording.parent.mkdir(parents=True)
            with recording.open("w", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow([
                    "Timestamp", "VibrationX", "VibrationY", "VibrationZ",
                    "Current1", "Current2", "Current3", "Voltage",
                ])
                for index in range(20):
                    writer.writerow([index / 100, index + 1, index + 2, index + 3,
                                     index + 4, index + 5, index + 6, index + 7])

            samples = list(load_estogu(
                temporary_dir,
                setup="with_driver",
                window_seconds=0.1,
                max_files_per_class=1,
                max_windows_per_file=0,
            ))

            self.assertEqual(len(samples), 2)
            self.assertTrue(all(sample.label == "bearing" for sample in samples))
            self.assertIn("current_imbalance_pct", samples[0].features)
            self.assertEqual(samples[0].raw_signal.shape, (7, 4096))
            self.assertEqual(samples[0].operating_frequency, 45.0)
            self.assertEqual(samples[0].operating_load, "000")
            self.assertTrue(all(value == value for value in samples[0].features.values()))
            self.assertEqual(samples[0].recording_id, samples[1].recording_id)

    def test_estogu_parses_official_datetime_timestamp_rows(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            recording = Path(temporary_dir) / "Without_Driver" / "N" / "N_000_50.csv"
            recording.parent.mkdir(parents=True)
            with recording.open("w", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow([
                    "Timestamp", "VibrationX", "VibrationY", "VibrationZ",
                    "Current1", "Current2", "Current3", "Voltage",
                ])
                for index in range(20):
                    timestamp = f"2025-08-19 12:15:52.{184217 + index * 29:06d}"
                    writer.writerow([timestamp, index + 1, index + 2, index + 3,
                                     index + 4, index + 5, index + 6, index + 7])

            samples = list(load_estogu(
                temporary_dir,
                setup="without_driver",
                window_seconds=0.00029,
                max_files_per_class=1,
                max_windows_per_file=0,
            ))

            self.assertEqual(len(samples), 2)
            self.assertTrue(all(sample.label == "healthy" for sample in samples))
            self.assertEqual(samples[0].raw_signal.shape, (7, 4096))
            self.assertEqual(samples[0].operating_frequency, 50.0)

    def test_uoemd_csv_maps_condition_and_channels(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            recording = Path(temporary_dir) / "S-W-1-0.csv"
            with recording.open("w", newline="") as stream:
                writer = csv.writer(stream)
                for index in range(8):
                    writer.writerow([index, index + 1, index + 2, index + 3, 40])

            samples = list(load_uoemd(
                temporary_dir,
                window_seconds=0.0001,
                max_files_per_class=1,
                max_windows_per_file=0,
            ))

            self.assertEqual(len(samples), 2)
            self.assertTrue(all(sample.label == "stator" for sample in samples))
            self.assertIn("acoustic_rms", samples[0].features)
            self.assertIn("temperature_rms", samples[0].features)
            self.assertEqual(samples[0].raw_signal.shape, (5, 4))

    def test_uoemd_healthy_subtype_uses_fault_family(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            recording = Path(temporary_dir) / "R-H-1-0.csv"
            with recording.open("w", newline="") as stream:
                writer = csv.writer(stream)
                for index in range(4):
                    writer.writerow([index, index + 1, index + 2, index + 3, 40 + index])

            samples = list(load_uoemd(
                temporary_dir,
                window_seconds=0.0001,
                max_files_per_class=1,
                max_windows_per_file=1,
            ))

            self.assertEqual(samples[0].label, "rotor")

    def test_both_estogu_setups_are_selected_with_a_small_limit(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            for setup, frequency in (("With_Driver", "45"), ("Without_Driver", "50")):
                recording = Path(temporary_dir) / setup / "N" / f"N_000_{frequency}.csv"
                recording.parent.mkdir(parents=True)
                with recording.open("w", newline="") as stream:
                    writer = csv.writer(stream)
                    for index in range(4):
                        writer.writerow([index / 100, index + 1, index + 2, index + 3,
                                         index + 4, index + 5, index + 6, index + 7])

            samples = list(load_estogu(
                temporary_dir,
                setup="both",
                window_seconds=0.02,
                max_files_per_class=2,
                max_windows_per_file=1,
                sample_rate=100,
            ))

            setups = {
                setup for sample in samples for setup in ("With_Driver", "Without_Driver")
                if setup in Path(sample.recording_id).parts
            }
            self.assertEqual(setups, {"With_Driver", "Without_Driver"})


if __name__ == "__main__":
    unittest.main()