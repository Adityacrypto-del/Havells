# Monitoring data pipeline + ML (Isolation Forest, XGBoost, TSFM challenger)

> **Synthetic data only.** Every number below comes from the physics-informed simulator in
> `havells_monitor/synthetic_data` with **assumed** motor parameters (not verified Havells
> specifications). The models are trained and tested on synthetic recordings. That proves the
> software pipeline works; it is **not** evidence of diagnostic accuracy on a real Havells motor.

```
continuous simulator (havells_monitor.synthetic_data.realtime_simulator, 2 motors)
  -> POST /api/v1/telemetry/batch   raw 3.2 kHz vibration X/Y/Z + phase current, 100 Hz controller signals
  -> StreamProcessor                per-(motor, run) buffers, de-dup, re-order, late/closed-run handling, batch gaps
  -> 1 s windows (0.5 s hop)        same slicing code offline and online
  -> WindowQualityAssessor          valid / degraded / invalid + per-sensor state + per-model suitability
  -> extract_window_features        versioned feature set fx-2.0.0 (101 model inputs)
  -> Isolation Forest               anomaly score (higher = more abnormal), per-condition normalisation
  -> XGBoost                        6-class motor condition, calibrated, uncertainty + TreeSHAP evidence
  -> TSFM challenger (optional)     frozen pretrained vibration encoder + trained head, every 4th window
  -> SQLite (pipeline_windows | predictions | window_ground_truth) + SSE /api/v1/predictions/stream
  -> website Simulator page (#/simulator) via /api/v1 proxy
```

## 1. Install

```bash
python -m venv .venv
.venv\Scripts\python -m pip install -e .[test]          # includes scikit-learn, xgboost, scipy
.venv\Scripts\python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
cd website && npm install
```

## 2. Dataset: generate or locate

The models are trained on **`datasets/synthetic_v2`**: 450 recordings, 15 simulated motors, 10 scenarios,
15–60 s each. To regenerate it:

```bash
.venv\Scripts\python -m havells_monitor.synthetic_data.dataset_generator --config config/dataset.yaml
```

`datasets/synthetic_v1` is left unchanged; the website's `data/mixer/mixer.db` was imported from it. **Why v2?**
Running the live simulator against v1-trained models exposed a dataset shortcut:

* In v1, only overheating recordings started with a warm motor, and they were the longest recordings.
* XGBoost learned "warm ⇒ overheating" and used `run_time_s` as a class hint.
* Live, a persistent motor warms up over many healthy sessions. Healthy windows were then called overheating:
  live macro-F1 0.67 against 0.92 offline.

v2 gives every scenario the same duration range and an overlapping start-temperature range. `ml.train` now runs
a **shortcut probe**: XGBoost on temperature + run time only. It scores macro-F1 0.30 on v2, close to chance for
six classes, so these features no longer reveal the class.

## 3. Validate the dataset

```bash
.venv\Scripts\python -m havells_monitor.pipeline.loader datasets/synthetic_v2
```

The validator checks required files and columns, numeric dtypes, strictly increasing run-clock timestamps per
stream (fast and slow separately), unit agreement with the contract, and that no motor is in two splits.
A corrupt recording is reported and skipped; it does not stop the run. Timestamp-gap warnings are expected:
they come from the sensor-fault scenarios.

## 4. Build the window table (Module 1, offline path)

```bash
.venv\Scripts\python -m havells_monitor.pipeline.build_dataset      # about 18 min on 8 cores
```

This writes `artifacts/features/windows_fx2_v2.parquet`: 32,768 one-second windows with features (`f__*`), quality
(`dq_*`, `suit_*`), metadata, and `label_*` truth taken from the scenario plan. Labels never come from signal values.

## 5. Train + evaluate Isolation Forest and XGBoost (Module 2)

```bash
.venv\Scripts\python -m havells_monitor.ml.train          # about 25 min incl. noise-robustness + shortcut probe
```

The full report is `reports/ml/training_report.json`. Artifacts go to `artifacts/models/<kind>/<version>/`, with
`artifacts/models/registry.json` recording the current versions.

## 6. TSFM pretrained encoder (Module 3)

* Source: <https://github.com/minseokChae1811/TSFM>. Checked on 2026-10-15:
  * `tsfm_ms_traced.pt`: 14,790,083 bytes, sha256 `142daa0b105c…`
  * `tsfm_ss_traced.pt`: 11,440,654 bytes
  * Both are self-contained TorchScript files.
  * Input `(B, 1, 224, 224)` float32 STFT magnitude; output a 192-dim embedding.
  * Requires `torch>=2.0`.
