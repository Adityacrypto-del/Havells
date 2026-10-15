"""Stateful synthetic BLDC mixer-grinder engine.

One engine instance = one simulated motor over time. It advances in fixed 0.1 s
blocks; each block runs a torque/electrical/thermal model at the physics rate,
emits controller-rate ("slow") readings, then synthesises the fast waveforms
(3-axis vibration, phase current) for the same interval. The offline dataset
generator and the real-time simulator both drive this class, so they produce the
same signals and schema.

Random numbers come from three independent streams derived from one seed:
physics, sensor noise, and sensor-fault injection. Draw counts per block do not
depend on how many blocks a caller requests at once, so a recording is
bit-for-bit reproducible from its seed regardless of chunking.

Simplified model - NOT a validated motor model. See README "Limitations".
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional, Protocol

import numpy as np

from ..config import MotorInstance, SensorProfile
from ..schema import (FAST_SIGNALS, SLOW_SIGNALS, DataQuality, MotorCondition, OperatingMode,
                      OperatingPhase)
from ..safety.reflex_simulator import ReflexSimulator
from . import signal_models as sm
from .fault_injection import MotorFaultSet, SensorFaultSet

BLOCK_S = 0.1
PHYSICS_RATE_TARGET_HZ = 500
SQRT_2_3 = math.sqrt(2.0 / 3.0)
SQRT_4_3 = math.sqrt(4.0 / 3.0)


@dataclass
class Command:
    t: float                       # engine time (s) at which to apply
    kind: str                      # start | stop | set_speed | set_load | set_mode | fault_on | fault_off |
                                   # sensor_fault_on | sensor_fault_off | trip | reset
    args: dict[str, Any] = field(default_factory=dict)


class CommandSource(Protocol):
    def due(self, t: float) -> list[Command]: ...
    def labels(self, t: float) -> tuple[str, str]: ...


@dataclass
class BlockOutput:
    t_start: float
    t_end: float
    slow: dict[str, np.ndarray]    # columns: t_s, signals, context, gt_*
    fast: dict[str, np.ndarray]    # columns: t_s, fast signals
    events: list[dict[str, Any]]
    vibration_block_rms_g: float


class MotorEngine:
    def __init__(
        self,
        motor: MotorInstance,
        sensors: SensorProfile,
        seed: int,
        *,
        run_id: str,
        start_time: Optional[datetime] = None,
        ambient_c: float = 30.0,
        initial_winding_temp_c: Optional[float] = None,
        mode: str = OperatingMode.WET_GRINDING.value,
        load_level: str = "medium",
        safety: Optional[ReflexSimulator] = None,
    ) -> None:
        self.motor, self.sensors, self.seed, self.run_id = motor, sensors, int(seed), run_id
        self.start_time = start_time or datetime(2026, 1, 1, tzinfo=timezone.utc)
        ss = np.random.SeedSequence(int(seed))
        phys_ss, sensor_ss, fault_ss = ss.spawn(3)
        self.rng = np.random.default_rng(phys_ss)
        self.rng_sensor = np.random.default_rng(sensor_ss)
        self.rng_fault = np.random.default_rng(fault_ss)

        P = motor.params
        e, m, ld, th, v = P["electrical"], P["mechanical"], P["load"], P["thermal"], P["vibration"]
        self.e, self.m, self.ld, self.th, self.v = e, m, ld, th, v
        self.mode_effects = P["mode_effects"]
        self.w_rated = sm.rpm_to_rad_s(m["rated_rpm"])

        # ---- rates
        self.fs = sensors.fast_rate_hz
        self.slow_rate = sensors.slow_rate_hz
        self.k_sub = max(1, math.ceil(PHYSICS_RATE_TARGET_HZ / self.slow_rate))
        self.phys_rate = self.slow_rate * self.k_sub
        self.dt = 1.0 / self.phys_rate
        self.n_fast = int(round(self.fs * BLOCK_S))
        self.n_slow = int(round(self.slow_rate * BLOCK_S))
        self.n_phys = self.n_slow * self.k_sub
        self.slow_hold_every = {
            s: max(1, int(round(self.slow_rate / sensors.signals[s].rate_hz))) for s in SLOW_SIGNALS
        }

        # ---- per-recording variation (physics stream)
        self.ambient_c = float(ambient_c)
        self.mains_v = e["mains_voltage_rms_v"] * (1.0 + 0.015 * self.rng.standard_normal())
        self.vib_phase = self.rng.uniform(0, 2 * math.pi, size=(3, 4))       # axis x component
        self.elec_phase0 = self.rng.uniform(0, 2 * math.pi)

        # ---- per-recording sensor offsets (sensor stream)
        self.bias = {
            s: sensors.signals[s].bias_sigma * self.rng_sensor.standard_normal() for s in FAST_SIGNALS + SLOW_SIGNALS
        }
        ranges = {s: sensors.signals[s].range for s in FAST_SIGNALS + SLOW_SIGNALS}
        self.faults = MotorFaultSet()
        self.sensor_faults = SensorFaultSet(self.rng_fault, ranges)
        self.safety = safety
        if self.safety is not None:
            self.safety.signal_ranges = {s: ranges[s] for s in SLOW_SIGNALS}

        # ---- state
        self.t = 0.0
        self.omega = 0.0
        self.ref = 0.0
        self.cmd_target = 0.0
        self.ramp_rate = self.w_rated / 1.2
        self.integ = 0.0
        self.drive_on = False
        self.tripped = False
        self.phase = OperatingPhase.OFF
        self.mode = OperatingMode(mode).value
        self.load_level = load_level
        self.load_base = float(ld["levels"][load_level])
        self.load_ou = 0.0
        self.impact_state = 0.0
        self.run_start_t: Optional[float] = None
        tw0 = self.ambient_c if initial_winding_temp_c is None else float(initial_winding_temp_c)
        self.t_wind = tw0
        self.t_ctrl = self.ambient_c + 0.6 * (tw0 - self.ambient_c)
        self.ntc_w, self.ntc_c = self.t_wind, self.t_ctrl
        self.vdc = math.sqrt(2) * self.mains_v - e["rectifier_drop_v"]
        self.i_dc_last = 0.0
        self.theta = 0.0
        self.i_last = 0.0
        self.lf_last = self.load_base
        self.slow_index = 0
        self.last_reading: dict[str, float] = {}
        self._held: dict[str, float] = {}
        self._carry = [np.zeros(0) for _ in range(3)]
        self._shocks: list[tuple[float, float]] = []
        self.events: list[dict[str, Any]] = []      # pending; drained by each step_block()

    # ------------------------------------------------------------------ helpers
    @property
    def rpm(self) -> float:
        return sm.rad_s_to_rpm(self.omega)

    def _event(self, t: float, type_: str, message: str, severity: str = "info", **data: Any) -> None:
        self.events.append({"t": round(t, 4), "type": type_, "severity": severity, "message": message, "data": data})

    def _set_phase(self, phase: OperatingPhase, t: float) -> None:
        if phase != self.phase:
            self._event(t, "state_change", f"{self.phase.value} -> {phase.value}", previous=self.phase.value, state=phase.value)
            self.phase = phase

    def timestamp(self, t: float) -> datetime:
        return self.start_time + timedelta(seconds=t)

    # ----------------------------------------------------------------- commands
    def apply(self, cmd: Command, t: Optional[float] = None) -> None:
        t = self.t if t is None else t
        k, a = cmd.kind, cmd.args
        if k == "start":
            if self.tripped:
                self._event(t, "start_rejected", "start ignored: simulated trip is latched; manual reset required", "warning")
                return
            target = sm.rpm_to_rad_s(float(a["target_rpm"]))
            ramp_s = float(a.get("ramp_s", 1.2))
            self.drive_on, self.cmd_target, self.integ = True, target, 0.0
            self.ramp_rate = max(target, self.w_rated * 0.5) / max(ramp_s, 0.05)
            self.run_start_t = t
            self._set_phase(OperatingPhase.STARTUP, t)
            self._event(t, "motor_start", f"start to {a['target_rpm']:.0f} rpm", target_rpm=a["target_rpm"])
        elif k == "set_speed":
            self.cmd_target = sm.rpm_to_rad_s(float(a["target_rpm"]))
            self.ramp_rate = self.w_rated / float(a.get("ramp_s", 1.0))
            if self.drive_on and self.phase == OperatingPhase.STEADY:
                self._set_phase(OperatingPhase.SPEED_CHANGE, t)
            self._event(t, "speed_command", f"speed set to {a['target_rpm']:.0f} rpm", target_rpm=a["target_rpm"])
        elif k == "set_load":
            self.load_level = a.get("level", self.load_level)
            self.load_base = float(a["factor"]) if "factor" in a else float(self.ld["levels"][self.load_level])
            self._event(t, "load_change", f"load level {self.load_level} ({self.load_base:.2f})", level=self.load_level)
        elif k == "set_mode":
            self.mode = OperatingMode(a["mode"]).value
            self._event(t, "mode_change", f"mode {self.mode}", mode=self.mode)
        elif k == "stop":
            if self.drive_on:
                self.drive_on, self.cmd_target, self.run_start_t = False, 0.0, None
                self._set_phase(OperatingPhase.SHUTDOWN, t)
                self._event(t, "motor_stop", "stop command")
        elif k == "fault_on":
            self.faults.on(a["type"], t, a.get("params", {}), a.get("ramp_s", 0.0))
            if a["type"] == "jam":
                self._shocks.append((t, min(1.0, a.get("params", {}).get("jam_torque_nm", 1.0))))
            self._event(t, "fault_injected", f"motor fault {a['type']} injected", "warning",
                        fault=a["type"], params=a.get("params", {}), ramp_s=a.get("ramp_s", 0.0))
        elif k == "fault_off":
            if self.faults.off(a["type"]):
                self._event(t, "fault_cleared", f"motor fault {a['type']} cleared", fault=a["type"])
        elif k == "sensor_fault_on":
            self.sensor_faults.on(a["type"], a["channels"], t, a.get("params", {}))
            self._event(t, "sensor_fault_injected", f"sensor fault {a['type']} on {','.join(a['channels'])}", "warning",
                        fault=a["type"], channels=a["channels"], params=a.get("params", {}))
        elif k == "sensor_fault_off":
            if self.sensor_faults.off(a["type"], t):
                self._event(t, "sensor_fault_cleared", f"sensor fault {a['type']} cleared", fault=a["type"])
        elif k == "trip":
            self._trip(t, a.get("rule", "manual_emergency"), a.get("message", "simulated emergency stop"))
        elif k == "reset":
            self.reset(t)
        else:
            raise ValueError(f"unknown command {k!r}")

    def _trip(self, t: float, rule: str, message: str) -> None:
        if self.tripped:
            return
        self.tripped, self.drive_on, self.cmd_target, self.run_start_t = True, False, 0.0, None
        if self.safety is not None and not self.safety.tripped:
            self.safety.tripped, self.safety.trip_rule, self.safety.trip_t = True, rule, t
        self._set_phase(OperatingPhase.TRIPPED, t)
        self._event(t, "simulated_trip", message, "emergency", rule=rule,
                    note="software simulation only - not hardware protection")

    def reset(self, t: Optional[float] = None) -> None:
        """Manual reset after a simulated trip. Never restarts the motor by itself."""
        t = self.t if t is None else t
        if not self.tripped:
            return
        self.tripped = False
        if self.safety is not None:
            self.safety.reset()
        self._set_phase(OperatingPhase.SHUTDOWN if self.omega > 10 else OperatingPhase.OFF, t)
        self._event(t, "manual_reset", "simulated trip reset by manual action")

    # -------------------------------------------------------------- simulation
    def step_block(self, source: Optional[CommandSource] = None) -> BlockOutput:
        e, m, ld, th = self.e, self.m, self.ld, self.th
        t0 = self.t
        dt, k_sub = self.dt, self.k_sub
        n_phys, n_slow, n_fast = self.n_phys, self.n_slow, self.n_fast

        # Pre-draw this block's random numbers (fixed counts -> chunking-invariant).
        z_load = self.rng.standard_normal(n_phys)
        n_imp_draw = self.rng.poisson(max(self.mode_effects[self.mode]["impact_rate_hz"], 0.0) * BLOCK_S)
        imp_t = np.sort(self.rng.uniform(t0, t0 + BLOCK_S, size=n_imp_draw))
        imp_a = self.rng.uniform(0.4, 1.0, size=n_imp_draw)
        z_slow = self.rng_sensor.standard_normal((n_slow, len(SLOW_SIGNALS)))
        z_broad = self.rng.standard_normal((3, n_fast))
        z_fast = self.rng_sensor.standard_normal((len(FAST_SIGNALS), n_fast))

        mode_fx = self.mode_effects[self.mode]
        kp, ki = m["speed_kp"], m["speed_ki"]
        kt, ke, J = e["kt_nm_per_a"], e["ke_v_s_per_rad"], m["inertia_kg_m2"]
        i_lim, r0, alpha = e["current_limit_a"], e["phase_resistance_ohm"], e["copper_temp_coeff_per_c"]
        t_rated_load = ld["rated_load_torque_nm"]
        v_peak = math.sqrt(2) * self.mains_v - e["rectifier_drop_v"]

        omega_arr = np.empty(n_phys)
        i_arr = np.empty(n_phys)
        lf_arr = np.empty(n_phys)
        slow_rows: dict[str, list] = {c: [] for c in ("t_s", *SLOW_SIGNALS, "operating_phase", "operating_mode",
                                                       "run_time_s", "gt_motor_condition", "gt_sensor_condition",
                                                       "gt_load_factor", "gt_load_torque_nm", "gt_winding_temp_c",
                                                       "gt_rpm", "_drop")}
        acc_idc = acc_i2 = acc_vdc = acc_imains = 0.0
        imp_ptr = 0
        omega_prev_block, i_prev_block, lf_prev_block, theta_prev = self.omega, self.i_last, self.lf_last, self.theta

        for k in range(n_phys):
            t_now = t0 + k * dt
            if k % k_sub == 0 and source is not None:
                for cmd in source.due(t_now + 1e-9):
                    self.apply(cmd, cmd.t)
            # speed reference ramp (soft start / speed change)
            if self.drive_on:
                if self.ref < self.cmd_target:
                    self.ref = min(self.cmd_target, self.ref + self.ramp_rate * dt)
                else:
                    self.ref = max(self.cmd_target, self.ref - self.ramp_rate * dt)
            else:
                self.ref = self.omega
            # load: base level + mode bias + OU fluctuation + impacts (dry grinding) + overload fault
            self.load_ou = sm.ou_step(self.load_ou, 0.3, mode_fx["load_noise"], dt, z_load[k])
            self.impact_state *= math.exp(-dt / 0.02)
            while imp_ptr < len(imp_t) and imp_t[imp_ptr] < t_now + dt:
                self.impact_state += 0.25 * imp_a[imp_ptr]
                imp_ptr += 1
            lf = self.faults.load_factor(self.load_base + mode_fx["load_bias"], t_now) + self.load_ou + self.impact_state
            lf = max(lf, 0.0)
            wr = self.omega / self.w_rated
            t_load = t_rated_load * lf * wr * wr
            t_jam = self.faults.jam_torque(t_now)
            spinning = 1.0 if self.omega > 1e-3 else 0.0
            t_fric = (spinning * (m["coulomb_friction_nm"] + self.faults.extra_friction(t_now))
                      + m["viscous_friction_nm_s"] * self.omega + m["windage_coeff_nm_s2"] * self.omega ** 2)
            r_hot = r0 * (1.0 + alpha * (self.t_wind - 25.0))
            if self.drive_on:
                err = self.ref - self.omega
                self.integ = min(max(self.integ + ki * err * dt, 0.0), i_lim)
                i_vmax = max(0.0, (self.vdc - ke * self.omega) / (2.0 * r_hot))
                i = min(max(kp * err + self.integ, 0.0), i_lim, i_vmax)
            else:
                self.integ, i = 0.0, 0.0
            t_motor = kt * i
            net = t_motor - t_load - t_fric - t_jam
            self.omega = max(0.0, self.omega + net / J * dt)

            # electrical power flow
            p_cu = 2.0 * r_hot * i * i
            p_inv = (e["inverter_loss_w_per_a2"] * i * i + e["inverter_fixed_loss_w"]) if self.drive_on else 0.0
            p_dc = t_motor * self.omega + p_cu + p_inv
            self.vdc = v_peak - 0.5 * e["dc_bus_capacitor_ripple_v_per_a"] * self.i_dc_last
            i_dc = p_dc / self.vdc
            self.i_dc_last = i_dc
            p_in = p_dc / 0.97 + 1.5
            i_mains = p_in / (self.mains_v * e["power_factor"])

            # thermal network (winding hot spot + controller heatsink), fan cooling ~ speed
            cf = self.faults.cooling_factor(t_now)
            wr = self.omega / self.w_rated
            p_w = p_cu + th["iron_loss_w_at_rated"] * wr ** 1.5 + 0.5 * t_fric * self.omega
            r_w = th["winding_r_th_still_c_per_w"] / (0.6 + 0.4 * cf) / (1.0 + cf * th["fan_cooling_gain"] * wr)
            self.t_wind = sm.thermal_step(self.t_wind, p_w, r_w, th["winding_heat_capacity_j_per_c"], self.ambient_c, dt)
            r_c = th["controller_r_th_c_per_w"] / (1.0 + 0.8 * cf * wr)
            self.t_ctrl = sm.thermal_step(self.t_ctrl, p_inv, r_c, th["controller_heat_capacity_j_per_c"], self.ambient_c, dt)
            self.ntc_w = sm.lag_step(self.ntc_w, self.t_wind, self.sensors.signals["winding_temp_c"].lag_s, dt)
            self.ntc_c = sm.lag_step(self.ntc_c, self.t_ctrl, self.sensors.signals["controller_temp_c"].lag_s, dt)

            omega_arr[k], i_arr[k], lf_arr[k] = self.omega, i, lf
            acc_idc += i_dc
            acc_i2 += i * i
            acc_vdc += self.vdc
            acc_imains += i_mains

            # phase transitions
            t_after = t_now + dt
            if self.phase in (OperatingPhase.STARTUP, OperatingPhase.SPEED_CHANGE):
                if self.ref == self.cmd_target and abs(self.omega - self.cmd_target) < 0.03 * max(self.cmd_target, 1.0):
                    self._set_phase(OperatingPhase.STEADY, t_after)
            elif self.phase == OperatingPhase.SHUTDOWN and self.omega < 10.0:
                self._set_phase(OperatingPhase.OFF, t_after)

            if (k + 1) % k_sub:
                continue
            # ---------------- controller-rate sample at t_after
            true = {
                "rpm": sm.rad_s_to_rpm(self.omega),
                # the controller's current speed request (ramped during soft start / speed changes)
                "target_rpm": sm.rad_s_to_rpm(self.ref) if self.drive_on else 0.0,
                "dc_bus_voltage_v": acc_vdc / k_sub,
                "dc_bus_current_a": acc_idc / k_sub,
                "phase_current_rms_a": math.sqrt(acc_i2 / k_sub) * SQRT_2_3,
                "mains_voltage_v": self.mains_v,
                "mains_current_a": acc_imains / k_sub,
                "winding_temp_c": self.ntc_w,
                "controller_temp_c": self.ntc_c,
            }
            acc_idc = acc_i2 = acc_vdc = acc_imains = 0.0
            j = len(slow_rows["t_s"])
            meas: dict[str, float] = {}
            for si, s in enumerate(SLOW_SIGNALS):
                spec = self.sensors.signals[s]
                if self.slow_index % self.slow_hold_every[s] and s in self._held:
                    val = self._held[s]
                elif s == "target_rpm":
                    val = round(true[s])
                elif s == "rpm" and true[s] < 60.0:
                    val = 0.0                       # no Hall edges -> exactly zero
                else:
                    val = sm.sensor_reading(true[s], z_slow[j, si], spec.noise_std, self.bias[s],
                                            spec.resolution, spec.range[0], spec.range[1])
                self._held[s] = val
                meas[s] = self.sensor_faults.apply_slow(s, val, t_after)
            self.slow_index += 1
            dropped = self.sensor_faults.in_gap(t_after)
            run_time = (t_after - self.run_start_t) if (self.run_start_t is not None and self.drive_on) else 0.0
            if self.safety is not None and not dropped:
                for act in self.safety.on_slow_sample(t_after, meas, run_time, self.drive_on):
                    self._safety_action(act)
            motor_cond, sensor_cond = source.labels(t_after) if source is not None else (
                MotorCondition.NORMAL.value, DataQuality.VALID.value)
            slow_rows["t_s"].append(t_after)
            for s in SLOW_SIGNALS:
                slow_rows[s].append(meas[s])
            slow_rows["operating_phase"].append(self.phase.value)
            slow_rows["operating_mode"].append(self.mode)
            slow_rows["run_time_s"].append(run_time)
            slow_rows["gt_motor_condition"].append(motor_cond)
            slow_rows["gt_sensor_condition"].append(sensor_cond)
            slow_rows["gt_load_factor"].append(lf)
            slow_rows["gt_load_torque_nm"].append(t_load + t_jam)
            slow_rows["gt_winding_temp_c"].append(self.t_wind)
            slow_rows["gt_rpm"].append(true["rpm"])
            slow_rows["_drop"].append(dropped)
            if not dropped:
                self.last_reading = dict(meas)

        self.i_last, self.lf_last = i_arr[-1], lf_arr[-1]
        t1 = t0 + n_phys * dt
        fast = self._synthesise_fast(t0, omega_prev_block, i_prev_block, lf_prev_block, theta_prev,
                                     omega_arr, i_arr, lf_arr, imp_t, imp_a, z_broad, z_fast)
        # vibration rule on measured data (AC magnitude over the block)
        vib = np.stack([fast[s] for s in ("vibration_x_g", "vibration_y_g", "vibration_z_g")])
        with np.errstate(invalid="ignore"):
            ac = vib - np.nanmean(vib, axis=1, keepdims=True) if np.isfinite(vib).any() else vib
            vib_rms = float(np.sqrt(np.nansum(np.nanmean(ac ** 2, axis=1)))) if np.isfinite(ac).any() else math.nan
        if self.safety is not None and not self.sensor_faults.in_gap(t1 - 1e-9):
            for act in self.safety.on_vibration_block(t1, vib_rms, self.rpm, self.drive_on):
                self._safety_action(act)

        # drop samples lost in timestamp gaps
        slow = {k_: np.asarray(v_) for k_, v_ in slow_rows.items()}
        keep = ~slow.pop("_drop").astype(bool)
        slow = {k_: v_[keep] for k_, v_ in slow.items()}
        gap = self.sensor_faults.gap_mask(fast["t_s"])
        if gap.any():
            fast = {k_: v_[~gap] for k_, v_ in fast.items()}
        self.sensor_faults.prune(t1)
        self.t = t1
        # hand over every pending event, including ones raised by commands applied between blocks
        events, self.events = self.events, []
        return BlockOutput(t0, t1, slow, fast, events, vib_rms)

    def _safety_action(self, act) -> None:
        if act.kind == "trip":
            self._trip(act.t, act.rule, act.message)
        else:
            self._event(act.t, "safety_warning", act.message, "warning", rule=act.rule, value=act.value)

    def _synthesise_fast(self, t0, w0, i0, lf0, theta_prev, omega_arr, i_arr, lf_arr, imp_t, imp_a, z_broad, z_fast):
        v, fs, n = self.v, self.fs, self.n_fast
        t_fast = t0 + (np.arange(n) + 1) / fs
        t_phys = t0 + np.arange(len(omega_arr) + 1) * self.dt
        w = np.interp(t_fast, t_phys, np.concatenate([[w0], omega_arr]))
        cur = np.interp(t_fast, t_phys, np.concatenate([[i0], i_arr]))
        lf = np.interp(t_fast, t_phys, np.concatenate([[lf0], lf_arr]))
        theta = theta_prev + np.cumsum(w) / fs
        self.theta = float(theta[-1] % (2 * math.pi * 1e6))  # keep bounded but continuous in 2*pi multiples
        wr = w / self.w_rated
        wr2 = wr * wr
        u = v["residual_unbalance_g_at_rated"]
        mult = self.faults.unbalance_multiplier(t_fast)
        a1 = u * mult * wr2
        gains = (v["axis_gain"]["x"], v["axis_gain"]["y"], v["axis_gain"]["z"])
        ph = self.vib_phase
        blades = int(self.m["blade_count"])
        bp = v["blade_pass_g_per_load"] * lf * wr2
        axes = []
        for ax in range(3):
            # x/y see the rotating unbalance force in quadrature; z (axial) sees a smaller projection
            p1 = ph[0, 0] - (math.pi / 2 if ax == 1 else 0.0) + (ph[2, 0] if ax == 2 else 0.0)
            sig = (a1 * np.sin(theta + p1)
                   + v["harmonic_2x_ratio"] * u * wr2 * np.sin(2 * theta + ph[ax, 1])
                   + v["harmonic_3x_ratio"] * u * wr2 * np.sin(3 * theta + ph[ax, 2])
                   + bp * np.sin(blades * theta + ph[ax, 3])
                   + v["broadband_noise_g"] * wr * (1.0 + 0.5 * lf) * z_broad[ax])
            axes.append(gains[ax] * sig)
        # carry-over transients from the previous block
        for ax in range(3):
            c = self._carry[ax]
            if len(c):
                take = min(len(c), n)
                axes[ax][:take] += c[:take]
                self._carry[ax] = c[take:]
        # jar-content impacts (dry grinding / chutney): broadband decaying bursts
        imp_g = self.mode_effects[self.mode]["impact_g"]
        if imp_g > 0 and len(imp_t):
            dirs = (1.0, 0.8, 0.6)
            for ti, ai in zip(imp_t, imp_a):
                amp = imp_g * ai * min(1.0, wr[min(int((ti - t0) * fs), n - 1)])
                if amp <= 0:
                    continue
                start = int((ti - t0) * fs)
                L = int(0.04 * fs)
                noise = self.rng.standard_normal((3, L))     # independent paths per axis
                for ax in range(3):
                    pulse = sm.burst_kernel(fs, 0.008, 0.04, noise[ax] * amp * dirs[ax])
                    self._carry[ax] = sm.overlap_add(axes[ax], self._carry[ax], start, pulse)
        # jam shock: one-axis-dominant burst at jam onset
        for ts, a in [s for s in self._shocks if t0 <= s[0] < t0 + BLOCK_S]:
            start = int((ts - t0) * fs)
            L = int(0.15 * fs)
            noise = self.rng.standard_normal((3, L))
            for ax, d in enumerate((1.0, 0.4, 0.2)):
                pulse = sm.burst_kernel(fs, 0.03, 0.15, noise[ax] * 1.5 * a * d)
                self._carry[ax] = sm.overlap_add(axes[ax], self._carry[ax], start, pulse)
        self._shocks = [s for s in self._shocks if s[0] >= t0 + BLOCK_S]
        # bearing-degradation signature: impacts at BPFO order exciting a resonance
        amp_b = self.faults.bearing_impact_g(t_fast)
        if amp_b.any():
            order = v["bearing_bpfo_order"]
            idx = sm.phase_crossings(order * theta_prev, order * theta)
            if len(idx):
                imp = np.zeros(n)
                hit = self.rng.random(len(idx)) < v["bearing_impact_probability"]   # early defects impact intermittently
                imp[idx] = hit * amp_b[idx] * (1.0 + 0.25 * self.rng.standard_normal(len(idx))) * (0.5 + 0.5 * wr[idx])
                kern = sm.ring_kernel(fs, v["bearing_resonance_hz"], v["bearing_ring_decay_s"], 0.012)
                resp = np.convolve(imp, kern)
                for ax, d in enumerate((1.0, 0.8, 0.35)):
                    self._carry[ax] = sm.overlap_add(axes[ax], self._carry[ax], 0, resp * d)

        # phase current: electrical fundamental, amplitude from the torque-producing current,
        # with a small 1x load modulation when the rotor is unbalanced (MCSA-style sideband)
        elec = self.e["pole_pairs"] * theta + self.elec_phase0
        mod = 1.0 + 0.02 * (mult - 1.0) * wr2 * np.sin(theta + ph[0, 0])
        i_phase = cur * SQRT_4_3 * mod * np.sin(elec)

        ideal = {"vibration_x_g": axes[0], "vibration_y_g": axes[1],
                 "vibration_z_g": axes[2] + self.sensors.signals["vibration_z_g"].gravity_g,
                 "phase_current_a": i_phase}
        out: dict[str, np.ndarray] = {"t_s": t_fast}
        for si, s in enumerate(FAST_SIGNALS):
            spec = self.sensors.signals[s]
            out[s] = sm.apply_sensor_model(ideal[s], z_fast[si], spec.noise_std, self.bias[s],
                                           spec.resolution, spec.range[0], spec.range[1])
        self.sensor_faults.apply_fast({s: out[s] for s in FAST_SIGNALS}, t_fast)
        return out


def make_safety(rules: dict[str, Any] | None) -> Optional[ReflexSimulator]:
    return ReflexSimulator(rules) if rules else None


__all__ = ["BLOCK_S", "Command", "CommandSource", "BlockOutput", "MotorEngine", "make_safety"]
