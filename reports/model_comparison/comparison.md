# TSFM vs XGBoost - synthetic comparison

**Synthetic data only.** These numbers come from simulated recordings with assumed parameters; they say nothing about
accuracy on a real Havells motor.

Same held-out motors (split `split-05224efa778e`), same classes, same 2675 test windows
(1 s, non-overlapping, classifier-eligible, TSFM-suitable). Inputs differ: XGBoost A uses all sensors, A' and B/C use vibration only.

| Experiment | Macro-F1 | Balanced acc. | Accuracy | Per-class recall |
|---|---|---|---|---|
| A  XGBoost - engineered multisensor | 0.877 | 0.883 | 0.862 | normal 0.86 / overload 0.93 / imbal. 0.99 / overheat 0.64 / jam 1.00 / bearing 0.88 |
| A' XGBoost - engineered vibration only | 0.726 | 0.781 | 0.787 | normal 0.76 / overload 0.94 / imbal. 0.98 / overheat 0.43 / jam 0.67 / bearing 0.91 |
| B  TSFM (frozen) + logistic_regression | 0.655 | 0.761 | 0.696 | normal 0.54 / overload 0.75 / imbal. 0.98 / overheat 0.70 / jam 0.67 / bearing 0.94 |
| C  XGBoost on TSFM embeddings | 0.633 | 0.627 | 0.770 | normal 0.80 / overload 0.68 / imbal. 0.98 / overheat 0.39 / jam 0.00 / bearing 0.91 |

| Cost (CPU, per 1 s window) | XGBoost A | TSFM B |
|---|---|---|
| Inference latency p50 | features 58.6 ms + model 3.49 ms | 140.7 ms (2 spectrograms + encoder + head) |
| Model size | 1.34 MB | 14.8 MB encoder (~3,697,520 params, estimated from file size) + head |
| Licence | project code | CC BY-NC 4.0 (non-commercial) |

**Recommendation:** deploy `xgboost`. TSFM head macro-F1 0.655 vs XGBoost 0.877; XGBoost is at least as good, far cheaper on CPU, uses all sensors and has no licence restriction.

TSFM preprocessing caveat: the authors do not publish their STFT parameters; ours reproduce the observable format
(224x224, time x frequency, log magnitude with an 80 dB floor, per-image min-max to [0, 1]).