* **Licence: CC BY-NC 4.0, non-commercial.** It is fine for this research demo. Any commercial (Havells product) use
  needs a licence from the authors. The checkpoints are git-ignored and must be downloaded, not redistributed.
* Download them into `third_party/tsfm/`:

  ```bash
  curl -L https://github.com/minseokChae1811/TSFM/raw/main/tsfm_ms_traced.pt -o third_party/tsfm/tsfm_ms_traced.pt
  curl -L https://github.com/minseokChae1811/TSFM/raw/main/tsfm_ss_traced.pt -o third_party/tsfm/tsfm_ss_traced.pt
  ```

* **Verified as pretrained, not random weights.** Using the authors' own CWRU sample spectrograms, a logistic
  probe on frozen embeddings scores 100% leave-one-load-out accuracy, matching their README.
* **Preprocessing caveat.** The authors do not publish their STFT parameters. Ours reproduce what the sample data
  shows: 224×224, time × frequency, log magnitude with an 80 dB floor, and per-image min-max to [0, 1]. It is a
  documented approximation.
* Train the head and run the comparison:

  ```bash
  .venv\Scripts\python -m havells_monitor.pretrained.experiment
  ```

  Results go to `reports/model_comparison/comparison.md` and `comparison.json`. The head is saved as `artifacts/models/tsfm_head/`.

## 7. Run the live system

Run each in its own terminal:

```bash
.venv\Scripts\python -m havells_monitor.backend             # :8020  simulators (MOTOR_001, MOTOR_002) + pipeline + models
cd website && npm run server                               # :8787  existing website API (+ /api/v1 pass-through)
cd website && npm run dev                                  # :5173  website
```

Open <http://localhost:5173/#/simulator>. The Simulator page now shows the **live** motor:

* readings, raw waveform, Loop 1 trips and root-cause evidence;
* the window's data-quality state, Isolation Forest score, and XGBoost class with its top features.

The scenario buttons drive the backend simulator: Normal → `healthy`, Jar jam → `jar_jam`,
Blocked ventilation → `overheating`, Bearing wear → `bearing_degradation`. The MOTOR_001 / MOTOR_002 chips switch motors.

To run the simulator as a separate device process (HTTP, with spooling while the backend is down):

```bash
.venv\Scripts\python -m havells_monitor.backend --no-simulator
.venv\Scripts\python -m havells_monitor.synthetic_data.realtime_simulator
```

## 8. API (Python backend, also reachable at :5173/api/v1 and :8787/api/v1)

| Endpoint | Purpose |
|---|---|
| `POST /api/v1/telemetry/batch` | Raw telemetry ingestion (contract `pipeline/contract.py`, schema 1.0.0). Returns an acknowledgement with accepted, duplicate and late counts and flags. |
| `GET /api/v1/motors/{id}/latest` | Latest readings, simulator state, waveform tail, window quality, prediction, and ground truth (separate key). |
| `GET /api/v1/motors/{id}/history?limit=&run_id=` | Stored predictions. |
| `GET /api/v1/predictions/stream[?motor_id=]` | Server-sent events, one per processed window. |
| `GET /api/v1/models/status` | Loaded model versions, stream statistics and buffered runs. |
| `POST /api/v1/replay {run_id, speed}` | Replay a saved dataset recording through the same ingestion path. |
| `GET /api/v1/health` | Readiness: pipeline ready only when both IF and XGBoost are loaded. |

The existing simulator-control endpoints (`/api/v1/simulator/*`) take an optional `?motor_id=`.

## 9. Tests

```bash
.venv\Scripts\python -m pytest tests -p no:cacheprovider
```

| Test file | Covers |
|---|---|
| `test_pipeline_module1.py` | Contract validation, missing channel, wrong types, stuck, clipping, spikes, gaps, duplicates, out-of-order, incomplete windows, two motors at once, sinusoid → FFT, unsupported-frequency NaN, offline == online features, corrupt-file reporting. |
| `test_ml_module2.py` | Artifact loading, missing artifacts → explicit "unavailable", output schema, feature-order independence, invalid-feature rejection, label mapping, IF score direction, fast scorer == scikit-learn, low confidence → "uncertain", out-of-distribution, no prediction for a stopped motor, motor-level split integrity, reproducible training, latency, continuous multi-window processing. |
| `test_pipeline_backend.py` | Two live motors → predictions, telemetry endpoint validation, replay. |
| Earlier files | Generator, simulator, safety rules, data quality, ingestion API. |

## 10. Design decisions and limitations

