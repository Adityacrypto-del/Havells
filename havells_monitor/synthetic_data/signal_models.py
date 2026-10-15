"""Physics-informed signal building blocks (simplified; NOT a validated BLDC model).

Vibration per axis is a sum of rotation-locked components plus fault components,
noise and a sensor offset:

    a(t) = sum_k A_k(t) sin(k*theta(t) + phi_k) + impacts(t) + n(t) + offset,
    theta(t) = integral of omega(t) dt

so every rotation-related frequency follows the instantaneous speed. Amplitudes of
unbalance-type components scale with omega^2 (centrifugal force). Temperature is a
first-order thermal network; current and speed come from a torque balance with a
current-limited PI speed controller (see motor_state.MotorEngine).
"""
from __future__ import annotations

import math

import numpy as np

TWO_PI = 2.0 * math.pi


def rpm_to_rad_s(rpm: float) -> float:
    return rpm * TWO_PI / 60.0


def rad_s_to_rpm(w):
    return w * 60.0 / TWO_PI


def thermal_step(temp_c: float, power_w: float, r_th: float, c_th: float, ambient_c: float, dt: float) -> float:
    """Exact discretisation of C dT/dt = P - (T - T_amb)/R over one step."""
    tau = r_th * c_th
    t_inf = ambient_c + power_w * r_th
    return t_inf + (temp_c - t_inf) * math.exp(-dt / tau)


def lag_step(value: float, target: float, lag_s: float, dt: float) -> float:
    """First-order sensor lag (e.g. NTC thermal contact)."""
    if lag_s <= 0:
        return target
    return target + (value - target) * math.exp(-dt / lag_s)


def ou_step(x: float, tau_s: float, sigma: float, dt: float, z: float) -> float:
    """Ornstein-Uhlenbeck step: mean-reverting load fluctuation with stationary std `sigma`."""
    a = math.exp(-dt / tau_s)
    return x * a + sigma * math.sqrt(1.0 - a * a) * z


def ring_kernel(rate_hz: float, freq_hz: float, decay_s: float, length_s: float) -> np.ndarray:
    """Decaying sinusoid: the response of a structural resonance to an impact."""
    t = np.arange(int(round(length_s * rate_hz))) / rate_hz
    return np.sin(TWO_PI * freq_hz * t) * np.exp(-t / decay_s)


def burst_kernel(rate_hz: float, decay_s: float, length_s: float, noise: np.ndarray) -> np.ndarray:
    """Broadband decaying burst (impact of jar contents, jam shock). `noise` supplies the randomness."""
    n = len(noise)
    t = np.arange(n) / rate_hz
    return noise * np.exp(-t / decay_s)


def overlap_add(block: np.ndarray, carry: np.ndarray, start: int, pulse: np.ndarray) -> np.ndarray:
    """Add `pulse` into `block` at `start`; the part beyond the block goes into `carry`.

    Returns the (possibly grown) carry array, whose index 0 corresponds to the first
    sample of the NEXT block. This keeps transients continuous across block boundaries.
    """
    n = len(block)
    end = start + len(pulse)
    inside = min(end, n) - start
    if inside > 0:
        block[start:start + inside] += pulse[:inside]
    if end > n:
        spill = pulse[max(inside, 0):]
        off = max(start - n, 0)
        need = off + len(spill)
        if len(carry) < need:
            carry = np.concatenate([carry, np.zeros(need - len(carry))])
        carry[off:off + len(spill)] += spill
    return carry


def apply_sensor_model(values: np.ndarray, noise: np.ndarray, noise_std: float, bias: float,
                       resolution: float, lo: float, hi: float) -> np.ndarray:
    """Ideal value -> reading: offset, additive noise, ADC quantisation, range saturation."""
    out = values + bias + noise * noise_std
    if resolution > 0:
        out = np.round(out / resolution) * resolution
    return np.clip(out, lo, hi)


def sensor_reading(value: float, z: float, noise_std: float, bias: float, resolution: float,
                   lo: float, hi: float) -> float:
    out = value + bias + z * noise_std
    if resolution > 0:
        out = round(out / resolution) * resolution
    return min(max(out, lo), hi)


def phase_crossings(theta_prev: float, theta: np.ndarray) -> np.ndarray:
    """Indices where theta crosses a multiple of 2*pi (one event per revolution of that order)."""
    k = np.floor(np.concatenate([[theta_prev], theta]) / TWO_PI)
    return np.nonzero(np.diff(k) > 0)[0]
