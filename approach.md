# ESTOGU Without Driver: Approach and Findings

## Project Goal

Build and compare fault-classification models using the official ESTOGU
Without Driver dataset. This is the grid-fed, constant 50 Hz setup. The goal
of this experiment was to compare three modeling approaches on the same
held-out recordings, not to claim deployment-ready accuracy.

## What I Did

1. Downloaded and extracted the official ESTOGU Without Driver archive.
2. Read the synchronized CSV measurements: timestamp, three vibration axes,
   three phase currents, and voltage.
3. Skipped headers and invalid/non-finite rows, then divided each recording
   into non-overlapping one-second windows.
4. Extracted interpretable time- and frequency-domain features for the
   feature-based models. These include RMS, mean, standard deviation, peak,
   peak-to-peak, crest factor, kurtosis, skew, spectral centroid, dominant
   frequency, spectral kurtosis, and fixed bearing-band energy ratios. The
   three phase-current channels also provide a current-imbalance feature.
5. Trained LightGBM and XGBoost on the feature vectors. Trained a PyTorch
   1D-CNN on the corresponding raw signal windows after resampling to a fixed
   length and normalizing with statistics computed from training windows.
6. Split recordings within each class into 80% training and 20% testing, so
   windows from one recording never appear on both sides of the split.
7. Evaluated all three models on the same test windows using accuracy,
   balanced accuracy, macro-F1, and weighted-F1.

## Why I Used This Approach

- The tree models provide a fast, practical baseline for tabular,
  hand-engineered signal features and make it possible to inspect feature
  importance.
- XGBoost and LightGBM are related gradient-boosting methods but have
  different implementations and defaults, so comparing them tests whether
  one is a better fit for this feature set and split.
- The 1D-CNN provides a contrasting raw-waveform approach that can learn
  signal patterns not explicitly represented by the engineered features.
- A recording-level split is more trustworthy than randomly splitting
  individual windows, because it prevents windows from the same source file
  leaking into both train and test.
- Macro-F1 and balanced accuracy matter alongside accuracy because they give
  each class influence even when class counts differ.

## Run Configuration

The recorded Without Driver experiment used the quick-run limits:

- Up to 8 recordings per grouped class.
- Up to 10 one-second windows per selected recording.
- 280 windows total: 220 training and 60 test windows, from 28 recordings.
- Random seed 7 for the recording-level split.
- Four grouped labels: `healthy`, `bearing`, `rotor`, and `stator`.

The source dataset has six condition codes, grouped as follows:

| ESTOGU code | Model label |
|---|---|
| N | healthy |
| BB, BR | bearing |
| RB3, RB5 | rotor |
| SW | stator |

This run used 28 of the 36 Without Driver CSV recordings, not every recording
or every available window.

## Results

| Model | Accuracy | Balanced accuracy | Macro-F1 | Weighted-F1 |
|---|---:|---:|---:|---:|
| LightGBM | 0.850 | 0.800 | 0.772 | 0.839 |
| XGBoost | 0.833 | 0.875 | 0.833 | 0.833 |
| 1D-CNN | 0.833 | 0.750 | 0.667 | 0.778 |

XGBoost was selected provisionally because it had the highest macro-F1
(`0.833`) and balanced accuracy (`0.875`). LightGBM had the highest overall
accuracy (`0.850`), which corresponds to 51 of 60 test windows; XGBoost got
50 of 60 correct. Thus XGBoost was not better on every metric. Its advantage
was more balanced performance across classes according to macro-F1 and
balanced accuracy.

## What the Models Did

**LightGBM** built an ensemble of boosted decision trees on the extracted
features. Its configured run used a multiclass objective, balanced class
weights, 300 estimators, maximum depth 6, learning rate 0.05, and
`min_child_samples=5`.

**XGBoost** also built a boosted-tree ensemble on the same features. Its
configured run used the `multi:softprob` objective, balanced per-sample
weights, 300 estimators, maximum depth 6, learning rate 0.05, and histogram
tree construction. It estimated class probabilities and selected the class
with the largest probability.

**The 1D-CNN** learned convolutional filters directly from raw multichannel
windows. It used three strided convolution blocks (16, 32, and 64 channels),
class-weighted cross-entropy, Adam with learning rate 0.001, and 10 training
epochs in the recorded run.

The measurements show that XGBoost's predictions scored better on the
class-balanced metrics for this split. They do **not** show exactly which
features or individual fault cases caused the difference. The run did not
save per-class predictions or a confusion matrix, so attributing the result
to a specific class or learned tree rule would be speculation. XGBoost and
LightGBM share the same inputs and broadly similar settings, but differ in
their implementation, tree-growing behavior, and defaults; this comparison
does not isolate which difference mattered.

## Pros and Cons

### Pros

- Uses official measured motor data rather than synthetic demonstration
  signals.
- Compares feature-based boosting against a raw-signal neural model.
- Evaluates all models on the same held-out recordings.
- Keeps windows from each recording together across the split.
- Reports class-balanced metrics as well as overall accuracy.

### Cons and Limitations

- The experiment used only a subset of recordings and windows.
- A recording-level split still allows the same load/frequency conditions
  to appear in both training and test data; it measures new recordings under
  familiar conditions, not generalization to unseen conditions.
- Multiple windows from one recording are correlated, so 60 test windows are
  not 60 independent test trials.
- The randomized split was one run. Results can vary with a different split.
- Grouping BB/BR and RB3/RB5 simplifies the source taxonomy and hides
  subtype-specific performance.
- No saved confusion matrix or per-class report is available for this run,
  limiting error analysis.

## Conclusion and Next Step

For this Without Driver split, XGBoost is the provisional candidate when
macro-F1 and balanced accuracy are the selection criteria. This does not
prove it is universally better or ready for deployment. A stronger
generalization test should use all recordings and hold out complete load or
frequency conditions, repeat across several held-out conditions, and save
per-class precision/recall and confusion matrices. Any resulting scores
should be reported separately for the grid-fed Without Driver and
inverter-fed With Driver setups.

## Reproduce

With the official archive extracted under `data/estogu`:

```sh
python main.py --dataset estogu --data-dir data/estogu --setup without_driver \
  --model-out artifacts/without_driver_quick
```