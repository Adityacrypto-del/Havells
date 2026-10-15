"""Continuous real-time SYNTHETIC motor simulator.

Keeps ONE MotorEngine alive (so temperature, wear and trips carry over between
uses), runs a continuous "usage program" of sessions (start -> run -> stop -> idle),
applies scheduled or manually injected scenarios, runs the shared data-quality
checks and feature extraction on every window, and sends one telemetry batch per
window to the backend. High-rate waveforms stay local except for snapshots around
trips / failed-sensor events.

    python -m havells_monitor.synthetic_data.realtime_simulator --config config/simulator.yaml
    python -m havells_monitor.synthetic_data.realtime_simulator --scenario jar_jam --time-scale 5

Simulated trips are software events only - never a substitute for hardware protection.
"""
from __future__ import annotations

import argparse
import math
import queue
import signal
import threading
import time
from collections import deque
from datetime import datetime, timezone
from typing import Any, Optional

import numpy as np

from ..config import Configs, load_configs, load_yaml, resolve_path
from ..processing.data_quality import DataQualityMonitor
from ..processing.feature_extraction import extract_features
from ..safety.reflex_simulator import ReflexSimulator
from ..schema import (FAST_SIGNALS, SCHEMA_VERSION, SLOW_SIGNALS, UNITS, DataQuality, FAULT_TYPE_TO_CONDITION,
                      MotorCondition, OperatingPhase, Severity, utc_iso)
from .motor_state import BLOCK_S, Command, MotorEngine
from .scenario_scheduler import (FaultInterval, RecordingPlan, ScenarioScheduler, SensorFaultInterval, build_plan,
                                 scenario_catalog)
from .transport import CallableSink, HttpSink, NullSink, RunPersistence, Sink


def _clean(v: Any) -> Any:
    """Make a value JSON-safe: numpy scalars -> Python, NaN/inf -> None, recursively."""
    if isinstance(v, (float, np.floating)):
        return None if not math.isfinite(float(v)) else round(float(v), 6)
    if isinstance(v, np.integer):
        return int(v)
    if isinstance(v, np.bool_):
        return bool(v)
    if isinstance(v, dict):
        return {str(k): _clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, np.ndarray)):
        return [_clean(x) for x in v]
    return v


