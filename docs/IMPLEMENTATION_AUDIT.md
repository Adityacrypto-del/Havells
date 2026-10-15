# Implementation audit

Branch `v2`, audited on 2026-10-15 against commit `2f1a434` ("Add updated Havells project files"), with a clean
working tree before this task. All data in the system is **synthetic**. Evidence below comes from commands actually
run during the audit; logs are in `runs/logs/`.

## 1. Repository map

| Area | Path | Contents |
|---|---|---|
| Design docs | `README.md`, `approach.md`, `docs/MODEL_PIPELINE.md`, `step.md`, `main_steps.md` | Architecture (3 loops), thresholds, run guides |
| Synthetic generator + simulator | `havells_monitor/synthetic_data/`, `config/*.yaml` | Physics-informed engine, scenarios, dataset generator, continuous simulator, transport |
| Data pipeline | `havells_monitor/pipeline/`, `havells_monitor/processing/` | Raw-telemetry contract, loader, quality checks, windowing, features, stream processor |
| ML | `havells_monitor/ml/`, `havells_monitor/pretrained/` | Isolation Forest, XGBoost, inference service, registry, TSFM challenger |
| Monitoring backend | `havells_monitor/backend/` | FastAPI on :8020: ingestion, pipeline service, SQLite storage, simulator control, SSE |
| Website | `website/` (React + Vite on :5173, Node API on :8787) | Pages, accounts/incidents, Node "live fleet", recorded-run replay, DB browser |
| Separate ML workstream | `models/`, `py files/`, `dataset_loaders.py` | LightGBM / CNN / AE / RUL / FAISS on industrial datasets (UOEMD, ESTOGU) |
| Fault database | `database/`, `data/mixer/mixer.db` | Schema, fault-capture writer, importer of `synthetic_v1` |
| Datasets and artifacts | `datasets/synthetic_v1`, `datasets/synthetic_v2`, `artifacts/` (git-ignored) | Generated data; trained models (`artifacts/models/registry.json`) |

## 2. Component status

### Implemented and working (with evidence)

| Component | Files | Evidence |
|---|---|---|
| Synthetic generator (offline) | `synthetic_data/dataset_generator.py`, `recording.py`, `motor_state.py` | `tests/test_dataset_generator.py`, `test_signal_generation.py` pass; `datasets/synthetic_v2` (450 recordings) |
| Continuous simulator (2 motors, in-process) | `synthetic_data/realtime_simulator.py` | `test_realtime_and_ingestion.py`, `test_pipeline_backend.py` pass; live in `/api/v1/health` |
| Deterministic reflex rules (Loop 1, simulated) | `safety/reflex_simulator.py`, `config/safety_rules.yaml` | `test_safety_rules.py` pass; live jam → `stall_jam` trip seen on the dashboard |
| Raw telemetry ingestion | `pipeline/contract.py`, `POST /api/v1/telemetry/batch` | `test_pipeline_module1.py`, `test_pipeline_backend.py` pass |
| Sensor-health / data-quality | `processing/data_quality.py`, `pipeline/quality.py` | 12 fault types detected (`test_data_quality.py`, `test_pipeline_module1.py`); invalid windows never reach models (`test_monitor_dashboard.py`) |
| Windowing + features (offline == online) | `pipeline/windowing.py`, `features.py`, `stream.py` | `test_offline_and_online_features_identical` passes |
| Isolation Forest + XGBoost inference | `ml/inference.py`, `ml/fast_iforest.py` | `test_ml_module2.py` passes; registry versions loaded at startup |
| TSFM challenger (optional) | `pretrained/tsfm.py` | Loads when the checkpoint and head exist; the pipeline runs without it (`test_pipeline_runs_without_tsfm`) |
| Prediction storage and APIs | `backend/storage.py`, `ingestion_api.py` | `/latest`, `/history`, `/models/status`, `/predictions/stream`, `/replay` covered by tests |
| Website Simulator page on live data | `website/src/components/Simulator.tsx`, `src/sim/live.ts` | Browser check: header `live · MOTOR_001 · healthy` |
| Website: accounts, incidents, Node live fleet, DB browser | `website/server/*.ts` | `npm test`: 12/12 policy tests pass (before this task) |
| Fault database | `database/*.py` | `pytest database/test_database.py`: **11 passed** |
| Industrial-dataset ML workstream | `models/`, `dataset_loaders.py` | `tests/test_dataset_loaders.py` and `test_model_comparison.py` pass (need `lightgbm`) |

