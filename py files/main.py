"""
End-to-end demo: synthetic multi-channel motor signals -> full pipeline ->
Motor Decision Contract. Run with: python main.py

This is intentionally self-contained (no external dataset download needed)
so the architecture can be verified to actually run before wiring in
UOEMD/ESTOGU for real training. Swap `make_synthetic_channels()` for a
dataset loader when moving to real bench validation (M2 gate).
"""
import sys
from pathlib import Path

# The repo keeps shared packages (models/, database/, dataset_loaders.py) at the root
# and the pipeline scripts in "py files/". Make both importable however this is run.
_HERE = Path(__file__).resolve().parent
for _p in (_HERE.parent, _HERE):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import argparse
import json
import numpy as np
from pathlib import Path
from sklearn.metrics import classification_report
from models.fault_classifier import GradientBoostedFaultClassifier, FAULT_CLASSES
from models.model_comparison import compare_models
from feature_engineering import extract_feature_vector
from orchestrator import MotorOpsOrchestrator
from dataset_loaders import DatasetSample, load_estogu, load_uoemd

RNG = np.random.default_rng(7)
FS = 20_000
N = 4000


def make_synthetic_channels(fault: str) -> dict:
    t = np.arange(N) / FS
    base = np.sin(2 * np.pi * 50 * t)  # line frequency
    vib = 0.05 * RNG.standard_normal(N)
    current = 0.02 * RNG.standard_normal(N)

    if fault == "bearing":
        vib += 0.4 * np.sin(2 * np.pi * 100 * t)  # elevated defect-band energy
    elif fault == "electrical":
        current += 0.3 * np.sin(2 * np.pi * 150 * t)  # harmonic distortion
    elif fault == "imbalance":
        vib += 0.25 * np.sin(2 * np.pi * 50 * t)

    return {
        "vibration_x": vib,
        "current_a": base * 5 + current,
        "current_b": base * 5 + 0.02 * RNG.standard_normal(N) + (0.3 if fault == "imbalance" else 0),
        "current_c": base * 5 + 0.02 * RNG.standard_normal(N),
        "temperature": 40 + 2 * RNG.standard_normal(1)[0] * np.ones(N),
    }


def build_training_set(n_per_class: int = 60):
    X, y = [], []
    for label in FAULT_CLASSES:
        for _ in range(n_per_class):
            ch = make_synthetic_channels("healthy" if label == "healthy" else label)
            X.append(extract_feature_vector(ch, FS))
            y.append(label)
    return X, y


def _recording_split(samples: list[DatasetSample], test_fraction: float, seed: int = 7):
    if not 0 < test_fraction < 1:
        raise ValueError("test_fraction must be between 0 and 1")
    recording_labels: dict[str, str] = {}
    for sample in samples:
        recording_labels[sample.recording_id] = sample.label

    random = np.random.default_rng(seed)
    test_recordings = set()
    for label in sorted(set(recording_labels.values())):
        recordings = sorted(
            recording for recording, recording_label in recording_labels.items()
            if recording_label == label
        )
        if len(recordings) < 2:
            raise ValueError(
                f"Need at least two separate recordings for class {label!r} "
                "to evaluate without recording leakage. Increase --max-files-per-class."
            )
        random.shuffle(recordings)
        test_count = min(len(recordings) - 1, max(1, round(len(recordings) * test_fraction)))
        test_recordings.update(recordings[:test_count])

    train_indices = [
        index for index, sample in enumerate(samples)
        if sample.recording_id not in test_recordings
    ]
    test_indices = [
        index for index, sample in enumerate(samples)
        if sample.recording_id in test_recordings
    ]
    return train_indices, test_indices


def _frequency_split(samples: list[DatasetSample], heldout_frequency: float):
    missing = [sample.recording_id for sample in samples if sample.operating_frequency is None]
    if missing:
        raise ValueError("Frequency-held-out evaluation requires frequency in ESTOGU filenames")
    test_indices = [
        index for index, sample in enumerate(samples)
        if np.isclose(sample.operating_frequency, heldout_frequency)
    ]
    train_indices = [
        index for index, sample in enumerate(samples)
        if not np.isclose(sample.operating_frequency, heldout_frequency)
    ]
    if not test_indices:
        available = sorted({sample.operating_frequency for sample in samples})
        raise ValueError(
            f"No windows found at held-out frequency {heldout_frequency:g} Hz. "
            f"Available frequencies: {available}"
        )
    if not train_indices:
        raise ValueError("Frequency holdout left no training windows")
    train_classes = {samples[index].label for index in train_indices}
    test_classes = {samples[index].label for index in test_indices}
    if test_classes - train_classes:
        raise ValueError("Held-out frequency contains classes absent from training")
    return train_indices, test_indices