class RealtimeSimulator:
    """Thread-safe: control methods enqueue commands; the loop applies them between windows."""

    def __init__(self, cfg: dict[str, Any], sink: Optional[Sink] = None, *, configs: Optional[Configs] = None,
                 raw_sink: Optional[Sink] = None) -> None:
        self.cfg = cfg
        self.configs = configs or load_configs(cfg)
        self.catalog = scenario_catalog(self.configs.scenarios, include_combined=True)
        self.motor = self.configs.motors[cfg.get("motor_id", "MOTOR_001")]
        self.sink = sink if sink is not None else self._default_sink()
        # Raw full-rate telemetry for the backend data pipeline (pipeline.contract.RawTelemetryBatch).
        # (the default HTTP raw sink only applies with the default transport; a caller-supplied sink means
        #  the caller owns transport, e.g. tests or the in-process backend which passes raw_sink explicitly)
        self.raw_sink = raw_sink if raw_sink is not None else (self._default_raw_sink() if sink is None else None)
        self.window_blocks = max(1, int(round(float(cfg.get("window_s", 0.5)) / BLOCK_S)))
        self.time_scale = float(cfg.get("time_scale", 1.0))
        self.seed = int(cfg.get("seed", 42))
        self._cmds: "queue.Queue[tuple[str, dict[str, Any]]]" = queue.Queue()
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._paused = threading.Event()
        self.engine: Optional[MotorEngine] = None
        self.status: dict[str, Any] = {"state": "stopped"}
        self.latest_batch: Optional[dict[str, Any]] = None

    # ------------------------------------------------------------------ setup
    def _default_sink(self) -> Sink:
        tr = self.cfg.get("transport", {})
        if tr.get("kind", "http") == "http":
            return HttpSink(tr["url"], timeout_s=tr.get("timeout_s", 2.0),
                            buffer_dir=resolve_path(tr.get("buffer_dir", "runs/live/buffer")),
                            max_buffer_batches=tr.get("max_buffer_batches", 20000))
        return NullSink()

    def _default_raw_sink(self) -> Optional[Sink]:
        tr = self.cfg.get("transport", {})
        if tr.get("kind", "http") == "http" and tr.get("raw_url"):
            return HttpSink(tr["raw_url"], timeout_s=tr.get("timeout_s", 2.0),
                            buffer_dir=resolve_path(tr.get("buffer_dir", "runs/live/buffer")) / "raw",
                            max_buffer_batches=tr.get("max_buffer_batches", 20000))
        return None

    def _init_run(self) -> None:
        now = datetime.now(timezone.utc).replace(microsecond=0)
        self.session_id = f"LIVE_{self.motor.motor_id}_{now.strftime('%Y%m%dT%H%M%SZ')}"
        self.rng = np.random.default_rng(np.random.SeedSequence([self.seed, 7]))
        safety = ReflexSimulator(self.configs.safety_rules)
        ambient = float(self.rng.uniform(*self.motor.params["thermal"]["ambient_c_range"]))
        self.engine = MotorEngine(self.motor, self.configs.sensors, self.seed, run_id=self.session_id, start_time=now,
                                  ambient_c=ambient, initial_winding_temp_c=ambient, safety=safety)
        self.scheduler = ScenarioScheduler()
        self.dq = DataQualityMonitor(self.configs.sensors)
        self.dq.settings["pole_pairs"] = self.motor.params["electrical"]["pole_pairs"]
        self.seq = 0
        self.session_n = 0
        self.plan: Optional[RecordingPlan] = None
        self.session_end_t: Optional[float] = None
        self.idle_until = 1.0
        self.next_scenario: Optional[str] = self.cfg.get("initial_scenario")
        self.auto = sorted(self.cfg.get("auto_scenarios") or [], key=lambda a: a["after_s"])
        self.sim_events: list[dict[str, Any]] = []
        self.pending_reset_t: Optional[float] = None
        snap = self.cfg.get("snapshots", {})
        self.snap_cfg = snap
        ring_blocks = int(math.ceil((snap.get("pre_trigger_s", 1.0) + snap.get("post_trigger_s", 0.5)) / BLOCK_S)) + 1
        self.ring: deque = deque(maxlen=ring_blocks)
        self.pending_snapshot: Optional[dict[str, Any]] = None
        self.last_snapshot_t = -1e9
        pers = self.cfg.get("persistence", {})
        self.persist = RunPersistence(resolve_path(pers.get("dir", "runs/live")), self.session_id) if pers.get("enabled", True) else None
        if self.persist:
            self.persist.write_meta({"session_id": self.session_id, "motor_id": self.motor.motor_id, "seed": self.seed,
                                     "started_at": utc_iso(now), "schema_version": SCHEMA_VERSION, "synthetic": True,
                                     "config": self.cfg, "motor_variation": self.motor.variation, "verified": False})
        self.run_id = f"{self.session_id}_IDLE"
        self.run_origin = 0.0
        self.raw_seq = 0
        self._raw_run: Optional[str] = None
        self.latest_tail: dict[str, list[float]] = {}

    # ---------------------------------------------------------------- control
    def start(self, *, background: bool = True) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._paused.clear()
        self._init_run()
        self._sim_event("simulator_started", f"simulator started (seed {self.seed}, motor {self.motor.motor_id})")
        if background:
            self._thread = threading.Thread(target=self._loop, name="realtime-simulator", daemon=True)
            self._thread.start()
        else:
            self._loop()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._paused.clear()
        if self._thread and self._thread.is_alive() and threading.current_thread() is not self._thread:
            self._thread.join(timeout)
        with self._lock:
            self.status["state"] = "stopped"

    def pause(self) -> None:
        self._paused.set()
        self.command("_note", message="simulator paused")

    def resume(self) -> None:
        self._paused.clear()
        self.command("_note", message="simulator resumed")

    def command(self, name: str, **kwargs: Any) -> None:
        """Queue a control command: select_scenario, inject_fault, inject_sensor_fault, clear_faults,
        set_speed, set_load, set_mode, motor_start, motor_stop, emergency_trip, reset, set_time_scale."""
        self._cmds.put((name, kwargs))

    @property
    def running(self) -> bool:
        return bool(self._thread and self._thread.is_alive())

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            st = dict(self.status)
        st["sink"] = dict(getattr(self.sink, "stats", {}))
        st["paused"] = self._paused.is_set()
        return st

    # ------------------------------------------------------------- internals
    def _sim_event(self, type_: str, message: str, severity: str = "info", **data: Any) -> None:
        t = self.engine.t if self.engine else 0.0
        self.sim_events.append({"t": t, "type": type_, "severity": severity, "message": message, "data": data})

    def _apply_control(self, name: str, kw: dict[str, Any]) -> None:
        eng, t = self.engine, self.engine.t
        if name == "_note":
            self._sim_event("simulator_" + kw["message"].split()[-1], kw["message"])
        elif name == "select_scenario":
            sc = kw["scenario"]
            if sc not in self.catalog:
                raise ValueError(f"unknown scenario {sc!r}")
            self.next_scenario = sc
            self._sim_event("scenario_selected", f"scenario {sc} selected", scenario=sc)
            if kw.get("immediate", True) and self.plan is not None:
                self._end_session("replaced by manual scenario selection")
                self.idle_until = t
        elif name == "inject_fault":
            ftype = kw["type"]
            delay, dur = float(kw.get("delay_s", 0.0)), kw.get("duration_s")
            t_on = t + delay
            t_off = t_on + float(dur) if dur else math.inf
            self.scheduler.push(Command(t_on, "fault_on", {"type": ftype, "params": kw.get("params", {}),
                                                            "ramp_s": float(kw.get("ramp_s", 0.0))}))
            if dur:
                self.scheduler.push(Command(t_off, "fault_off", {"type": ftype}))
            self.scheduler.add_manual_fault(FaultInterval(ftype, FAULT_TYPE_TO_CONDITION[ftype].value, t_on, t_off,
                                                          float(kw.get("ramp_s", 0.0)), kw.get("params", {})))
            self._sim_event("manual_fault_scheduled", f"{ftype} scheduled at +{delay:.1f}s", fault=ftype, **kw)
        elif name == "inject_sensor_fault":
            ftype, chans = kw["type"], kw["channels"]
            delay, dur = float(kw.get("delay_s", 0.0)), kw.get("duration_s")
            t_on = t + delay
            t_off = t_on + float(dur) if dur else math.inf
            self.scheduler.push(Command(t_on, "sensor_fault_on", {"type": ftype, "channels": chans,
                                                                   "params": kw.get("params", {})}))
            if dur:
                self.scheduler.push(Command(t_off, "sensor_fault_off", {"type": ftype}))
            self.scheduler.add_manual_sensor_fault(SensorFaultInterval(ftype, chans, t_on, t_off, kw.get("params", {})))
            self._sim_event("manual_sensor_fault_scheduled", f"{ftype} on {chans} at +{delay:.1f}s", fault=ftype, **kw)
        elif name == "clear_faults":
            self._clear_faults("manual clear")
        elif name == "set_speed":
            eng.apply(Command(t, "set_speed", {"target_rpm": float(kw["target_rpm"]), "ramp_s": kw.get("ramp_s", 1.0)}))
        elif name == "set_load":
            eng.apply(Command(t, "set_load", {"level": kw["level"]}))
        elif name == "set_mode":
            eng.apply(Command(t, "set_mode", {"mode": kw["mode"]}))
        elif name == "motor_start":
            eng.apply(Command(t, "start", {"target_rpm": float(kw.get("target_rpm", 18500)), "ramp_s": 1.2}))
        elif name == "motor_stop":
            eng.apply(Command(t, "stop", {}))
        elif name == "emergency_trip":
            eng.apply(Command(t, "trip", {"rule": "manual_emergency",
                                           "message": "SIMULATED STOP: manual emergency trip requested"}))
        elif name == "reset":
            eng.reset(t)
            self.pending_reset_t = None
        elif name == "set_time_scale":
            self.time_scale = max(0.0, float(kw["time_scale"]))
            self._wall0, self._sim0 = time.monotonic(), eng.t
        else:
            raise ValueError(f"unknown command {name!r}")

    def _clear_faults(self, why: str) -> None:
        eng, t = self.engine, self.engine.t
        for ftype in list(eng.faults.active):
            eng.apply(Command(t, "fault_off", {"type": ftype}))
            self.scheduler.end_manual_fault(ftype, t)
        for f in list(eng.sensor_faults.faults):
            if f.end_t > t:
                eng.apply(Command(t, "sensor_fault_off", {"type": f.type}))
                self.scheduler.end_manual_sensor_fault(f.type, t)
        self.scheduler._queue = [c for c in self.scheduler._queue
                                 if c.kind not in ("fault_on", "fault_off", "sensor_fault_on", "sensor_fault_off")]

    def _pick_scenario(self) -> str:
        if self.next_scenario:
            sc, self.next_scenario = self.next_scenario, None
            return sc
        while self.auto and self.engine.t >= self.auto[0]["after_s"]:
            return self.auto.pop(0)["scenario"]
        prog = self.cfg.get("program", {})
        weights = {k: v for k, v in prog.get("scenario_weights", {"healthy": 1}).items() if k in self.catalog}
        names = list(weights)
        p = np.array([weights[n] for n in names], dtype=float)
        return str(self.rng.choice(names, p=p / p.sum()))

    def _start_session(self) -> None:
        eng = self.engine
        name = self._pick_scenario()
        prog = self.cfg.get("program", {})
        self.session_n += 1
        dur = float(self.rng.uniform(*prog.get("session_run_s", [40, 90])))
        prefix = name.upper()
        plan = build_plan(name, self.catalog[name], self.motor, self.rng, scenario_id=f"{prefix}_L{self.session_n:04d}",
                          duration_s=dur, variant=int(self.rng.integers(1000)), force_shutdown=True)
        # The motor is persistent: ignore the plan's sampled ambient/initial temperature.
        t0 = eng.t
        shifted = plan.shifted(t0 - plan.start_s + 0.2)
        shifted.commands.insert(0, Command(t0, "set_mode", {"mode": plan.mode}))
        shifted.commands.insert(1, Command(t0, "set_load", {"level": plan.load_level}))
        self.plan = shifted
        self.scheduler.load(shifted)
        self.session_end_t = t0 + (plan.duration_s - plan.start_s) + 0.2
        self.run_id = f"{self.session_id}_S{self.session_n:04d}"
        self.run_origin = round(t0, 6)
        self._sim_event("scenario_start", f"session {self.session_n}: {name} ({plan.severity}), {plan.mode}, "
                        f"{plan.speed_setting_rpm:.0f} rpm, {plan.load_level} load", scenario=name,
                        scenario_id=plan.scenario_id, scenario_severity=plan.severity, run_id=self.run_id,
                        faults=[f.type for f in plan.faults], sensor_faults=[f.type for f in plan.sensor_faults])

    def _end_session(self, why: str) -> None:
        eng = self.engine
        if self.plan is None:
            return
        self._sim_event("scenario_end", f"session {self.session_n} ended: {why}", scenario=self.plan.scenario_name,
                        scenario_id=self.plan.scenario_id, run_id=self.run_id)
        self.scheduler.clear_pending()
        self._clear_faults("session end")
        if eng.drive_on:
            eng.apply(Command(eng.t, "stop", {}))
        self.plan = None
        self.scheduler.plan = None
        prog = self.cfg.get("program", {})
        self.idle_until = eng.t + float(self.rng.uniform(*prog.get("session_off_s", [8, 20])))

    def _program_tick(self) -> None:
        eng = self.engine
        prog = self.cfg.get("program", {})
        if eng.tripped:
            if self.plan is not None:
                self._end_session("simulated trip")
                reset_after = prog.get("simulated_user_reset_after_s", 15.0)
                self.pending_reset_t = eng.t + float(reset_after) if reset_after is not None else None
            if self.pending_reset_t is not None and eng.t >= self.pending_reset_t:
                self._sim_event("simulated_user_reset", "simulated user inspected and pressed reset")
                eng.reset(eng.t)
                self.pending_reset_t = None
            return
        if self.plan is not None and self.session_end_t is not None and eng.t >= self.session_end_t:
            self._end_session("session complete")
        if self.plan is None and prog.get("mode", "continuous") != "manual" and eng.t >= self.idle_until \
                and eng.phase in (OperatingPhase.OFF, OperatingPhase.SHUTDOWN):
            if prog.get("mode", "continuous") == "single" and self.session_n >= 1:
                return
            self._start_session()

    def _loop(self) -> None:
        self._wall0, self._sim0 = time.monotonic(), self.engine.t
        with self._lock:
            self.status["state"] = "running"
        try:
            while not self._stop.is_set():
                if self._paused.is_set():
                    with self._lock:
                        self.status["state"] = "paused"
                    while not self._cmds.empty() and self._paused.is_set():
                        self._drain_commands()
                    time.sleep(0.05)
                    self._wall0, self._sim0 = time.monotonic(), self.engine.t
                    continue
                self._drain_commands()
                self._program_tick()
                batch = self._run_window()
                self.sink.send(batch)
                if self.persist:
                    self.persist.write(batch)
                self._pace()
        finally:
            self._sim_event("simulator_stopped", "simulator stopped")
            try:
                # flush the final stop event
                if self.persist and self.sim_events:
                    self.persist.write(self._run_window(empty=True))
            except Exception:
                pass
            if self.persist:
                self.persist.close()
            with self._lock:
                self.status["state"] = "stopped"

    def _drain_commands(self) -> None:
        while True:
            try:
                name, kw = self._cmds.get_nowait()
            except queue.Empty:
                return
            try:
                self._apply_control(name, kw)
            except Exception as exc:
                self._sim_event("command_rejected", f"{name}: {exc}", "warning", command=name)

    def _pace(self) -> None:
        if self.time_scale <= 0:
            return
        target = self._wall0 + (self.engine.t - self._sim0) / self.time_scale
        while not self._stop.is_set():
            dt = target - time.monotonic()
            if dt <= 0:
                break
            time.sleep(min(dt, 0.05))
            if not self._cmds.empty():
                break

    # ----------------------------------------------------------------- window
    def _run_window(self, empty: bool = False) -> dict[str, Any]:
        eng = self.engine
        t_start = eng.t
        blocks = [] if empty else [eng.step_block(self.scheduler) for _ in range(self.window_blocks)]
        if blocks:
            slow = {k: np.concatenate([b.slow[k] for b in blocks]) for k in blocks[0].slow}
            fast = {k: np.concatenate([b.fast[k] for b in blocks]) for k in blocks[0].fast}
        else:
            slow = {k: np.array([]) for k in ("t_s", *SLOW_SIGNALS, "operating_phase", "operating_mode", "run_time_s")}
            fast = {k: np.array([]) for k in ("t_s", *FAST_SIGNALS)}
        for b in blocks:
            self.ring.append(b.fast)
        meas_slow = {k: slow[k] for k in ("t_s", *SLOW_SIGNALS, "operating_phase", "operating_mode", "run_time_s")}
        meas_fast = {k: fast[k] for k in ("t_s", *FAST_SIGNALS)}
        p = self.motor.params
        if blocks:
            quality = self.dq.check(meas_slow, meas_fast, (t_start, eng.t))
            feats = extract_features(meas_slow, meas_fast, fast_rate_hz=self.configs.sensors.fast_rate_hz,
                                     pole_pairs=p["electrical"]["pole_pairs"], blade_count=p["mechanical"]["blade_count"],
                                     bpfo_order=p["vibration"]["bearing_bpfo_order"])
        else:
            quality = {"label": DataQuality.VALID.value, "channels": {}, "issues": []}
            feats = {}

        # events: engine (state changes, injections, trips) + simulator lifecycle
        raw_events = [e for b in blocks for e in b.events] + self.sim_events
        self.sim_events = []
        raw_events.sort(key=lambda e: e["t"])
        events = [{"timestamp": utc_iso(eng.timestamp(e["t"])), "type": e["type"], "severity": e["severity"],
                   "message": e["message"], "data": _clean(e["data"])} for e in raw_events]

        # snapshot around trips / failed sensors
        snapshot = None
        triggers = set(self.snap_cfg.get("triggers", []))
        if self.snap_cfg.get("enabled", True) and blocks:
            trig = None
            if "trip" in triggers and any(e["type"] == "simulated_trip" for e in raw_events):
                trig = "trip"
            elif "quality_failed" in triggers and any(c["state"] == "FAILED" for c in quality["channels"].values()):
                trig = "quality_failed"
            if trig and (trig == "trip" or (self.pending_snapshot is None and eng.t - self.last_snapshot_t > 10.0)):
                self.pending_snapshot = {"trigger": trig, "ready_t": eng.t + self.snap_cfg.get("post_trigger_s", 0.5)}
            if self.pending_snapshot and eng.t >= self.pending_snapshot["ready_t"] - 1e-9:
                snapshot = self._snapshot(self.pending_snapshot["trigger"])
                self.pending_snapshot = None
                self.last_snapshot_t = eng.t

        # decimated slow readings for streaming
        every = max(1, int(round(self.configs.sensors.slow_rate_hz / float(self.cfg.get("stream_slow_rate_hz", 10)))))
        idx = [i for i, t in enumerate(slow["t_s"]) if int(round(t * self.configs.sensors.slow_rate_hz)) % every == 0]
        readings = []
        for i in idx:
            r = {"timestamp": utc_iso(eng.timestamp(float(slow["t_s"][i])))}
            for s in SLOW_SIGNALS:
                r[s] = _clean(slow[s][i])
            r.update(operating_phase=str(slow["operating_phase"][i]), operating_mode=str(slow["operating_mode"][i]),
                     run_time_s=round(float(slow["run_time_s"][i]), 3))
            readings.append(r)

        # ground truth (kept in its own section)
        t_mid = (t_start + eng.t) / 2
        motor_cond, sensor_cond = self.scheduler.labels(t_mid)
        plan = self.plan
        severity = Severity.NONE.value
        if motor_cond != MotorCondition.NORMAL.value:
            severity = plan.severity if plan is not None and plan.severity != "none" else Severity.MEDIUM.value
        secondary = None
        if plan is not None and plan.secondary_condition not in ("none", None):
            sf = plan.fault_interval(plan.secondary_condition)
            if sf and sf.start_s <= t_mid < sf.end_s:
                secondary = plan.secondary_condition
        gt = {"scenario_id": plan.scenario_id if plan else "IDLE", "scenario_name": plan.scenario_name if plan else "idle",
              "motor_condition": motor_cond, "secondary_condition": secondary, "sensor_condition": sensor_cond,
              "severity": severity,
              "load_factor": _clean(float(np.mean(slow["gt_load_factor"]))) if len(slow.get("gt_load_factor", [])) else None,
              "true_winding_temp_c": _clean(float(slow["gt_winding_temp_c"][-1])) if len(slow.get("gt_winding_temp_c", [])) else None}

        batch = {
            "schema_version": SCHEMA_VERSION, "synthetic": True, "source": "simulator",
            "motor_id": self.motor.motor_id, "run_id": self.run_id, "batch_seq": self.seq,
            "window_start": utc_iso(eng.timestamp(t_start)), "window_end": utc_iso(eng.timestamp(eng.t)),
            "units": dict(UNITS), "readings": readings,
            "features": {k: _clean(v) for k, v in feats.items()},
            "quality": _clean(quality), "events": events, "snapshot": snapshot, "ground_truth": _clean(gt),
        }
        self.seq += 1
        if blocks:
            tail = max(1, int(self.cfg.get("ui_waveform_tail", 480)))
            self.latest_tail = {s: [_clean(v) for v in fast[s][-tail:]] for s in ("t_s", *FAST_SIGNALS)}
            if self.raw_sink is not None:
                self._send_raw(slow, fast, plan)
        last = readings[-1] if readings else {}
        with self._lock:
            self.status.update({
                "state": "running", "session_id": self.session_id, "run_id": self.run_id, "motor_id": self.motor.motor_id,
                "sim_time_s": round(eng.t, 2), "batch_seq": self.seq, "phase": eng.phase.value, "tripped": eng.tripped,
                "trip_rule": eng.safety.trip_rule if eng.safety else None,
                "scenario": plan.scenario_name if plan else "idle", "scenario_id": gt["scenario_id"],
                "rpm": last.get("rpm"), "time_scale": self.time_scale, "quality": quality["label"],
                "pending_reset_s": round(self.pending_reset_t - eng.t, 1) if self.pending_reset_t else None,
            })
        self.latest_batch = batch
        return batch

    def _send_raw(self, slow: dict[str, np.ndarray], fast: dict[str, np.ndarray], plan: Optional[RecordingPlan]) -> None:
        """Full-rate raw samples of this window -> backend data pipeline (same clock as the engine)."""
        from ..pipeline.contract import PIPELINE_SCHEMA_VERSION

        def lst(a: np.ndarray) -> list:
            a = np.asarray(a, dtype=float)
            out = a.tolist()
            if not np.isfinite(a).all():
                out = [None if not math.isfinite(v) else v for v in out]
            return out

        def base(run_id: str, seq: int) -> dict[str, Any]:
            return {"schema_version": PIPELINE_SCHEMA_VERSION, "synthetic": True, "source": "simulator",
                    "motor_id": self.motor.motor_id, "run_id": run_id, "batch_seq": seq,
                    "run_start": utc_iso(self.engine.start_time), "window_origin_s": self.run_origin,
                    "sample_rates_hz": {"fast": float(self.configs.sensors.fast_rate_hz),
                                        "slow": float(self.configs.sensors.slow_rate_hz)},
                    "units": dict(UNITS)}

        if self._raw_run is not None and self._raw_run != self.run_id:
            end = base(self._raw_run, self.raw_seq)
            end.update(fast={"t_s": [], "channels": {}}, end_of_run=True,
                       slow={"t_s": [], "channels": {}, "operating_phase": [], "operating_mode": [], "run_time_s": []})
            self.raw_sink.send(end)
            self.raw_seq = 0
        self._raw_run = self.run_id
        b = base(self.run_id, self.raw_seq)
        b["fast"] = {"t_s": fast["t_s"].tolist(), "channels": {s: lst(fast[s]) for s in FAST_SIGNALS}}
        b["slow"] = {"t_s": slow["t_s"].tolist(), "channels": {s: lst(slow[s]) for s in SLOW_SIGNALS},
                     "operating_phase": [str(v) for v in slow["operating_phase"]],
                     "operating_mode": [str(v) for v in slow["operating_mode"]],
                     "run_time_s": [float(v) for v in slow["run_time_s"]]}
        b["ground_truth"] = {"t_s": slow["t_s"].tolist(),
                             "motor_condition": [str(v) for v in slow["gt_motor_condition"]],
                             "sensor_condition": [str(v) for v in slow["gt_sensor_condition"]],
                             "scenario_id": plan.scenario_id if plan else "IDLE",
                             "scenario_name": plan.scenario_name if plan else "idle",
                             "severity": plan.severity if plan else "none"}
        self.raw_seq += 1
        self.raw_sink.send(b)

    def _snapshot(self, trigger: str) -> dict[str, Any]:
        dec = max(1, int(self.snap_cfg.get("decimate", 1)))
        parts = list(self.ring)
        sig = {s: np.concatenate([p[s] for p in parts])[::dec] for s in ("t_s", *FAST_SIGNALS)}
        return {"trigger": trigger, "start": utc_iso(self.engine.timestamp(float(sig["t_s"][0]))),
                "rate_hz": self.configs.sensors.fast_rate_hz / dec,
                "signals": {s: [_clean(v) for v in sig[s]] for s in FAST_SIGNALS}}


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Continuous real-time SYNTHETIC mixer-grinder simulator.")
    ap.add_argument("--config", default="config/simulator.yaml")
    ap.add_argument("--url", help="ingestion URL (overrides config)")
    ap.add_argument("--scenario", help="first scenario to run (then the continuous program continues)")
    ap.add_argument("--time-scale", type=float, help="simulated seconds per wall second (0 = as fast as possible)")
    ap.add_argument("--seed", type=int)
    ap.add_argument("--motor-id")
    ap.add_argument("--duration", type=float, help="stop after this many simulated seconds (default: run forever)")
    ap.add_argument("--no-transport", action="store_true", help="do not send; persistence only")
    a = ap.parse_args(argv)
    cfg = load_yaml(a.config)
    if a.url:
        cfg.setdefault("transport", {})["url"] = a.url
    if a.no_transport:
        cfg.setdefault("transport", {})["kind"] = "none"
    if a.time_scale is not None:
        cfg["time_scale"] = a.time_scale
    if a.seed is not None:
        cfg["seed"] = a.seed
    if a.motor_id:
        cfg["motor_id"] = a.motor_id
    if a.scenario:
        cfg["initial_scenario"] = a.scenario
    sim = RealtimeSimulator(cfg)
    signal.signal(signal.SIGINT, lambda *_: sim.stop(timeout=0))
    sim.start(background=True)
    print(f"simulator running: {sim.session_id} -> {cfg.get('transport', {}).get('url') if not a.no_transport else 'no transport'}"
          " (Ctrl+C to stop)", flush=True)
    last_print = 0.0
    try:
        while sim.running:
            time.sleep(0.5)
            st = sim.get_status()
            if a.duration is not None and st.get("sim_time_s", 0) >= a.duration:
                sim.stop()
                break
            if time.monotonic() - last_print > 5:
                last_print = time.monotonic()
                print(f"t={st.get('sim_time_s')}s {st.get('scenario')} phase={st.get('phase')} rpm={st.get('rpm')} "
                      f"quality={st.get('quality')} tripped={st.get('tripped')} sink={st.get('sink')}", flush=True)
    except KeyboardInterrupt:
        sim.stop()


if __name__ == "__main__":
    main()
