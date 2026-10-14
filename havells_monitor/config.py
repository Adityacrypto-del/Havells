"""Configuration loading: motor profiles, the synthetic motor population, sensors, scenarios, safety rules.

All physical parameters come from YAML. Nothing here is a verified Havells
specification; ``verified: false`` is propagated into every manifest.
"""
from __future__ import annotations

import copy
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import yaml

PROJECT_ROOT = Path(__file__).resolve().parents[1]


def resolve_path(p: str | Path) -> Path:
    path = Path(p)
    return path if path.is_absolute() else PROJECT_ROOT / path


def load_yaml(p: str | Path) -> dict[str, Any]:
    with open(resolve_path(p), encoding="utf-8") as fh:
        return yaml.safe_load(fh) or {}


@dataclass(frozen=True)
class MotorInstance:
    """One synthetic motor: the base profile with seeded manufacturing variation."""

    motor_id: str
    profile_name: str
    params: dict[str, Any]          # nested: electrical / mechanical / load / thermal / vibration / mode_effects
    variation: dict[str, float]     # multiplicative factors applied to the base profile
    verified: bool = False

    def p(self, section: str, key: str) -> Any:
        return self.params[section][key]


@dataclass(frozen=True)
class SignalSpec:
    name: str
    unit: str
    source: str
    rate_hz: float
    range: tuple[float, float]
    noise_std: float
    resolution: float
    bias_sigma: float = 0.0
    lag_s: float = 0.0
    gravity_g: float = 0.0


@dataclass(frozen=True)
class SensorProfile:
    name: str
    fast_rate_hz: int
    slow_rate_hz: int
    signals: dict[str, SignalSpec]
    verified: bool = False

    def meta(self) -> dict[str, dict[str, Any]]:
        return {
            n: {"unit": s.unit, "source": s.source, "rate_hz": s.rate_hz, "range": list(s.range),
                "noise_std": s.noise_std, "resolution": s.resolution}
            for n, s in self.signals.items()
        }


@dataclass
class Configs:
    motors: dict[str, MotorInstance]
    sensors: SensorProfile
    scenarios: dict[str, Any]
    safety_rules: dict[str, Any]
    raw: dict[str, Any] = field(default_factory=dict)


def _find_section(params: dict[str, Any], key: str) -> str | None:
    for section, values in params.items():
        if isinstance(values, dict) and key in values:
            return section
    return None


def build_population(motor_cfg: dict[str, Any]) -> dict[str, MotorInstance]:
    pop = motor_cfg["population"]
    base_name = pop["base_profile"]
    base = motor_cfg["profiles"][base_name]
    rng = np.random.default_rng(pop["seed"])
    motors: dict[str, MotorInstance] = {}
    for i in range(1, int(pop["count"]) + 1):
        params = copy.deepcopy({k: v for k, v in base.items() if isinstance(v, dict)})
        variation: dict[str, float] = {}
        for key, sigma in pop.get("variation_sigma", {}).items():
            section = _find_section(params, key)
            if section is None:
                raise KeyError(f"variation key {key!r} not found in profile {base_name!r}")
            factor = float(np.clip(rng.normal(1.0, sigma), 1 - 3 * sigma, 1 + 3 * sigma))
            params[section][key] = float(params[section][key]) * factor
            variation[key] = round(factor, 5)
        motor_id = pop["id_format"].format(i)
        motors[motor_id] = MotorInstance(motor_id, base_name, params, variation, bool(base.get("verified", False)))
    return motors


def build_sensor_profile(sensor_cfg: dict[str, Any], name: str) -> SensorProfile:
    prof = sensor_cfg["profiles"][name]
    groups = prof["groups"]
    signals: dict[str, SignalSpec] = {}
    for group in ("fast", "slow"):
        g = groups[group]
        for sig, s in g["signals"].items():
            signals[sig] = SignalSpec(
                name=sig,
                unit=s["unit"],
                source=s["source"],
                rate_hz=float(s.get("rate_hz", g["rate_hz"])),
                range=(float(s["range"][0]), float(s["range"][1])),
                noise_std=float(s.get("noise_std", 0.0)),
                resolution=float(s.get("resolution", 0.0)),
                bias_sigma=float(s.get("bias_sigma", 0.0)),
                lag_s=float(s.get("lag_s", 0.0)),
                gravity_g=float(s.get("gravity_g", 0.0)),
            )
    fast_rate, slow_rate = int(groups["fast"]["rate_hz"]), int(groups["slow"]["rate_hz"])
    if slow_rate <= 0 or fast_rate % 10 or slow_rate % 10:
        raise ValueError("sample rates must be positive multiples of 10 Hz (0.1 s simulation blocks)")
    return SensorProfile(name, fast_rate, slow_rate, signals, bool(prof.get("verified", False)))


def load_configs(cfg: dict[str, Any]) -> Configs:
    """Load every config referenced by a dataset.yaml / simulator.yaml dict."""
    motor_cfg = load_yaml(cfg["motor_profile_file"])
    sensor_cfg = load_yaml(cfg["sensor_profile_file"])
    scenario_cfg = load_yaml(cfg["scenario_file"])
    safety_cfg = load_yaml(cfg["safety_rules_file"])
    return Configs(
        motors=build_population(motor_cfg),
        sensors=build_sensor_profile(sensor_cfg, cfg.get("sensor_profile", "default_v1")),
        scenarios=scenario_cfg,
        safety_rules=safety_cfg,
        raw={"motor_profiles": motor_cfg, "sensor_profiles": sensor_cfg,
             "scenario_profiles": scenario_cfg, "safety_rules": safety_cfg},
    )
