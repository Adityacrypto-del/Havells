"""
End-to-end demo: synthetic multi-channel motor signals -> full pipeline ->
Motor Decision Contract. Run with: python main.py

This is intentionally self-contained (no external dataset download needed)
so the architecture can be verified to actually run before wiring in
UOEMD/ESTOGU for real training. Swap `make_synthetic_channels()` for a
dataset loader when moving to real bench validation (M2 gate).
"""
import json
import numpy as np
from models.fault_classifier import GradientBoostedFaultClassifier, FAULT_CLASSES
from feature_engineering import extract_feature_vector
from orchestrator import MotorOpsOrchestrator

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


def main():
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