### Partially implemented / integration gaps

| Gap | Detail |
|---|---|
| **Two separate live simulators** | `/live` uses the Node live fleet (`website/server/liveFleet.ts`): feature-level imitation, rule-based diagnosis, no ML models. `/simulator` and the new `/monitor` use the Python simulator → pipeline → IF/XGBoost. They share no data. |
| Recorded dataset vs current models | `data/mixer/mixer.db` was imported from `synthetic_v1`; the deployed models are trained on `synthetic_v2`. |
| Root-cause graph on the Simulator page | Driven by edge thresholds (`src/sim/edge.ts`) + `src/sim/engine.ts` scoring, not by a backend service. It is illustrative, and future agentic work is out of scope. |
| Old backend dashboard | `havells_monitor/backend/static/dashboard.html` (served at :8020/) predates the website pages. It is redundant but still works. |
| Live vs offline model accuracy | `reports/ml/live_verification.json`: confident-window accuracy 0.93 with realistic rests. Hot, back-to-back use is under-represented in training (documented in `docs/MONITORING_ML_PIPELINE.md`). |
| `py files/` orchestrator / LLM copilot | Runs only on its own demo data; not connected to the live pipeline. Out of scope for this task. |

### Missing

* **Authentication on the monitoring backend.** Simulator-control endpoints on :8020 are open. That is acceptable for
  a local demo, not for deployment.
* **WebSocket / MQTT transport.** SSE (`/api/v1/predictions/stream`) and polling are used instead.
* **Real sensor data and calibration.** All thresholds and models are synthetic starting points.
* **Agentic layer (root cause, RAG, tickets, HITL).** Intentionally not part of this phase.

### Broken

Nothing was found broken. One environment gap: `tests/test_model_comparison.py` needs `lightgbm`, which is listed in
`requirements.txt` but was missing from the venv until it was installed earlier in this work.

### Untested / not automatically tested

* Visual rendering of the website. It was checked in a browser (page text, controls, reconnection, phone width). There
  are no screenshot or end-to-end UI tests.
* `database/test_database.py` is outside `testpaths` (`pyproject.toml` → `tests/`), so it is not run by the default
  `pytest`. It must be run explicitly; it passes.
* The Node live fleet (`liveFleet.ts`) has no automated tests.

## 3. Traced live data flow (verified)

```
RealtimeSimulator (per motor, 0.5 s windows of 3.2 kHz + 100 Hz samples, synthetic)
  ├─ edge batch  → IngestionService.ingest  (/api/v1/ingest/batch logic) → LiveState + SQLite (readings, events, alerts)
  └─ raw batch   → PipelineService.ingest_raw (/api/v1/telemetry/batch logic, RawTelemetryBatch validated)
                   → StreamProcessor (per motor/run buffers, dedup, reorder, gaps)
                   → RunWindowProcessor: WindowQualityAssessor + extract_window_features (1 s, 0.5 s hop, fx-2.0.0)
                   → InferenceService: quality gate → Isolation Forest → XGBoost (→ TSFM every 4th window, optional)
                   → SQLite (pipeline_windows | predictions | window_ground_truth) + SSE + in-memory history
Deterministic Loop 1 (ReflexSimulator) runs inside the simulator on measured values and is independent of ML.
Dashboard: GET /api/v1/monitor/{motor}?cursors… (proxied by Vite :5173 / Node :8787) → website #/monitor
```

## 4. Baseline test results (before any change in this task)

| Suite | Command | Result |
|---|---|---|
| Python | `.venv\Scripts\python -m pytest tests` | **105 passed** in 19 min 52 s (`runs/logs/audit_pytest_baseline.log`) |
| Fault DB | `.venv\Scripts\python -m pytest database/test_database.py` | **11 passed** |
| Website server | `cd website && npm test` | **12 passed** |
| Website typecheck | `npx tsc -p tsconfig.json --noEmit`, `npx tsc -p tsconfig.server.json --noEmit` | no errors |

Results after the changes are in `docs/CHANGELOG_IMPLEMENTATION.md`.