def train_on_official_dataset(args: argparse.Namespace) -> None:
    if args.full_dataset:
        args.max_files_per_class = 0
        args.max_windows_per_file = 0
        if args.holdout_frequency is None:
            args.holdout_frequency = 50.0

    if args.dataset == "uoemd":
        samples = list(load_uoemd(
            args.data_dir,
            window_seconds=args.window_seconds,
            max_files_per_class=args.max_files_per_class,
            max_windows_per_file=args.max_windows_per_file,
        ))
    else:
        samples = list(load_estogu(
            args.data_dir,
            setup=args.setup,
            window_seconds=args.window_seconds,
            max_files_per_class=args.max_files_per_class,
            max_windows_per_file=args.max_windows_per_file,
            sample_rate=args.sample_rate,
            raw_window_samples=args.cnn_samples,
        ))
    if not samples:
        raise ValueError("No complete signal windows were loaded from the selected dataset")

    if args.dataset == "estogu" and args.holdout_frequency is not None:
        train_indices, test_indices = _frequency_split(samples, args.holdout_frequency)
    else:
        train_indices, test_indices = _recording_split(samples, args.test_fraction)
    if args.dataset == "estogu":
        evaluations, labels = compare_models(
            samples,
            train_indices,
            test_indices,
            cnn_epochs=args.cnn_epochs,
            xgb_estimators=args.xgb_estimators,
            cnn_samples=args.cnn_samples,
        )
        print(f"Dataset: ESTOGU ({args.data_dir}), setup={args.setup}")
        if args.holdout_frequency is not None:
            print(f"Evaluation: held-out frequency {args.holdout_frequency:g} Hz")
            train_frequencies = sorted({samples[index].operating_frequency for index in train_indices})
            test_frequencies = sorted({samples[index].operating_frequency for index in test_indices})
            print(f"Training frequencies: {train_frequencies}")
            print(f"Test frequencies: {test_frequencies}")
        print(f"Loaded {len(samples)} windows from {len(set(s.recording_id for s in samples))} recordings")
        print(f"Training windows: {len(train_indices)}; held-out windows: {len(test_indices)}")
        print(f"Classes: {', '.join(labels)}")
        print("\nModel comparison (all evaluated on the same held-out recordings)")
        print(f"{'Model':<12} {'Accuracy':>10} {'Balanced Acc.':>15} {'Macro F1':>10} {'Weighted F1':>13}")
        for name, evaluation in sorted(
            evaluations.items(), key=lambda item: item[1].metrics["macro_f1"], reverse=True
        ):
            metrics = evaluation.metrics
            print(
                f"{name:<12} {metrics['accuracy']:>10.3f} "
                f"{metrics['balanced_accuracy']:>15.3f} "
                f"{metrics['macro_f1']:>10.3f} {metrics['weighted_f1']:>13.3f}"
            )

        best_name, best_evaluation = max(
            evaluations.items(),
            key=lambda item: (item[1].metrics["macro_f1"], item[1].metrics["balanced_accuracy"]),
        )
        print(f"\nBest model by macro F1: {best_name}")
        if args.model_out:
            _save_comparison(evaluations, best_name, labels, args.model_out)
            print(f"Saved model artifacts and winner manifest under: {args.model_out}")
        return

    X_train = [samples[index].features for index in train_indices]
    y_train = [samples[index].label for index in train_indices]
    X_test = [samples[index].features for index in test_indices]
    y_test = [samples[index].label for index in test_indices]

    classifier = GradientBoostedFaultClassifier().fit(X_train, y_train)
    y_pred = []
    for features in X_test:
        probabilities = classifier.predict_proba([features])
        y_pred.append(max(probabilities, key=probabilities.get))
    print(f"Dataset: {args.dataset} ({args.data_dir})")
    print(f"Loaded {len(samples)} windows from {len(set(s.recording_id for s in samples))} recordings")
    print(f"Training windows: {len(train_indices)}; held-out windows: {len(test_indices)}")
    print(f"Training classes: {', '.join(classifier.class_labels_)}")
    print(classification_report(y_test, y_pred, zero_division=0))

    if args.model_out:
        import joblib

        args.model_out.mkdir(parents=True, exist_ok=True)
        model_path = args.model_out / "uoemd_lightgbm.joblib"
        joblib.dump(classifier, model_path)
        print(f"Saved model: {model_path}")


