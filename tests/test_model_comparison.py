import importlib.util
import unittest

import numpy as np

from dataset_loaders import DatasetSample
from models.model_comparison import compare_models
from main import _frequency_split


class ModelComparisonTests(unittest.TestCase):
    def test_frequency_split_keeps_target_frequency_out_of_training(self):
        samples = [
            DatasetSample(
                features={"value": float(index)},
                raw_signal=np.ones((2, 32), dtype=np.float32),
                label=label,
                recording_id=f"{frequency}-{label}",
                operating_frequency=frequency,
                operating_load="000",
            )
            for frequency in (45.0, 50.0)
            for label in ("healthy", "bearing")
            for index in range(2)
        ]

        train_indices, test_indices = _frequency_split(samples, 50.0)

        self.assertTrue(all(samples[index].operating_frequency != 50.0 for index in train_indices))
        self.assertTrue(all(samples[index].operating_frequency == 50.0 for index in test_indices))
        self.assertEqual({samples[index].label for index in train_indices}, {"healthy", "bearing"})
        self.assertEqual({samples[index].label for index in test_indices}, {"healthy", "bearing"})

    @unittest.skipUnless(
        importlib.util.find_spec("torch") and importlib.util.find_spec("lightgbm"),
        "needs torch + lightgbm (pip install -e .[test,tsfm]; macOS also brew install libomp)",
    )
    def test_three_models_share_the_same_test_windows(self):
        samples = []
        train_indices = []
        test_indices = []
        for class_index, label in enumerate(("healthy", "bearing")):
            for recording_index in range(3):
                raw = np.full((7, 128), class_index * 2.0 + recording_index * 0.1, dtype=np.float32)
                raw += np.linspace(0, 0.01, 128, dtype=np.float32)
                sample = DatasetSample(
                    features={"signal_level": float(raw.mean()), "signal_spread": float(raw.std())},
                    raw_signal=raw,
                    label=label,
                    recording_id=f"{label}-{recording_index}",
                    operating_frequency=45.0,
                    operating_load="000",
                )
                samples.append(sample)
                index = len(samples) - 1
                if recording_index == 2:
                    test_indices.append(index)
                else:
                    train_indices.append(index)

        evaluations, labels = compare_models(
            samples,
            train_indices,
            test_indices,
            cnn_epochs=1,
            xgb_estimators=5,
            cnn_samples=64,
        )

        self.assertEqual(set(evaluations), {"LightGBM", "XGBoost", "1D-CNN"})
        self.assertEqual(labels, ["healthy", "bearing"])
        for evaluation in evaluations.values():
            self.assertIn("macro_f1", evaluation.metrics)
            self.assertTrue(0.0 <= evaluation.metrics["balanced_accuracy"] <= 1.0)


if __name__ == "__main__":
    unittest.main()