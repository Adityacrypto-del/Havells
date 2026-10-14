# Intelligent Motor Operations — reference implementation

A protection-preserving, agentic condition-monitoring system for an industrial
motor fleet: it detects developing faults, estimates remaining life where the
data supports it, and coordinates maintenance — without ever being allowed to
touch motor protection. This repo is a runnable implementation of the design
in `Intelligent_Motor_Operations_Strategy.pdf` and
`Intelligent_Motor_Operations_AI_Blueprint.pdf`, not just a diagram of it.

```
python main.py
```
trains a small classifier on synthetic bench data, runs one full decision
cycle for a healthy drive, then re-runs it with a simulated drive fault and
asserts that the safety gate forces fallback regardless of what the ML models
say. That assertion passing is the one invariant this whole design exists to
protect.

## Train on the official datasets

Download and extract the official archives yourself; the datasets are large
(UOEMD is about 1.3 GB, and the ESTOGU with-driver archive is about 13 GB).
The loaders read the CSV recordings directly and do not copy or modify the
source data.

- [UOEMD-VAFCVS, Mendeley Data version 2](https://data.mendeley.com/datasets/msxs4vj48g/2): extract the archive under `data/uoemd/`.
- [ESTOGU, Zenodo record 18222578](https://zenodo.org/records/18222578): extract either official dataset archive under `data/estogu/`. Choose the setup with `--setup`.

On macOS, the publisher downloads can be fetched and extracted with:

```sh
mkdir -p data/uoemd data/estogu
curl -L 'https://data.mendeley.com/public-api/zip/msxs4vj48g/download/2' -o /tmp/uoemd-v2.zip
unzip -q /tmp/uoemd-v2.zip -d data/uoemd
curl -L 'https://zenodo.org/records/18222578/files/Without_Driver_Dataset.zip?download=1' -o /tmp/estogu-without-driver.zip
unzip -q /tmp/estogu-without-driver.zip -d data/estogu
```

The optional ESTOGU `With_Driver_Dataset.zip` is about 13 GB; fetch it from
the same Zenodo record only when you need inverter-fed recordings. The
without-driver archive is about 1.2 GB.

```sh
python main.py --dataset estogu --data-dir data/estogu --setup without_driver
```

The ESTOGU run compares **LightGBM** and **XGBoost** on extracted features
against a **1D-CNN** on raw signal windows. All three use the same
recording-level train/test split. The report includes accuracy, balanced
accuracy, macro-F1, and weighted-F1; the selected model is the one with the
highest macro-F1 (balanced accuracy breaks ties). Model files and
`comparison.json` are written to `artifacts/model_comparison/`.

ESTOGU's sampling rate is inferred from its timestamp column; use
`--sample-rate` if that column is unsuitable. By default, up to 8 recordings
per class and 10 one-second windows per recording are used; when `both` is
selected, the file cap is split across driver setups. Use
`--max-files-per-class 0` and `--max-windows-per-file 0` to process all
recordings and complete windows. `--cnn-epochs`, `--cnn-samples`, and
`--xgb-estimators` control training cost. The CNN waveform resampling and
normalization are fitted from the training partition only.

For a full With Driver evaluation, use every recording and every complete
window while holding out the 50 Hz operating condition from training:

```sh
python main.py --dataset estogu --data-dir data/estogu --setup with_driver \
  --full-dataset --holdout-frequency 50 \
  --model-out artifacts/estogu_with_driver_50hz_holdout
```

This may take considerably longer and use more memory than the quick default.
The held-out 50 Hz frequency is tested only; it is not included in training.
To evaluate a different frequency, change `--holdout-frequency`. Each run
should use its own `--model-out` directory to preserve its metrics and models.

UOEMD loading remains available through the loader, but its model training is
owned by the teammate's separate workstream.

The dataset label taxonomies are mapped into the repository's existing fault
classes: ESTOGU bearing/rotor-bar/stator conditions and UOEMD condition codes
are mapped to the corresponding `bearing`, `rotor`, `stator`, `electrical`,
`imbalance`, or `healthy` labels. Dataset evaluation is classification only;
it does not imply run-to-failure RUL supervision.

## Why this is structured the way it is

Most "AI for predictive maintenance" demos are a single model bolted onto a
dashboard. That doesn't survive contact with a safety-relevant environment,
and it doesn't demonstrate the skills an MNC hiring for an industrial-AI or
MLOps role is actually screening for: knowing *when not* to use a bigger
model, being able to defend a design decision with a trade-off, and treating
safety as an architectural property, not a prompt.

So every non-trivial choice below is written down with what was rejected and
why — that's the artifact worth putting in a portfolio or interview, more
than the code itself.

## Pipeline

```
Sensing → Data quality gate → Feature engineering → ML models
   (fault classifier / anomaly detector / RUL) → Safety/policy gate
   → Agent orchestrator + local LLM copilot → CMMS/work order → Audit log
```

The safety gate sits *between* the ML models and anything that could act on
their output. It is hand-written deterministic code (`safety_policy.py`),
never a learned model — that's what makes "AI recommendations can never
override protection" a provable property instead of a hope.

## Files

| File | Role |
|---|---|
| `data_quality.py` | Signal-quality gate (dropout, clipping, noise) — runs before anything else touches a window |
| `feature_engineering.py` | Time/frequency-domain feature extraction (RMS, kurtosis, FFT band energy, current imbalance) |
| `models/fault_classifier.py` | **GBDT (LightGBM)** default + **1D-CNN (PyTorch)** challenger |
| `models/anomaly_detector.py` | **Isolation Forest** baseline + **Autoencoder** challenger, cross-checked for novel faults |
| `models/rul_model.py` | **LSTM/TCN** sequence model — refuses to fabricate RUL hours without run-to-failure data |
| `models/fleet_similarity.py` | **FAISS** nearest-case retrieval + population-stability-index drift detection |
| `safety_policy.py` | Deterministic gatekeeper — the only non-ML file that can block an action |
| `orchestrator.py` | Sequences all agents, assembles the Motor Decision Contract, writes the audit log |
| `llm_copilot.py` | Local llama.cpp call for explanation/work-order drafting only — never diagnosis |
| `main.py` | Runnable end-to-end demo on synthetic signals |
| `dataset_loaders.py` | Streaming CSV loaders for official UOEMD and ESTOGU recordings |

## Model choices, and what was rejected

**Fault classification — LightGBM (default) + 1D-CNN (challenger), not a single model.**
A GBDT on engineered features trains in seconds on CPU, gives feature
importances an engineer can audit ("bearing-band energy went up," not "trust
me"), and needs far less labelled data per class than a deep model. The
1D-CNN is kept as a challenger for the raw-waveform signatures a hand-built
feature set can miss; disagreement *between* the two models is used as an
early drift signal in its own right. Rejected: a Transformer/LLM on raw
signals — wrong tool for numeric time-series classification, and far too
heavy for an edge gateway.

**Anomaly detection — Isolation Forest + Autoencoder, cross-checked.**
Isolation Forest is O(n log n), needs no kernel tuning, and scales cheaply
per motor. The autoencoder catches multivariate structure across channels
that Isolation Forest's axis-aligned splits miss. Both must agree before a
"novel anomaly" verdict is trusted — reducing false alarms from either
model's individual blind spots. Rejected: One-Class SVM as the default — its
near-quadratic training cost doesn't scale the same way across a growing
fleet.

**RUL — LSTM/TCN, with a hard-coded honesty constraint.**
RUL is a trend-extrapolation problem, not single-window classification, so it
needs a model with memory of recent trajectory — which is why it's not just
another GBDT call. More importantly: neither reference dataset (UOEMD,
ESTOGU) contains true run-to-failure trajectories, so `rul_model.py` refuses
in code — not just in a docstring — to output a fabricated "hours remaining"
number when that data isn't present, falling back to a transparent
severity/confidence/trend priority score instead.

**Fleet similarity — FAISS, not a hosted vector DB.**
The fleet store is thousands to low-millions of feature vectors, not
web-scale — an in-process flat/IVF index gives exact-enough neighbours at
millisecond latency with zero external dependency, preserving the
OT-isolation requirement the source blueprint calls out explicitly.

**Local LLM copilot — Gemma/Phi/Qwen via llama.cpp, and only for explanation.**
Small quantized models running on an edge gateway keep plant data from ever
leaving the OT boundary and keep the explanation layer available even if the
plant's uplink is down. The model only ever receives an already-computed,
already-safety-gated decision object — it cannot see raw sensor data and its
output never feeds back into a numeric field. This is enforced by the
function signature in `llm_copilot.py`, not by a prompt instruction.

## What would make this a real pilot, not a prototype

- Swap `main.py`'s synthetic signal generator for the UOEMD / ESTOGU datasets
  (loaders are the only missing piece — `feature_engineering.py` already
  expects their channel layout).
- Replace read-only OT stubs (`relay_ok`, `drive_fault`, `comms_ok`,
  `within_oem_limits`) with real SCADA/relay/drive adapters.
- Add motor-level (not window-level) train/test splits to avoid leakage
  across recordings from the same motor.
- Wire `models/fleet_similarity.py`'s PSI check into a scheduled drift job
  and alert on it, not just compute it on demand.
- Get the `safety_policy.py` rule set signed off by a protection engineer —
  it's deliberately small and dependency-free so that review is tractable.
