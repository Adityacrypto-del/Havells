"""Fair, recording-held-out comparison of ESTOGU fault classifiers."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
from scipy.signal import resample
from sklearn.metrics import (
    accuracy_score,
    balanced_accuracy_score,
    classification_report,
    f1_score,
)
from sklearn.utils.class_weight import compute_sample_weight

from dataset_loaders import DatasetSample
from models.fault_classifier import FAULT_CLASSES, GradientBoostedFaultClassifier


@dataclass
class ModelEvaluation:
    model: Any
    metrics: dict[str, float]
    report: dict


def compare_models(
    samples: list[DatasetSample],
    train_indices: list[int],
    test_indices: list[int],
    cnn_epochs: int = 10,
    xgb_estimators: int = 300,
    cnn_samples: int = 8192,
    random_state: int = 7,
) -> tuple[dict[str, ModelEvaluation], list[str]]:
    """Fit all three models on one split and return comparable test metrics."""
    if not train_indices or not test_indices:
        raise ValueError("Both training and test partitions must contain windows")
    if cnn_epochs < 1 or cnn_samples < 32 or xgb_estimators < 1:
        raise ValueError("CNN epochs, CNN samples, and XGBoost estimators must be positive")

    train_samples = [samples[index] for index in train_indices]
    test_samples = [samples[index] for index in test_indices]
    y_train = [sample.label for sample in train_samples]
    y_test = [sample.label for sample in test_samples]
    labels = sorted(set(y_train), key=FAULT_CLASSES.index)
    if set(y_test) - set(labels):
        raise ValueError("Test partition contains a class absent from training")
    if len(labels) < 2:
        raise ValueError("At least two fault classes are required for model comparison")

    feature_names = sorted(train_samples[0].features)
    X_train = np.asarray([
        [sample.features.get(name, 0.0) for name in feature_names]
        for sample in train_samples
    ], dtype=np.float32)
    X_test = np.asarray([
        [sample.features.get(name, 0.0) for name in feature_names]
        for sample in test_samples
    ], dtype=np.float32)
    X_train = np.nan_to_num(X_train, nan=0.0, posinf=0.0, neginf=0.0)
    X_test = np.nan_to_num(X_test, nan=0.0, posinf=0.0, neginf=0.0)
    sample_weights = compute_sample_weight("balanced", y_train)

    lightgbm = GradientBoostedFaultClassifier().fit(
        [dict(zip(feature_names, row)) for row in X_train], y_train
    )
    lightgbm_predictions = [
        max(probabilities := lightgbm.predict_proba([dict(zip(feature_names, row))]),
            key=probabilities.get)
        for row in X_test
    ]

    from xgboost import XGBClassifier

    label_to_index = {label: index for index, label in enumerate(labels)}
    index_to_label = {index: label for label, index in label_to_index.items()}
    xgboost = XGBClassifier(
        n_estimators=xgb_estimators,
        max_depth=6,
        learning_rate=0.05,
        objective="multi:softprob",
        num_class=len(labels),
        eval_metric="mlogloss",
        tree_method="hist",
        n_jobs=1,
        random_state=random_state,
        verbosity=0,
    )
    xgboost.fit(
        X_train,
        np.asarray([label_to_index[label] for label in y_train]),
        sample_weight=sample_weights,
    )
    xgb_indices = xgboost.predict_proba(X_test).argmax(axis=1)
    xgboost_predictions = [index_to_label[index] for index in xgb_indices]

    cnn, cnn_predictions = _fit_raw_cnn(
        train_samples,
        test_samples,
        labels,
        epochs=cnn_epochs,
        target_samples=cnn_samples,
        random_state=random_state,
    )

    evaluations = {
        "LightGBM": _evaluate(lightgbm, y_test, lightgbm_predictions, labels),
        "XGBoost": _evaluate(xgboost, y_test, xgboost_predictions, labels),
        "1D-CNN": _evaluate(cnn, y_test, cnn_predictions, labels),
    }
    return evaluations, labels


def _evaluate(model: Any, actual: list[str], predicted: list[str], labels: list[str]):
    return ModelEvaluation(
        model=model,
        metrics={
            "accuracy": float(accuracy_score(actual, predicted)),
            "balanced_accuracy": float(balanced_accuracy_score(actual, predicted)),
            "macro_f1": float(f1_score(actual, predicted, labels=labels, average="macro", zero_division=0)),
            "weighted_f1": float(f1_score(actual, predicted, labels=labels, average="weighted", zero_division=0)),
        },
        report=classification_report(
            actual, predicted, labels=labels, output_dict=True, zero_division=0
        ),
    )


def _fit_raw_cnn(train_samples, test_samples, labels, epochs, target_samples, random_state):
    import torch
    import torch.nn as nn
    from torch.utils.data import DataLoader, TensorDataset
    from models.raw_signal_cnn import RawSignalCNN

    torch.set_num_threads(1)
    torch.manual_seed(random_state)
    train_raw = _resample_raw(train_samples, target_samples)
    test_raw = _resample_raw(test_samples, target_samples)
    if train_raw.shape[1] != test_raw.shape[1]:
        raise ValueError("Training and test raw windows have different channel counts")

    channel_mean = train_raw.mean(axis=(0, 2), keepdims=True)
    channel_std = train_raw.std(axis=(0, 2), keepdims=True)
    channel_std[channel_std < 1e-8] = 1.0
    train_raw = (train_raw - channel_mean) / channel_std
    test_raw = (test_raw - channel_mean) / channel_std

    class_to_index = {label: index for index, label in enumerate(labels)}
    y_train = np.asarray([class_to_index[sample.label] for sample in train_samples])
    y_test = np.asarray([class_to_index[sample.label] for sample in test_samples])
    X_train_tensor = torch.from_numpy(train_raw.astype(np.float32))
    y_train_tensor = torch.from_numpy(y_train.astype(np.int64))
    X_test_tensor = torch.from_numpy(test_raw.astype(np.float32))

    class_counts = np.bincount(y_train, minlength=len(labels))
    class_weights = torch.tensor(
        len(y_train) / (len(labels) * class_counts), dtype=torch.float32
    )

    model = RawSignalCNN(train_raw.shape[1], len(labels))
    loader = DataLoader(
        TensorDataset(X_train_tensor, y_train_tensor),
        batch_size=min(32, len(y_train)),
        shuffle=True,
        generator=torch.Generator().manual_seed(random_state),
    )
    optimizer = torch.optim.Adam(model.parameters(), lr=1e-3)
    loss_function = nn.CrossEntropyLoss(weight=class_weights)
    model.train()
    for _ in range(epochs):
        for batch_signals, batch_labels in loader:
            optimizer.zero_grad()
            loss = loss_function(model(batch_signals), batch_labels)
            loss.backward()
            optimizer.step()

    model.eval()
    with torch.no_grad():
        predictions = model(X_test_tensor).argmax(dim=1).numpy()
    return {
        "network": model,
        "class_labels": labels,
        "channel_mean": channel_mean.reshape(-1).tolist(),
        "channel_std": channel_std.reshape(-1).tolist(),
        "target_samples": target_samples,
    }, [labels[index] for index in predictions]


def _resample_raw(samples, target_samples):
    windows = [np.asarray(sample.raw_signal, dtype=np.float32) for sample in samples]
    channel_counts = {window.shape[0] for window in windows}
    if len(channel_counts) != 1:
        raise ValueError("Raw signal windows must have the same number of channels")
    return np.stack([
        resample(window, target_samples, axis=-1).astype(np.float32)
        for window in windows
    ])