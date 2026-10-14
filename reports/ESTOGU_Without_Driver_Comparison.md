# ESTOGU Without Driver Model Comparison

## Objective

Compare LightGBM, XGBoost, and a 1D-CNN for fault classification using the
official ESTOGU Without Driver recordings. This is the grid-fed, constant
50 Hz setup. The result applies only to this setup, not inverter-fed motors.

## Approach

1. Read synchronized signal recordings from the official ESTOGU CSV archive.
2. Parse each timestamp and its seven signal channels; skip headers and discard
   non-finite rows.
3. Segment each recording into non-overlapping one-second windows.
4. Extract time- and frequency-domain features for LightGBM and XGBoost.
5. Feed the synchronized raw signal windows to a 1D-CNN.
6. Split by recording within each class, keeping all windows from a recording
   on the same side of the split: 80% training and 20% held out for testing.
7. Evaluate all models on the same held-out windows. Use macro-F1 as the
   selection metric and balanced accuracy as the tie-breaker.

This executed run used the quick-run caps: up to 8 recordings per grouped
class and up to 10 one-second windows per recording. It loaded 280 windows
from 28 recordings: 220 training windows and 60 test windows. The extracted
Without Driver archive contains 36 source CSV recordings, so this was not a
full-recording or full-window run.

## Label Mapping

The six ESTOGU source codes are grouped into four classifier labels:

| ESTOGU code | Classifier label |
|---|---|
| N | healthy |
| BB, BR | bearing |
| RB3, RB5 | rotor |
| SW | stator |

## Results

| Model | Accuracy | Balanced accuracy | Macro-F1 | Weighted-F1 |
|---|---:|---:|---:|---:|
| LightGBM | 0.850 | 0.800 | 0.772 | 0.839 |
| XGBoost | 0.833 | 0.875 | 0.833 | 0.833 |
| 1D-CNN | 0.833 | 0.750 | 0.667 | 0.778 |

XGBoost is the provisional choice under the predefined macro-F1 criterion.
It also has the highest balanced accuracy. LightGBM has slightly higher
overall accuracy: 51 of 60 test windows versus XGBoost's 50 of 60, but its
class-balanced metrics are lower.

## Interpretation

In this split, XGBoost's predictions were more balanced across the four
grouped classes according to macro-F1 and balanced accuracy. These scores do
not reveal the mechanism behind the difference. The run did not save its
per-class predictions or confusion matrix, so we cannot identify which class
errors explain XGBoost's higher class-balanced scores.

The models received the same feature inputs and train/test recordings, but
use different implementations and settings. LightGBM used a multiclass
objective, balanced class weights, 300 estimators, maximum depth 6, learning
rate 0.05, and `min_child_samples=5`. XGBoost used `multi:softprob`, balanced
per-sample weights, 300 estimators, maximum depth 6, learning rate 0.05, and
histogram tree construction. The result cannot be attributed to one setting
or algorithmic difference from these aggregate metrics alone.

## Limitations

- Only 28 of the 36 Without Driver recordings and at most 10 windows per
  selected recording were used.
- The recording-level split prevents windows from one recording appearing in
  both sets, but training and testing still share operating conditions.
- Windows from one recording are correlated; the 60 test windows are not 60
  fully independent operating-condition trials.
- This result makes XGBoost a candidate for the Without Driver setup; it does
  not establish deployment performance or performance on With Driver data.
- A stronger estimate should use all recordings and hold out an entire load
  or frequency condition, repeat across multiple held-out conditions, and
  retain per-class metrics and a confusion matrix.

## Reproduction

With the official archive extracted under `data/estogu`, run:

```sh
python main.py --dataset estogu --data-dir data/estogu --setup without_driver \
  --model-out artifacts/without_driver_quick
```

Generated model binaries and JSON outputs remain local and are excluded from
the branch; this report preserves the measured comparison and its
interpretation.