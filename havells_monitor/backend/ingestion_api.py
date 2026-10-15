"""FastAPI ingestion + monitoring API, simulator control, and the live dashboard.

    python -m havells_monitor.backend                      # API on :8020, simulator autostarts (config)
    python -m havells_monitor.backend --no-simulator        # API only; run the simulator separately over HTTP
"""
from __future__ import annotations

import json
import logging
import math
import queue
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..config import load_configs, load_yaml, resolve_path
from ..schema import SCHEMA_VERSION, SENSOR_FAULT_TYPES, SYNTHETIC_DISCLAIMER, UNITS, utc_iso
from ..synthetic_data.fault_injection import MOTOR_FAULT_TYPES
from ..synthetic_data.realtime_simulator import RealtimeSimulator
from ..synthetic_data.scenario_scheduler import scenario_catalog
from ..synthetic_data.transport import CallableSink
from .event_service import IngestionError, IngestionService
from .pipeline_service import PipelineService
from .storage import Storage

log = logging.getLogger("havells_monitor.backend")
STATIC = Path(__file__).parent / "static"


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


class StartRequest(_M):
    seed: Optional[int] = None
    motor_id: Optional[str] = None
    time_scale: Optional[float] = Field(default=None, ge=0, le=100)
    scenario: Optional[str] = None


class ScenarioRequest(_M):
    scenario: str
    immediate: bool = True


class FaultRequest(_M):
    type: Literal["overload", "imbalance", "restricted_cooling", "jam", "bearing"]
    params: dict[str, float] = Field(default_factory=dict)
    ramp_s: float = Field(default=0.0, ge=0, le=600)
    delay_s: float = Field(default=0.0, ge=0, le=3600)
    duration_s: Optional[float] = Field(default=None, gt=0, le=3600)


class SensorFaultRequest(_M):
    type: Literal["missing_samples", "stuck_sensor", "clipping", "noise_burst", "timestamp_gap", "sensor_disconnect"]
    channels: list[str]
    params: dict[str, float] = Field(default_factory=dict)
    delay_s: float = Field(default=0.0, ge=0, le=3600)
    duration_s: Optional[float] = Field(default=None, gt=0, le=3600)


class SpeedRequest(_M):
    target_rpm: float = Field(ge=0, le=30000)


class LoadRequest(_M):
    level: Literal["light", "medium", "heavy"]


class ModeRequest(_M):
    mode: Literal["dry_grinding", "wet_grinding", "chutney", "blending"]


class TimeScaleRequest(_M):
    time_scale: float = Field(ge=0, le=100)


