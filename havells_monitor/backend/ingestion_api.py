"""FastAPI ingestion + monitoring API, simulator control, and the live dashboard.

    python -m havells_monitor.backend                      # API on :8020, simulator autostarts (config)
    python -m havells_monitor.backend --no-simulator        # API only; run the simulator separately over HTTP
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..config import load_configs, load_yaml, resolve_path
from ..schema import SCHEMA_VERSION, SENSOR_FAULT_TYPES, SYNTHETIC_DISCLAIMER, UNITS
from ..synthetic_data.fault_injection import MOTOR_FAULT_TYPES
from ..synthetic_data.realtime_simulator import RealtimeSimulator
from ..synthetic_data.scenario_scheduler import scenario_catalog
from ..synthetic_data.transport import CallableSink
from .event_service import IngestionError, IngestionService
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


def create_app(*, simulator_config: str = "config/simulator.yaml", db_path: str = "data/monitor.db",
               autostart: Optional[bool] = None, simulator_overrides: Optional[dict[str, Any]] = None) -> FastAPI:
    sim_cfg = load_yaml(simulator_config)
    sim_cfg.update(simulator_overrides or {})
    configs = load_configs(sim_cfg)
    storage = Storage(resolve_path(db_path) if db_path != ":memory:" else ":memory:")
    service = IngestionService(storage, known_motors=configs.motors.keys(), sensors=configs.sensors,
                               stream_rate_hz=float(sim_cfg.get("stream_slow_rate_hz", 10)))
    catalog = scenario_catalog(configs.scenarios, include_combined=True)
    holder: dict[str, Optional[RealtimeSimulator]] = {"sim": None}

    def new_simulator(overrides: dict[str, Any]) -> RealtimeSimulator:
        cfg = dict(sim_cfg)
        cfg.update({k: v for k, v in overrides.items() if v is not None})
        if "scenario" in cfg:
            cfg["initial_scenario"] = cfg.pop("scenario")
        # In-process: hand batches straight to the same ingestion service the HTTP endpoint uses.
        return RealtimeSimulator(cfg, CallableSink(service.ingest), configs=configs)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        do_start = sim_cfg.get("autostart", True) if autostart is None else autostart
        if do_start:
            holder["sim"] = new_simulator({})
            holder["sim"].start()
            log.info("in-process simulator started: %s", holder["sim"].session_id)
        yield
        if holder["sim"]:
            holder["sim"].stop()
        storage.close()

    app = FastAPI(title="Havells BLDC mixer-grinder monitor (SYNTHETIC DATA)", version="0.1.0",
                  description=SYNTHETIC_DISCLAIMER, lifespan=lifespan)
    app.state.service, app.state.storage, app.state.holder = service, storage, holder

    def sim_or_409() -> RealtimeSimulator:
        sim = holder["sim"]
        if sim is None or not sim.running:
            raise HTTPException(409, "simulator is not running; POST /api/v1/simulator/start first")
        return sim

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
        return {"status": "ok", "schema_version": SCHEMA_VERSION, "synthetic_data": True, "disclaimer": SYNTHETIC_DISCLAIMER,
                "ingestion": service.stats, "storage": storage.counts(),
                "simulator": sim.get_status() if sim else {"state": "not_started"}}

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
    def sim_status():
        sim = holder["sim"]
        return sim.get_status() if sim else {"state": "not_started"}

    @app.get("/api/v1/simulator/scenarios")
    def sim_scenarios():
        return {name: {"category": sc["category"], "primary_condition": sc["primary_condition"],
                       "secondary_condition": sc.get("secondary_condition", "none"),
                       "description": sc.get("description", ""), "combined": sc.get("combined", False)}
                for name, sc in catalog.items()}

    @app.post("/api/v1/simulator/start")
    def sim_start(req: StartRequest = Body(default_factory=StartRequest)):
        if holder["sim"] and holder["sim"].running:
            raise HTTPException(409, "simulator already running")
        if req.motor_id and req.motor_id not in configs.motors:
            raise HTTPException(422, f"unknown motor_id {req.motor_id}")
        if req.scenario and req.scenario not in catalog:
            raise HTTPException(422, f"unknown scenario {req.scenario}")
        holder["sim"] = new_simulator(req.model_dump())
        holder["sim"].start()
        return holder["sim"].get_status()

    @app.post("/api/v1/simulator/stop")
    def sim_stop():
        sim_or_409().stop()
        return holder["sim"].get_status()

    @app.post("/api/v1/simulator/pause")
    def sim_pause():
        sim_or_409().pause()
        return {"ok": True}

    @app.post("/api/v1/simulator/resume")
    def sim_resume():
        sim_or_409().resume()
        return {"ok": True}

    def _cmd(name: str, **kw: Any) -> dict[str, Any]:
        sim_or_409().command(name, **kw)
        return {"ok": True, "queued": name, **kw}

    @app.post("/api/v1/simulator/scenario")
    def sim_scenario(req: ScenarioRequest):
        if req.scenario not in catalog:
            raise HTTPException(422, f"unknown scenario {req.scenario}")
        return _cmd("select_scenario", scenario=req.scenario, immediate=req.immediate)

    @app.post("/api/v1/simulator/fault")
    def sim_fault(req: FaultRequest):
        return _cmd("inject_fault", **req.model_dump())

    @app.post("/api/v1/simulator/sensor-fault")
    def sim_sensor_fault(req: SensorFaultRequest):
        bad = [c for c in req.channels if c not in UNITS and c != "all"]
        if bad:
            raise HTTPException(422, f"unknown channels {bad}")
        return _cmd("inject_sensor_fault", **req.model_dump())

    @app.post("/api/v1/simulator/clear-faults")
    def sim_clear():
        return _cmd("clear_faults")

    @app.post("/api/v1/simulator/speed")
    def sim_speed(req: SpeedRequest):
        return _cmd("set_speed", target_rpm=req.target_rpm)

    @app.post("/api/v1/simulator/load")
    def sim_load(req: LoadRequest):
        return _cmd("set_load", level=req.level)

    @app.post("/api/v1/simulator/mode")
    def sim_mode(req: ModeRequest):
        return _cmd("set_mode", mode=req.mode)

    @app.post("/api/v1/simulator/time-scale")
    def sim_time_scale(req: TimeScaleRequest):
        return _cmd("set_time_scale", time_scale=req.time_scale)

    @app.post("/api/v1/simulator/motor-start")
    def sim_motor_start(req: SpeedRequest):
        return _cmd("motor_start", target_rpm=req.target_rpm)

    @app.post("/api/v1/simulator/motor-stop")
    def sim_motor_stop():
        return _cmd("motor_stop")

    @app.post("/api/v1/simulator/emergency-trip")
    def sim_trip():
        """SIMULATED emergency stop event. Not a hardware protection mechanism."""
        return _cmd("emergency_trip")

    @app.post("/api/v1/simulator/reset")
    def sim_reset():
        """Manual reset after a simulated trip (the system never restarts the motor by itself)."""
        return _cmd("reset")

    # -------------------------------------------------------------- dashboard
    @app.get("/", include_in_schema=False)
    def dashboard():
        return FileResponse(STATIC / "dashboard.html")

    return app
