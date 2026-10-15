"""One window -> quality assessment + engineered features + metadata (shared offline / online)."""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, Mapping, Optional

from ..config import SensorProfile
from ..schema import utc_iso
from .features import FEATURE_VERSION, extract_window_features
from .quality import WindowQualityAssessor
from .windowing import WindowSpec, phase_summary


class RunWindowProcessor:
    """Stateful per run (the stuck-sensor tracker carries over between windows of one run)."""

    def __init__(self, cfg: dict[str, Any], sensors: SensorProfile, motor_constants: Mapping[str, float],
                 motor_id: str, run_id: str, run_start: Optional[datetime] = None) -> None:
        self.cfg, self.sensors = cfg, sensors
        self.spec = WindowSpec.from_cfg(cfg)
        self.k = dict(motor_constants)
        self.motor_id, self.run_id, self.run_start = motor_id, run_id, run_start
        self.assessor = WindowQualityAssessor(sensors, cfg, self.spec.window_s, int(self.k.get("pole_pairs", 2)))

    def process(self, k: int, a: float, b: float, slow: Mapping[str, Any], fast: Mapping[str, Any],
                stream_flags: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        quality = self.assessor.assess(slow, fast, (a, b), stream_flags)
        ph = phase_summary(slow)
        modes = [str(m) for m in slow.get("operating_mode", [])]
        mode = max(set(modes), key=modes.count) if modes else None
        feats = extract_window_features(
            {kk: v for kk, v in slow.items() if kk != "operating_mode"}, fast,
            fast_rate_hz=self.sensors.fast_rate_hz, slow_rate_hz=self.sensors.slow_rate_hz,
            pole_pairs=int(self.k.get("pole_pairs", 2)), blade_count=int(self.k.get("blade_count", 4)),
            bpfo_order=float(self.k.get("bpfo_order", 3.05)), operating_mode=mode)
        rec = {
            "window_id": f"{self.run_id}_W{k:05d}",
            "motor_id": self.motor_id, "run_id": self.run_id, "window_index": k,
            "start_s": a, "end_s": b, "window_s": self.spec.window_s,
            "operating_mode": mode, **ph,
            "quality": quality, "features": feats, "feature_version": FEATURE_VERSION,
        }
        if self.run_start is not None:
            rec["timestamp_start"] = utc_iso(self.run_start + timedelta(seconds=a))
            rec["timestamp_end"] = utc_iso(self.run_start + timedelta(seconds=b))
        return rec


def motor_constants(motor_params: Mapping[str, Any]) -> dict[str, float]:
    """Known design constants used by feature extraction (not per-unit truth)."""
    return {"pole_pairs": motor_params["electrical"]["pole_pairs"],
            "blade_count": motor_params["mechanical"]["blade_count"],
            "bpfo_order": motor_params["vibration"]["bearing_bpfo_order"]}