def jsonsafe(o: Any) -> Any:
    """NaN / inf -> None and numpy scalars -> Python, recursively (strict JSON for browsers)."""
    if isinstance(o, float):
        return o if math.isfinite(o) else None
    if isinstance(o, dict):
        return {k: jsonsafe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [jsonsafe(v) for v in o]
    if hasattr(o, "item") and not isinstance(o, (str, bytes)):
        try:
            return jsonsafe(o.item())
        except (ValueError, TypeError):
            return str(o)
    return o


class ReplayRequest(_M):
    run_id: str
    speed: float = Field(default=1.0, ge=0, le=50)
    motor_id: Optional[str] = None


def create_app(*, simulator_config: str = "config/simulator.yaml", db_path: str = "data/monitor.db",
               autostart: Optional[bool] = None, simulator_overrides: Optional[dict[str, Any]] = None,
               pipeline_config: str = "config/pipeline.yaml", load_tsfm: bool = True) -> FastAPI:
    sim_cfg = load_yaml(simulator_config)
    sim_cfg.update(simulator_overrides or {})
    configs = load_configs(sim_cfg)
    storage = Storage(resolve_path(db_path) if db_path != ":memory:" else ":memory:")
    service = IngestionService(storage, known_motors=configs.motors.keys(), sensors=configs.sensors,
                               stream_rate_hz=float(sim_cfg.get("stream_slow_rate_hz", 10)))
    catalog = scenario_catalog(configs.scenarios, include_combined=True)
    pcfg = load_yaml(pipeline_config)
    pipeline = PipelineService(pcfg, configs, storage, load_tsfm=load_tsfm)
    motor_list = [m for m in (sim_cfg.get("motors") or [sim_cfg.get("motor_id", "MOTOR_001")]) if m in configs.motors]
    holder: dict[str, Any] = {"sim": None, "sims": {}}

    def new_simulator(overrides: dict[str, Any], motor_id: str, index: int) -> RealtimeSimulator:
        cfg = dict(sim_cfg)
        cfg.update({k: v for k, v in overrides.items() if v is not None})
        cfg["motor_id"] = motor_id
        cfg["seed"] = int(cfg.get("seed", 42)) + index
        if "scenario" in cfg:
            cfg["initial_scenario"] = cfg.pop("scenario")
        # In-process: hand batches straight to the same functions the HTTP endpoints use
        # (edge feature batches -> /ingest/batch logic, raw samples -> /telemetry/batch logic).
        return RealtimeSimulator(cfg, CallableSink(service.ingest), configs=configs,
                                 raw_sink=CallableSink(pipeline.ingest_raw))

    def start_motors(overrides: dict[str, Any], only: Optional[str] = None) -> list[str]:
        started = []
        for mid in (motor_list if only is None else [only]):
            cur = holder["sims"].get(mid)
            if cur is not None and cur.running:
                continue
            idx = motor_list.index(mid) if mid in motor_list else len(motor_list)
            sim = new_simulator(overrides, mid, idx)
            sim.start()
            holder["sims"][mid] = sim
            started.append(mid)
        first = motor_list[0] if motor_list else None
        holder["sim"] = holder["sims"].get(first) or next(iter(holder["sims"].values()), None)
        return started

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        do_start = sim_cfg.get("autostart", True) if autostart is None else autostart
        if do_start:
            started = start_motors({})
            log.info("in-process simulators started: %s", started)
        yield
        for sim in holder["sims"].values():
            sim.stop()
        pipeline.close()
        storage.close()

    app = FastAPI(title="Havells BLDC mixer-grinder monitor (SYNTHETIC DATA)", version="0.1.0",
                  description=SYNTHETIC_DISCLAIMER, lifespan=lifespan)
    app.state.service, app.state.storage, app.state.holder, app.state.pipeline = service, storage, holder, pipeline

    def sim_or_409(motor_id: Optional[str] = None) -> RealtimeSimulator:
        sim = holder["sims"].get(motor_id) if motor_id else holder["sim"]
        if sim is None or not sim.running:
            raise HTTPException(409, "simulator is not running; POST /api/v1/simulator/start first")
        return sim

    # ------------------------------------------------------ data pipeline + ML
    @app.post("/api/v1/telemetry/batch")
    def telemetry(payload: dict[str, Any] = Body(...)):
        """Raw full-rate telemetry -> quality checks -> windows -> features -> Isolation Forest + XGBoost."""
        try:
            return pipeline.ingest_raw(payload)
        except ValidationError as exc:
            return JSONResponse(status_code=422, content={"detail": jsonsafe(exc.errors(include_url=False, include_context=False))})
        except ValueError as exc:
            return JSONResponse(status_code=422, content={"detail": str(exc)})

    @app.get("/api/v1/models/status")
    def models_status():
        return jsonsafe(pipeline.status())

    @app.get("/api/v1/motors/{motor_id}/latest")
    def motor_latest(motor_id: str):
        """Latest readings, simulator state, raw waveform tail, data quality and model predictions for one motor."""
        if motor_id not in configs.motors:
            raise HTTPException(404, f"unknown motor {motor_id}")
        sim = holder["sims"].get(motor_id)
        view = service.live.view(motor_id, 1, 1)
        p = pipeline.latest.get(motor_id)
        out = {
            "motor_id": motor_id, "synthetic": True,
            "simulator": {**(sim.get_status() if sim else {"state": "not_started"}), "configured_motors": motor_list},
            "reading": view["latest"] if view else None,
            "edge_features": view["features"] if view else None,
            "edge_quality": view["quality"]["label"] if view and view.get("quality") else None,
            "alerts": view["alerts"][:5] if view else [],
            "waveform": {"rate_hz": configs.sensors.fast_rate_hz, **(sim.latest_tail if sim else {})},
            "window": p["window"] if p else None,
            "data_quality": p["quality"] if p else None,
            "prediction": p["prediction"] if p else None,
            "window_features": p["features"] if p else None,
            "ground_truth": p["ground_truth"] if p else None,
            "ground_truth_note": "simulator truth for evaluation only - never a model input",
            "models": {k: {"loaded": v.get("loaded"), "version": v.get("version")} for k, v in pipeline.inference.status.items()
                       if isinstance(v, dict)},
        }
        return jsonsafe(out)

    @app.get("/api/v1/monitor/{motor_id}")
    def monitor(motor_id: str, since_reading: Optional[str] = None, since_window: Optional[str] = None,
                since_prediction: Optional[str] = None, since_event: int = Query(0, ge=0)):
        """Incremental feed for the live monitoring dashboard (poll with the cursors from the previous reply).

        Everything comes from the running pipeline: streamed readings (10 Hz), 0.5 s edge-feature windows,
        1 s model results (Isolation Forest + XGBoost [+ TSFM]), stored events and alerts, and the latest raw
        waveform tail. Ground truth is NOT included (evaluation-only data stays out of the operator view)."""
        if motor_id not in configs.motors:
            raise HTTPException(404, f"unknown motor {motor_id}")
        sim = holder["sims"].get(motor_id)
        live_part = service.live.since(motor_id, since_reading, since_window) or {
            "run_id": None, "latest": None, "features": None, "quality": None, "readings": [], "windows": [],
            "alerts": [], "last_window_end": None}
        preds = [p for p in list(pipeline.history.get(motor_id, [])) if not since_prediction or (p.get("timestamp") or "") > since_prediction]
        events = [e for e in storage.events(motor_id, 200) if e["id"] > since_event][::-1]     # chronological
        status = sim.get_status() if sim else {"state": "not_started"}
        out = {
            "motor_id": motor_id, "synthetic": True, "server_time": utc_iso(datetime.now(timezone.utc)),
            "configured_motors": motor_list,
            "simulator": {k: status.get(k) for k in ("state", "paused", "session_id", "run_id", "sim_time_s", "phase", "tripped",
                                                      "trip_rule", "scenario", "scenario_id", "time_scale", "pending_reset_s")},
            "readings": live_part["readings"], "windows": live_part["windows"], "predictions": preds[-480:],
            "events": events[-100:], "alerts": live_part["alerts"],
            "latest_reading": live_part["latest"], "edge_quality": (live_part["quality"] or {}).get("label"),
            "waveform": {"rate_hz": configs.sensors.fast_rate_hz, **(sim.latest_tail if sim else {})},
            "models": {k: {"loaded": v.get("loaded"), "version": v.get("version"), "error": v.get("error")}
                       for k, v in pipeline.inference.status.items() if isinstance(v, dict)},
            "units": UNITS,
            "cursors": {"since_reading": (live_part["readings"][-1]["timestamp"] if live_part["readings"] else since_reading),
                        "since_window": (live_part["windows"][-1]["t"] if live_part["windows"] else since_window),
                        "since_prediction": (preds[-1]["timestamp"] if preds else since_prediction),
                        "since_event": (events[-1]["id"] if events else since_event)},
        }
        return jsonsafe(out)

    @app.get("/api/v1/motors/{motor_id}/history")
    def motor_history(motor_id: str, limit: int = Query(200, le=5000), run_id: Optional[str] = None):
        return jsonsafe(storage.prediction_history(motor_id, limit, run_id))

    @app.get("/api/v1/motors/{motor_id}/window_ground_truth")
    def motor_window_truth(motor_id: str, limit: int = Query(200, le=5000)):
        """Per-window simulator truth (evaluation only)."""
        return storage.window_ground_truth(motor_id, limit)

    @app.get("/api/v1/predictions/stream")
    def predictions_stream(motor_id: Optional[str] = None):
        q = pipeline.subscribe()

        def gen():
            try:
                yield "retry: 2000\n\n"
                while True:
                    try:
                        msg = q.get(timeout=15)
                    except queue.Empty:
                        yield ": keep-alive\n\n"
                        continue
                    if motor_id and json.loads(msg).get("motor_id") != motor_id:
                        continue
                    yield f"event: prediction\ndata: {msg}\n\n"
            finally:
                pipeline.unsubscribe(q)
        return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-store"})

    @app.post("/api/v1/replay")
    def replay(req: ReplayRequest):
        """Replay a saved dataset recording through the same ingestion + inference path."""
        if req.motor_id and req.motor_id not in configs.motors:
            raise HTTPException(422, f"unknown motor_id {req.motor_id}")
        try:
            return pipeline.replay(pcfg["dataset"]["root"], req.run_id, speed=req.speed, motor_id=req.motor_id)
        except (ValueError, FileNotFoundError) as exc:
            raise HTTPException(422, str(exc))

    # ------------------------------------------------------------- ingestion
    @app.post("/api/v1/ingest/batch")
    def ingest(payload: dict[str, Any] = Body(...)):
        try:
            return service.ingest(payload)
        except ValidationError as exc:
            return JSONResponse(status_code=422, content={"detail": exc.errors(include_url=False, include_context=False)})
        except IngestionError as exc:
            return JSONResponse(status_code=422, content={"detail": str(exc)})

    @app.get("/api/v1/health")
    def health():
        sim = holder["sim"]
        models = pipeline.inference.status
        return jsonsafe({"status": "ok", "schema_version": SCHEMA_VERSION, "synthetic_data": True,
                         "disclaimer": SYNTHETIC_DISCLAIMER, "ingestion": service.stats, "storage": storage.counts(),
                         "pipeline": {"stats": pipeline.stats,
                                      "ready": bool(models.get("xgboost", {}).get("loaded")
                                                    and models.get("isolation_forest", {}).get("loaded")),
                                      "models": {k: v.get("loaded") for k, v in models.items() if isinstance(v, dict)}},
                         "simulator": sim.get_status() if sim else {"state": "not_started"},
                         "simulators": {m: s.get_status().get("state") for m, s in holder["sims"].items()}})

    @app.get("/api/v1/schema")
    def schema():
        return {"schema_version": SCHEMA_VERSION, "units": UNITS, "sensors": configs.sensors.meta(),
                "motor_faults": list(MOTOR_FAULT_TYPES), "sensor_faults": list(SENSOR_FAULT_TYPES)}

    # ------------------------------------------------------------ monitoring
    @app.get("/api/v1/motors")
    def motors():
        return storage.motors()

    @app.get("/api/v1/motors/{motor_id}/live")
    def live(motor_id: str, readings: int = Query(1200, le=1800), windows: int = Query(240, le=480)):
        v = service.live.view(motor_id, readings, windows)
        if v is None:
            raise HTTPException(404, f"no data for {motor_id}")
        return v

    @app.get("/api/v1/motors/{motor_id}/readings")
    def readings(motor_id: str, limit: int = Query(600, le=20000), since: Optional[str] = None):
        return storage.readings(motor_id, limit, since)

    @app.get("/api/v1/motors/{motor_id}/features")
    def features(motor_id: str, limit: int = Query(240, le=5000)):
        return storage.features(motor_id, limit)

    @app.get("/api/v1/motors/{motor_id}/events")
    def events(motor_id: str, limit: int = Query(200, le=5000), type: Optional[str] = None):
        return storage.events(motor_id, limit, type)

    @app.get("/api/v1/motors/{motor_id}/ground_truth")
    def ground_truth(motor_id: str, limit: int = Query(240, le=5000)):
        """Simulator truth for evaluation only - never an input to inference."""
        return storage.ground_truth(motor_id, limit)

    @app.get("/api/v1/motors/{motor_id}/snapshots")
    def snapshots(motor_id: str, limit: int = Query(20, le=200)):
        return storage.snapshots(motor_id, limit)

    @app.get("/api/v1/snapshots/{snap_id}")
    def snapshot(snap_id: int):
        s = storage.snapshot(snap_id)
        if s is None:
            raise HTTPException(404, "snapshot not found")
        return s

    # ---------------------------------------------------------- simulator ctl
    @app.get("/api/v1/simulator/status")
    def sim_status(motor_id: Optional[str] = None):
        sim = holder["sims"].get(motor_id) if motor_id else holder["sim"]
        st = sim.get_status() if sim else {"state": "not_started"}
        st["motors"] = {m: {"state": s.get_status().get("state"), "phase": s.get_status().get("phase")}
                        for m, s in holder["sims"].items()}
        st["configured_motors"] = motor_list
        return st

    @app.get("/api/v1/simulator/scenarios")
    def sim_scenarios():
        return {name: {"category": sc["category"], "primary_condition": sc["primary_condition"],
                       "secondary_condition": sc.get("secondary_condition", "none"),
                       "description": sc.get("description", ""), "combined": sc.get("combined", False)}
                for name, sc in catalog.items()}

    @app.post("/api/v1/simulator/start")
    def sim_start(req: StartRequest = Body(default_factory=StartRequest)):
        if req.motor_id and req.motor_id not in configs.motors:
            raise HTTPException(422, f"unknown motor_id {req.motor_id}")
        if req.scenario and req.scenario not in catalog:
            raise HTTPException(422, f"unknown scenario {req.scenario}")
        started = start_motors(req.model_dump(exclude={"motor_id"}), only=req.motor_id)
        if not started:
            raise HTTPException(409, "simulator already running")
        return {**holder["sim"].get_status(), "started": started}

    @app.post("/api/v1/simulator/stop")
    def sim_stop(motor_id: Optional[str] = None):
        sim_or_409(motor_id)
        for mid, sim in holder["sims"].items():
            if motor_id is None or mid == motor_id:
                sim.stop()
        return (holder["sims"].get(motor_id) if motor_id else holder["sim"]).get_status()

    @app.post("/api/v1/simulator/pause")
    def sim_pause(motor_id: Optional[str] = None):
        sim_or_409(motor_id).pause()
        return {"ok": True}

    @app.post("/api/v1/simulator/resume")
    def sim_resume(motor_id: Optional[str] = None):
        sim_or_409(motor_id).resume()
        return {"ok": True}

    def _cmd(name: str, motor_id: Optional[str] = None, **kw: Any) -> dict[str, Any]:
        sim_or_409(motor_id).command(name, **kw)
        return {"ok": True, "queued": name, "motor_id": motor_id or holder["sim"].motor.motor_id, **kw}

    @app.post("/api/v1/simulator/scenario")
    def sim_scenario(req: ScenarioRequest, motor_id: Optional[str] = None):
        if req.scenario not in catalog:
            raise HTTPException(422, f"unknown scenario {req.scenario}")
        return _cmd(motor_id=motor_id, name="select_scenario", scenario=req.scenario, immediate=req.immediate)

    @app.post("/api/v1/simulator/fault")
    def sim_fault(req: FaultRequest, motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="inject_fault", **req.model_dump())

    @app.post("/api/v1/simulator/sensor-fault")
    def sim_sensor_fault(req: SensorFaultRequest, motor_id: Optional[str] = None):
        bad = [c for c in req.channels if c not in UNITS and c != "all"]
        if bad:
            raise HTTPException(422, f"unknown channels {bad}")
        return _cmd(motor_id=motor_id, name="inject_sensor_fault", **req.model_dump())

    @app.post("/api/v1/simulator/clear-faults")
    def sim_clear(motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="clear_faults")

    @app.post("/api/v1/simulator/speed")
    def sim_speed(req: SpeedRequest, motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="set_speed", target_rpm=req.target_rpm)

    @app.post("/api/v1/simulator/load")
    def sim_load(req: LoadRequest, motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="set_load", level=req.level)

    @app.post("/api/v1/simulator/mode")
    def sim_mode(req: ModeRequest, motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="set_mode", mode=req.mode)

    @app.post("/api/v1/simulator/time-scale")
    def sim_time_scale(req: TimeScaleRequest, motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="set_time_scale", time_scale=req.time_scale)

    @app.post("/api/v1/simulator/motor-start")
    def sim_motor_start(req: SpeedRequest, motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="motor_start", target_rpm=req.target_rpm)

    @app.post("/api/v1/simulator/motor-stop")
    def sim_motor_stop(motor_id: Optional[str] = None):
        return _cmd(motor_id=motor_id, name="motor_stop")

    @app.post("/api/v1/simulator/emergency-trip")
    def sim_trip(motor_id: Optional[str] = None):
        """SIMULATED emergency stop event. Not a hardware protection mechanism."""
        return _cmd(motor_id=motor_id, name="emergency_trip")

    @app.post("/api/v1/simulator/reset")
    def sim_reset(motor_id: Optional[str] = None):
        """Manual reset after a simulated trip (the system never restarts the motor by itself)."""
        return _cmd(motor_id=motor_id, name="reset")

    # -------------------------------------------------------------- dashboard
    @app.get("/", include_in_schema=False)
    def dashboard():
        return FileResponse(STATIC / "dashboard.html")

    return app