* **Split.** Motor-level split from the generator: 9 train, 3 validation and 3 test motors. It is frozen as
  `artifacts/splits/split_manifest.json` (`split-05224efa778e`) and assigned before windowing. Preprocessing,
  thresholds, hyperparameters and calibration use the training or validation split only.
* **Classes.** The six motor conditions from the generator labels. Sensor-fault windows (1,072) are evaluated as data
  quality, never as motor classes. Windows with the motor off, tripped or coasting (5,573) are excluded and not
  inferred at runtime; Loop 1 owns that situation.
* **Not features.** Motor, run and scenario IDs, seeds, and the simulator's `load_level` (not observable; it would
  reveal the overload class).
* **Unsupported features.** Rotation features are NaN when k × rotation frequency ≥ 0.9 × Nyquist (e.g. blade pass at
  22,000 rpm, since 4 × 367 Hz exceeds 0.9 × 1600 Hz).
* **Degraded data policy.** Isolation Forest and XGBoost run with a `degraded_input` flag. TSFM is skipped when its
  vibration inputs are degraded. Invalid windows (a required sensor FAILED, or completeness < 60%) are never sent to a model.
* **Isolation Forest tuning.** Features are normalised against healthy baselines per (jar mode, speed setting). A
  compact 20-feature set was **chosen on validation data** (synthetic_v1 validation: ROC-AUC 0.90 vs 0.66–0.80 for
  the alternatives). The test split was not used for the choice.
* **Uncertain results.** XGBoost returns `uncertain` when:
  * max probability < 0.60, or
  * the margin between the top two classes < 0.15, or
  * more than 3 features lie far outside the training range.
  Explanations are XGBoost TreeSHAP values from the actual model and input.
* **Not implemented in this phase.** Agents, RAG, LLM, tickets, motor control, MQTT, WebSocket push (SSE is used),
  and automatic retraining.
* **Synthetic ease.** Even after the v2 fix, the simulator separates some classes more cleanly than real data will.
  Imbalance is a clean 1× sinusoid and jam is a clean stall. Expect lower accuracy on real motors, and recalibrate
  thresholds there.

## 11. Results (synthetic test motors MOTOR_002, MOTOR_004, MOTOR_011)

All figures are from `reports/ml/training_report.json` and `reports/model_comparison/comparison.json`
(dataset `synthetic_v2`, split `split-05224efa778e`, feature version `fx-2.0.0`). Every motor in the test split is
unseen in training.

**Classifier windows.** 32,768 windows in total → 26,123 kept for the classifier
(train 19,469 / validation 6,732 / test 6,567 windows across all windows). Excluded:
1,072 sensor-fault windows and 5,573 motor-not-running windows.

### XGBoost: deployed classifier (test windows, n = 5,360)

Overall: macro-F1 **0.879** · balanced accuracy **0.886** · accuracy 0.862 · weighted F1 0.863.

| Class | Precision | Recall | F1 | Support |
|---|---|---|---|---|
| normal | 0.90 | 0.86 | 0.88 | 2,564 |
| overload | 0.80 | 0.94 | 0.87 | 676 |
| imbalance | 1.00 | 0.99 | 0.99 | 693 |
| overheating | 0.63 | 0.65 | 0.64 | 698 |
| jar_jam | 1.00 | 1.00 | 1.00 | 7 (very few windows: the reflex trip stops the motor within ~0.3 s) |
| bearing_degradation | 0.91 | 0.88 | 0.89 | 722 |

* **Calibration.** Temperature scaling (T = 0.97) fitted on validation. Test ECE 0.022, Brier 0.198.
* **Uncertainty policy.** 9.8% of test windows return `uncertain`. Accuracy is 0.909 on the rest and 0.43 on the
  uncertain ones, so the flag is doing its job.
* **Breakdowns.**
  * Accuracy by test motor: 0.90 / 0.88 / 0.81.
  * Macro-F1 by jar mode: 0.81–0.90.
  * Macro-F1 by load: light 0.72, medium 0.90, heavy 0.86.
  * Accuracy by severity: low 0.66, medium 0.92, high 0.95.
* **Noise robustness.** Extra sensor noise is added to raw test waveforms, without retraining:
  * none: macro-F1 0.876
  * moderate (0.05 g vibration, 0.1 A current): 0.747
  * high (0.15 g, 0.3 A): 0.558

  The model depends heavily on the simulator's clean noise floor. It needs real-sensor noise data before
  being trusted.
