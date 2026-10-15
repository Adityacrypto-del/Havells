"""Versioned internal contract for RAW sensor telemetry (Module 1).

The generator (havells_monitor.schema) already defines signal names, units and measurement
points; this module reuses them and documents how the generic field names used in the
requirements map onto the implemented signals (the "adapter"). Nothing here synthesises a
missing signal: a channel that is absent stays absent and is reported as unavailable.

Five record types are kept logically separate:
  1. raw readings      -> RawTelemetryBatch.fast / .slow
  2. metadata          -> RawTelemetryBatch (ids, sample rates, operating context)
  3. ground truth      -> RawTelemetryBatch.ground_truth (simulator only; never a model input)
  4. features          -> pipeline.features (derived from 1 + observable context only)
  5. predictions       -> ml.inference results
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..schema import FAST_SIGNALS, SLOW_SIGNALS, UNITS, OperatingMode, OperatingPhase

PIPELINE_SCHEMA_VERSION = "1.0.0"

# Generic requirement name -> implemented signal (unit, measurement location from config/sensor_profiles.yaml).
# Current measurements are NOT interchangeable: each keeps its own name.
ADAPTER: dict[str, dict[str, Any]] = {
    "current":        {"signal": "phase_current_a", "unit": "A", "note": "instantaneous phase-U current (inverter side), 3200 Hz"},
    "current_rms":    {"signal": "phase_current_rms_a", "unit": "A", "note": "phase-current RMS per 10 ms, 100 Hz"},
    "dc_bus_current": {"signal": "dc_bus_current_a", "unit": "A", "note": "DC-bus shunt, 10 ms average"},
    "mains_current":  {"signal": "mains_current_a", "unit": "A", "note": "mains input true RMS"},
    "vibration_x":    {"signal": "vibration_x_g", "unit": "g", "note": "bearing housing, radial X, 3200 Hz"},
    "vibration_y":    {"signal": "vibration_y_g", "unit": "g", "note": "bearing housing, radial Y, 3200 Hz"},
    "vibration_z":    {"signal": "vibration_z_g", "unit": "g", "note": "bearing housing, axial Z (+1 g gravity), 3200 Hz"},
    "temperature":    {"signal": "winding_temp_c", "unit": "degC", "note": "NTC near stator, 10 Hz sample-and-hold"},
    "controller_temperature": {"signal": "controller_temp_c", "unit": "degC", "note": "NTC on inverter heatsink"},
    "rpm":            {"signal": "rpm", "unit": "rpm", "note": "Hall-derived actual speed"},
    "target_rpm":     {"signal": "target_rpm", "unit": "rpm", "note": "controller's ramped speed request"},
    "mains_voltage":  {"signal": "mains_voltage_v", "unit": "V", "note": "mains true RMS"},
    "dc_bus_voltage": {"signal": "dc_bus_voltage_v", "unit": "V", "note": "DC bus after rectifier, 10 ms average"},
    "operating_mode": {"signal": "operating_mode", "unit": None, "note": "jar mode (context)"},
    "load_level":     {"signal": None, "unit": None,
                       "note": "NOT observable: a simulator setting. Kept as evaluation metadata only, never a model input."},
    "sensor_status":  {"signal": "quality report", "unit": None, "note": "computed by pipeline.quality"},
}

CONTEXT_FIELDS = ("operating_phase", "operating_mode", "run_time_s")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class FastBlock(_Strict):
    """High-rate waveform samples. t_s = seconds on the run clock (same clock as slow)."""
    t_s: list[float] = Field(max_length=200_000)
    channels: dict[str, list[Optional[float]]]


class SlowBlock(_Strict):
    t_s: list[float] = Field(max_length=20_000)
    channels: dict[str, list[Optional[float]]]
    operating_phase: list[OperatingPhase]
    operating_mode: list[OperatingMode]
    run_time_s: list[float]


class RawGroundTruth(_Strict):
    """Simulator truth for evaluation. Stored separately; never reaches feature vectors."""
    t_s: list[float]
    motor_condition: list[str]
    sensor_condition: list[str]
    scenario_id: Optional[str] = None
    scenario_name: Optional[str] = None
    severity: Optional[str] = None


class RawTelemetryBatch(_Strict):
    schema_version: str
    synthetic: bool
    source: Literal["simulator", "replay", "device"]
    motor_id: str = Field(pattern=r"^[A-Z0-9_\-]{3,40}$")
    run_id: str = Field(min_length=1, max_length=80)
    batch_seq: int = Field(ge=0)
    run_start: datetime                     # wall-clock time of t_s = 0
    window_origin_s: float = 0.0            # windows are aligned to this run-clock time
    sample_rates_hz: dict[Literal["fast", "slow"], float]
    units: dict[str, str]
    fast: FastBlock
    slow: SlowBlock
    ground_truth: Optional[RawGroundTruth] = None
    end_of_run: bool = False

    @field_validator("schema_version")
    @classmethod
    def _version(cls, v: str) -> str:
        if v.split(".")[0] != PIPELINE_SCHEMA_VERSION.split(".")[0]:
            raise ValueError(f"unsupported schema_version {v}; expected {PIPELINE_SCHEMA_VERSION}")
        return v

    @field_validator("units")
    @classmethod
    def _units(cls, v: dict[str, str]) -> dict[str, str]:
        for name, unit in v.items():
            if name not in UNITS:
                raise ValueError(f"unknown signal {name!r}")
            if UNITS[name] != unit:
                raise ValueError(f"signal {name!r} must be in {UNITS[name]!r}, got {unit!r}")
        return v

    @model_validator(mode="after")
    def _shapes(self) -> "RawTelemetryBatch":
        for name, block, allowed in (("fast", self.fast, FAST_SIGNALS), ("slow", self.slow, SLOW_SIGNALS)):
            n = len(block.t_s)
            for ch, vals in block.channels.items():
                if ch not in allowed:
                    raise ValueError(f"{name}: channel {ch!r} does not belong to the {name} group")
                if ch not in self.units:
                    raise ValueError(f"{name}: channel {ch!r} has no declared unit")
                if len(vals) != n:
                    raise ValueError(f"{name}: channel {ch!r} has {len(vals)} samples, t_s has {n}")
            if name == "slow":
                for f in ("operating_phase", "operating_mode", "run_time_s"):
                    if len(getattr(block, f)) != n:
                        raise ValueError(f"slow.{f} length != t_s length")
        for k in ("fast", "slow"):
            if k not in self.sample_rates_hz or self.sample_rates_hz[k] <= 0:
                raise ValueError(f"sample_rates_hz.{k} must be > 0")
        if self.source == "simulator" and not self.synthetic:
            raise ValueError("simulator batches must be marked synthetic")
        return self