def _save_comparison(evaluations, best_name: str, labels: list[str], output_dir: Path) -> None:
    import json
    import joblib
    import torch

    output_dir.mkdir(parents=True, exist_ok=True)
    filenames = {
        "LightGBM": "lightgbm.joblib",
        "XGBoost": "xgboost.joblib",
        "1D-CNN": "1d_cnn.pt",
    }
    for name, evaluation in evaluations.items():
        model_path = output_dir / filenames[name]
        if name == "1D-CNN":
            checkpoint = {
                "state_dict": evaluation.model["network"].state_dict(),
                "class_labels": evaluation.model["class_labels"],
                "channel_mean": evaluation.model["channel_mean"],
                "channel_std": evaluation.model["channel_std"],
                "target_samples": evaluation.model["target_samples"],
            }
            torch.save(checkpoint, model_path)
        else:
            joblib.dump(evaluation.model, model_path)

    manifest = {
        "selected_model": best_name,
        "selected_artifact": filenames[best_name],
        "selection_metric": "macro_f1",
        "labels": labels,
        "metrics": {name: evaluation.metrics for name, evaluation in evaluations.items()},
    }
    (output_dir / "comparison.json").write_text(json.dumps(manifest, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description="Train and run the motor fault classifier")
    parser.add_argument("--dataset", choices=("synthetic", "uoemd", "estogu"), default="synthetic")
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--setup", choices=("both", "with_driver", "without_driver"), default="both")
    parser.add_argument("--window-seconds", type=float, default=1.0)
    parser.add_argument("--max-files-per-class", type=int, default=8,
                        help="Use 0 to process every matching recording")
    parser.add_argument("--max-windows-per-file", type=int, default=10,
                        help="Use 0 to process every complete window in each selected recording")
    parser.add_argument("--sample-rate", type=float,
                        help="Override ESTOGU timestamp-based rate inference")
    parser.add_argument("--test-fraction", type=float, default=0.2)
    parser.add_argument("--full-dataset", action="store_true",
                        help="Use every selected recording and every complete window; ESTOGU defaults to holding out 50 Hz")
    parser.add_argument("--holdout-frequency", type=float,
                        help="For ESTOGU, test on this frequency and train on all other frequencies")
    parser.add_argument("--cnn-epochs", type=int, default=10)
    parser.add_argument("--cnn-samples", type=int, default=8192,
                        help="Resampled waveform length per channel for the 1D-CNN")
    parser.add_argument("--xgb-estimators", type=int, default=300)
    parser.add_argument("--model-out", type=Path, default=Path("artifacts/model_comparison"),
                        help="Output directory for fitted models and comparison.json")
    args = parser.parse_args()

    if args.dataset != "synthetic":
        if args.data_dir is None:
            args.data_dir = Path("data") / args.dataset
        try:
            train_on_official_dataset(args)
        except (FileNotFoundError, ValueError) as error:
            parser.error(str(error))
        return

    print("Training GBDT fault classifier on synthetic bench data...")
    X_train, y_train = build_training_set()
    clf = GradientBoostedFaultClassifier().fit(X_train, y_train)

    orchestrator = MotorOpsOrchestrator(fault_classifier=clf, sample_rate=FS)

    print("\nRunning a protection-preserving decision cycle for a motor showing bearing wear...\n")
    channels = make_synthetic_channels("bearing")
    contract = orchestrator.run_cycle(
        motor_id="MTR-021",
        channels=channels,
        relay_ok=True,
        drive_fault=False,
        comms_ok=True,
        within_oem_limits=True,
        engineer_permission=True,
    )
    print(json.dumps(contract.to_dict(), indent=2, default=str))

    print("\nSame motor, but the drive is reporting a fault -> safety gate must force fallback:\n")
    contract2 = orchestrator.run_cycle(
        motor_id="MTR-021",
        channels=channels,
        relay_ok=True,
        drive_fault=True,
        comms_ok=True,
        within_oem_limits=True,
    )
    print(json.dumps(contract2.to_dict(), indent=2, default=str))
    assert contract2.action == "fallback_protection" and not contract2.allowed
    print("\nSafety invariant held: protection is authoritative regardless of the ML diagnosis.")


if __name__ == "__main__":
    main()
