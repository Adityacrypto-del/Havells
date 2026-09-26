"""
Anomaly Agent
-------------
Fault classifiers only recognize fault classes they were trained on. This
agent exists to catch the fault nobody labelled yet — the whole point of a
condition-monitoring system that has to survive contact with a real fleet.

IsolationForestAnomalyDetector (baseline)
  Chosen over a One-Class SVM as the default because:
    - O(n log n) training/inference, trivial to retrain per motor or per
      fleet cohort as new healthy data accumulates -- SVM's O(n^2)-ish
      kernel cost doesn't scale the same way across a growing fleet.
    - No kernel/bandwidth to tune; robust default behaviour out of the box,
      which matters for a small ML team supporting many motor types.
    - Cheap enough to run continuously on an edge gateway per motor.

AutoencoderAnomalyDetector (challenger)
  A PyTorch autoencoder trained only on healthy-state windows. Its
  reconstruction error is a second, independent anomaly signal.
    - Captures multivariate, non-linear structure across channels
      (vibration + current + voltage together) that Isolation Forest's
      axis-aligned splits can miss.
    - Two independent anomaly signals -> agreement between them is used as
      a confidence multiplier before the Safety/Policy Agent will even
      consider triggering an inspection recommendation for a NOVEL
      (unclassified) condition, reducing false alarms from either model's
      individual quirks.
"""
from __future__ import annotations
import numpy as np


class IsolationForestAnomalyDetector:
    def __init__(self, contamination: float = 0.02, n_estimators: int = 200):
        from sklearn.ensemble import IsolationForest
        self.model = IsolationForest(contamination=contamination, n_estimators=n_estimators, random_state=0)

    def fit(self, X_healthy: np.ndarray):
        self.model.fit(X_healthy)
        return self

    def anomaly_score(self, x: np.ndarray) -> float:
        # sklearn's decision_function: higher = more normal. Flip + normalize to [0,1] "anomaly-ness".
        raw = self.model.decision_function(np.atleast_2d(x))[0]
        return float(np.clip(0.5 - raw, 0.0, 1.0) * 2)


class AutoencoderAnomalyDetector:
    def __init__(self, input_dim: int, latent_dim: int = 8):
        import torch.nn as nn

        class _AE(nn.Module):
            def __init__(self):
                super().__init__()
                self.encoder = nn.Sequential(
                    nn.Linear(input_dim, 32), nn.ReLU(), nn.Linear(32, latent_dim)
                )
                self.decoder = nn.Sequential(
                    nn.Linear(latent_dim, 32), nn.ReLU(), nn.Linear(32, input_dim)
                )

            def forward(self, x):
                return self.decoder(self.encoder(x))

        self.net = _AE()
        self._healthy_error_p95: float | None = None

    def fit(self, X_healthy: np.ndarray, epochs: int = 50, lr: float = 1e-3):
        import torch
        import torch.nn as nn

        X = torch.tensor(X_healthy, dtype=torch.float32)
        opt = torch.optim.Adam(self.net.parameters(), lr=lr)
        loss_fn = nn.MSELoss()
        self.net.train()
        for _ in range(epochs):
            opt.zero_grad()
            recon = self.net(X)
            loss = loss_fn(recon, X)
            loss.backward()
            opt.step()

        self.net.eval()
        with torch.no_grad():
            errors = ((self.net(X) - X) ** 2).mean(dim=1).numpy()
        self._healthy_error_p95 = float(np.percentile(errors, 95))
        return self

    def anomaly_score(self, x: np.ndarray) -> float:
        import torch

        self.net.eval()
        xt = torch.tensor(np.atleast_2d(x), dtype=torch.float32)
        with torch.no_grad():
            err = float(((self.net(xt) - xt) ** 2).mean())
        threshold = self._healthy_error_p95 or 1e-6
        return float(np.clip(err / (threshold + 1e-9), 0.0, 3.0) / 3.0)


def combined_anomaly_verdict(if_score: float, ae_score: float, agree_threshold: float = 0.5) -> dict:
    """Both models must roughly agree before this is treated as a confident novel-fault signal."""
    agreement = 1.0 - abs(if_score - ae_score)
    is_novel_anomaly = if_score > agree_threshold and ae_score > agree_threshold and agreement > 0.5
    return {
        "isolation_forest_score": round(if_score, 3),
        "autoencoder_score": round(ae_score, 3),
        "agreement": round(agreement, 3),
        "novel_anomaly": is_novel_anomaly,
    }
