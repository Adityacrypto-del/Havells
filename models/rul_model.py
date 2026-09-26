"""
RUL / Prognosis Agent
---------------------
An LSTM/TCN over a sequence of health-trend features, used to estimate
remaining useful life -- but ONLY when the deployment has genuine
longitudinal degradation data (healthy -> degrading -> failure/repair).

Why an LSTM/TCN here and not the GBDT used for fault classification:
  RUL is a sequence-regression problem over *trend*, not a single-window
  classification problem -- the model needs memory of how features have
  moved over recent windows (rising kurtosis, growing bearing-band energy)
  to extrapolate a trajectory. A GBDT sees one row at a time and has no
  native concept of "this has been worsening for 40 hours."
TCN is offered as an alternative to the LSTM because dilated causal
convolutions train faster and are more parallelizable than recurrence for
this window length, with comparable accuracy on the trend-extrapolation
task in practice -- both are provided so a team can benchmark on their own
degradation data rather than take that trade-off on faith.

Critical honesty constraint (this is a design decision, not an
afterthought): neither UOEMD nor ESTOGU contains true run-to-failure
trajectories. Without degradation-labelled data, this module refuses to
emit a fabricated "hours remaining" number and instead returns a
qualitative severity/priority score -- see `estimate()` below.
"""
from __future__ import annotations
import numpy as np


class RULSequenceModel:
    def __init__(self, input_dim: int, hidden_dim: int = 32, arch: str = "lstm"):
        import torch.nn as nn
        self.arch = arch

        if arch == "lstm":
            class _Net(nn.Module):
                def __init__(self):
                    super().__init__()
                    self.rnn = nn.LSTM(input_dim, hidden_dim, batch_first=True)
                    self.head = nn.Linear(hidden_dim, 1)

                def forward(self, x):
                    out, _ = self.rnn(x)
                    return self.head(out[:, -1, :]).squeeze(-1)
        else:  # temporal convolutional network: dilated causal conv stack
            class _Net(nn.Module):
                def __init__(self):
                    super().__init__()
                    self.tcn = nn.Sequential(
                        nn.Conv1d(input_dim, hidden_dim, kernel_size=3, padding=2, dilation=2), nn.ReLU(),
                        nn.Conv1d(hidden_dim, hidden_dim, kernel_size=3, padding=4, dilation=4), nn.ReLU(),
                        nn.AdaptiveAvgPool1d(1),
                    )
                    self.head = nn.Linear(hidden_dim, 1)

                def forward(self, x):
                    # x: (batch, seq_len, features) -> (batch, features, seq_len)
                    return self.head(self.tcn(x.transpose(1, 2)).squeeze(-1))

        self.net = _Net()

    def fit(self, sequences: np.ndarray, rul_hours: np.ndarray, epochs: int = 100, lr: float = 1e-3):
        """sequences: (n_samples, seq_len, n_features). Requires labelled run-to-failure data."""
        import torch
        import torch.nn as nn

        X = torch.tensor(sequences, dtype=torch.float32)
        y = torch.tensor(rul_hours, dtype=torch.float32)
        opt = torch.optim.Adam(self.net.parameters(), lr=lr)
        loss_fn = nn.SmoothL1Loss()  # robust to the long tail of near-failure samples
        self.net.train()
        for _ in range(epochs):
            opt.zero_grad()
            loss = loss_fn(self.net(X), y)
            loss.backward()
            opt.step()
        return self

    def predict_hours(self, sequence: np.ndarray) -> float:
        import torch
        self.net.eval()
        x = torch.tensor(np.atleast_3d(sequence), dtype=torch.float32)
        with torch.no_grad():
            return float(self.net(x).item())


def estimate(has_run_to_failure_data: bool, sequence_model: "RULSequenceModel | None",
             sequence: np.ndarray | None, severity: float, confidence: float, trend_slope: float,
             operating_criticality: float = 1.0) -> dict:
    """
    Single entry point the orchestrator calls. Enforces the "don't fabricate
    hours" rule at the code level, not just in documentation.
    """
    if has_run_to_failure_data and sequence_model is not None and sequence is not None:
        hours = sequence_model.predict_hours(sequence)
        return {"rul_hours": round(hours, 1), "basis": "learned_trajectory", "confidence": confidence}

    # Fallback: decision-support priority score, not a lifetime claim.
    priority = round(float(np.clip(severity * confidence * (1 + trend_slope) * operating_criticality, 0, 1)), 3)
    return {
        "rul_hours": None,
        "maintenance_priority": priority,
        "basis": "severity_trend_heuristic",
        "note": "No run-to-failure data available for this asset class; reporting priority, not absolute hours.",
    }