* **Latency.** About 5 ms per window for the model alone (CPU); feature extraction is about 60 ms per window.
* **Shortcut probe.** Temperature + run-time features alone reach macro-F1 0.30, so there is no warning.
* **Strongest features (gain).** `iph_peak_a`, `rpm_deviation_frac`, `vib_x_spec_centroid_hz`,
  `vib_y_band1_energy`, `vib_x_spec_energy`, `vib_1x_g`.

### Isolation Forest: anomaly detector (valid, running test windows)

Threshold = 98th percentile of healthy **validation** scores, set per jar mode.

**Overall.** False-positive rate on healthy windows **1.2%** · recall 0.42 · precision 0.97 · F1 0.59 · ROC-AUC 0.82 · PR-AUC 0.85.

**Window recall by class.**

| imbalance | jar_jam | bearing | overload | overheating |
|---|---|---|---|---|
| 0.87 | 0.86 | 0.49 | 0.30 | 0.01 |

Overheating is a slow trend, so a per-window detector rarely sees it; the XGBoost class and the Loop 1 temperature
rules cover it.

**Detection delay in replayed test recordings** (median from fault onset; detected / missed runs).

| Fault | Median delay | Detected | Missed |
|---|---|---|---|
| jam | 0.3 s | 9 | 0 |
| imbalance | 1.2 s | 14 | 0 |
| overload | 1.8 s | 10 | 4 |
| bearing | 9.0 s | 10 | 0 |
| overheating | 32.5 s | 6 | 3 |

The FPR is per one-second window of synthetic data. It is **not** converted into real-world false alarms per month.

### TSFM vs XGBoost: same 2,675 test windows (1 s, non-overlapping)

| Experiment | Inputs | Macro-F1 | Balanced acc. | p50 latency / window (CPU) | Size |
|---|---|---|---|---|---|
| A XGBoost | all sensors, engineered | **0.877** | **0.883** | 59 ms features + 3.5 ms model | 1.3 MB |
| A' XGBoost | vibration only, engineered | 0.726 | 0.781 | (same order) | ~1 MB |
| B TSFM (frozen) + logistic regression | vibration X/Y spectrograms | 0.655 | 0.761 | 141 ms | 14.8 MB + head |
| C XGBoost on TSFM embeddings | vibration X/Y spectrograms | 0.633 | 0.627 | > B | 14.8 MB + model |

* **Decision.** **Keep XGBoost deployed.** TSFM runs as an optional parallel challenger on every 4th window and can
  never block XGBoost.
* **Like-for-like comparison.** Even with vibration only (A' vs B), the engineered features beat the frozen
  pretrained embeddings on this synthetic data. TSFM is better only on overheating recall (0.70 vs 0.43 for A'),
  and that may be an artefact of spectrogram scaling.
* **Caveats.** TSFM was pretrained on real bearing and gear test rigs, not on this simulator, and our STFT
  preprocessing is an approximation of the authors'. A fair verdict for real Havells motors needs real recordings.

### Live verification: continuous simulator → full pipeline (`python -m havells_monitor.ml.verify_live --minutes 15`)

The run uses two motors and 15 simulated minutes each. All windows go through `/telemetry` ingestion → quality →
features → models → SQLite. Stored predictions are then joined with the simulator's per-window ground truth
(`reports/ml/live_verification.json`).

| Run | Windows | Errors | Uncertain | Accuracy (confident) | Normal recall | IF FPR / recall |
|---|---|---|---|---|---|---|
| v1 models, 8–20 s rests | 2,807 | 0 | 11% | 0.66 | 0.64 | — |
| v2 models, 8–20 s rests | 3,567 | 0 | 24% | 0.71 | 0.66 | 2.2% / 0.19 |
| **v2 models, 60–150 s rests (current config)** | 3,908 | 0 | 21% | **0.93** (balanced 0.95) | **0.93** | 2.9% / 0.76 |

What live monitoring taught us:

1. **Dataset shortcut (fixed in v2).** v1's warm-start and duration giveaways were found this way.
2. **Coverage gap (mitigated).** The live motor is persistent. With back-to-back use and 8–20 s rests it runs at
   85–97 °C during healthy sessions, a state almost absent from the training data (0.8% of healthy windows are
   above 80 °C). Those windows were read as overheating or flagged uncertain. Realistic rests between uses keep
   live thermal states inside the training distribution.

The remaining fix is in the data: add sustained-use healthy recordings at high temperature.

Per-class live scores are only meaningful for the scenarios that occurred. In the 15-minute random mix, overheating
and overload sessions did not occur, so the live macro-F1 (0.59) is depressed by classes with zero support.
