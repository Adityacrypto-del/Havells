# Havells BLDC Mixer-Grinder Monitor — Synthetic Data System

> **All data produced by this project is SYNTHETIC.** It comes from a simplified, physics-informed
> model whose parameters are engineering *assumptions*, not verified Havells specifications
> (Havells does not publish rated phase current, RPM, winding class or vibration limits for its BLDC
> mixers). Use it to build and test the software pipeline and to run controlled ML experiments.
> It is **not** evidence of real diagnostic accuracy until the models are calibrated against
> measurements from a real unit. Simulated trips are software events, **not** hardware protection.

Two connected components share one signal engine and one data contract:

1. **Offline dataset generator**: reproducible, labeled recordings for training and evaluating
   anomaly-detection and fault-classification models.
2. **Continuous real-time simulator**: a persistent simulated motor that streams timestamped
   telemetry into the ingestion API and live dashboard until stopped.

```
config/*.yaml ─► MotorEngine (synthetic_data/motor_state.py) ─┬─► dataset_generator ─► datasets/…
                 + scenario scheduler + fault injection       │
                 + reflex-rule simulator (safety/)            └─► realtime_simulator ─► HTTP / in-process
                                                                                             │
   backend: ingestion_api ─► validation ─► data-quality checks ─► SQLite storage ─► live state ─► dashboard
```

## Quick start (Windows, from this folder)

```powershell
python -m venv .venv
.venv\Scripts\pip install -e .[test]

# 1. Generate the labeled dataset (~450 recordings, about 5 minutes with all cores, ~0.5 GB)
.venv\Scripts\python -m havells_monitor.synthetic_data.dataset_generator --config config/dataset.yaml
#    quick smoke run: --per-scenario 2 --out datasets/smoke

# 2. Start the backend; the real-time simulator starts inside it automatically
.venv\Scripts\python -m havells_monitor.backend
#    open http://localhost:8020/  (dashboard)   http://localhost:8020/docs  (API)

# 2b. Or run the simulator as a separate "device" process that POSTs over HTTP
.venv\Scripts\python -m havells_monitor.backend --no-simulator
.venv\Scripts\python -m havells_monitor.synthetic_data.realtime_simulator --scenario jar_jam --time-scale 2

# 3. Tests
.venv\Scripts\python -m pytest
```

## Layout

| Path | Purpose |
|---|---|
| `config/motor_profiles.yaml` | Assumed 800 W-class BLDC model (`verified: false`) plus a seeded population of 15 motor instances with manufacturing variation |
| `config/sensor_profiles.yaml` | Every signal: unit, source / measurement point, rate, range, noise, resolution, bias |
| `config/scenario_profiles.yaml` | Scenarios, severity → parameter ranges, fault timing, combined scenarios |
| `config/safety_rules.yaml` | Deterministic reflex-rule limits (README §5.2 starting values) |
| `config/dataset.yaml`, `config/simulator.yaml` | Generator / simulator settings |
| `havells_monitor/schema.py` | **Shared data contract**: signal names and units, label vocabularies, streaming `TelemetryBatch` model |
| `havells_monitor/synthetic_data/` | `signal_models`, `motor_state` (engine), `fault_injection`, `scenario_scheduler`, `recording`, `dataset_generator`, `realtime_simulator`, `transport`, `replay` |
| `havells_monitor/processing/` | `data_quality` (sensor health), `windowing`, `feature_extraction` |
| `havells_monitor/safety/reflex_simulator.py` | Loop-1 rules with debounce, hysteresis and latched trips (simulation only) |
| `havells_monitor/backend/` | FastAPI ingestion + monitoring + simulator control, SQLite storage, dashboard |
| `tests/` | Signal physics, reproducibility, labels, data quality, safety rules, generator, simulator, API |

## Signals (shared by both components)

| Group | Signal | Unit | Source (assumed hardware) |
|---|---|---|---|
| fast, 3200 Hz | `vibration_x_g`, `vibration_y_g`, `vibration_z_g` | g | MEMS accelerometer on bearing housing (Z axial, reads +1 g at rest) |
| fast, 3200 Hz | `phase_current_a` | A | Instantaneous phase-U current, inverter side |
| slow, 100 Hz | `rpm` | rpm | Hall-sensor commutation period |
| slow | `target_rpm` | rpm | Controller's current speed request (ramped during soft start) |
| slow | `dc_bus_voltage_v`, `dc_bus_current_a` | V, A | DC bus after rectifier (divider / shunt, 10 ms average) |
| slow | `phase_current_rms_a` | A | Phase-current RMS over 10 ms |
| slow | `mains_voltage_v`, `mains_current_a` | V, A | Mains input, true RMS per cycle |
| slow (10 Hz, held) | `winding_temp_c`, `controller_temp_c` | °C | NTC near the stator / on the inverter heatsink (with thermal lag) |

Mains vs DC-bus voltage, and phase vs DC-bus vs mains current, are deliberately separate signals.
At 3200 Hz the vibration channel covers the 1×–4× rotation harmonics up to ~22,000 RPM but **not**
the upper bearing-defect bands, and phase current shows only the electrical fundamental (the README
suggests ≥ 10 kHz for full current-signature analysis). Both rates are set in `sensor_profiles.yaml`.

## Labels: three families kept separate

* **Motor condition** (`primary_condition`, `secondary_condition`, `gt_motor_condition`,
  `label_motor_condition`): `normal`, `overload`, `imbalance`, `overheating`, `jar_jam`,
  `bearing_degradation`.
* **Data quality** (`data_quality_label`, `gt_sensor_condition`, `label_sensor_condition`): `valid`,
  `missing_samples`, `stuck_sensor`, `clipping`, `noise_burst`, `timestamp_gap`, `sensor_disconnect`.
  A disconnected accelerometer is a data fault on a healthy motor, never a bearing fault.
* **Operating context** (`operating_mode`, `operating_phase`): `dry_grinding / wet_grinding / chutney / blending`
  and `off / startup / steady / speed_change / shutdown / tripped`. Startup is a phase, not a fault.

Ground truth comes **only** from the scenario plan (`scenario_scheduler.RecordingPlan`), never from
the generated signals. Every simulator-truth column is prefixed `gt_` (samples) or `label_` (windows),
and `schema.assert_no_ground_truth()` guards feature inputs. In the stream, truth travels in a
separate `ground_truth` section and is stored in a separate table. `simulated_trip_s` /
`simulated_trip_reason` are *outcomes* of the reflex simulator, not labels.

## Scenarios

| Scenario | What changes in the model |
|---|---|
| `healthy` | Startup, steady running at a random speed / load / jar mode, load fluctuation, optional coast-down |
| `variable_load` | Normal, with load steps and speed-knob changes |
| `overload` | Load torque ramps above rated → current rises, speed droops at the current limit, extra heating |
| `imbalance` | 1× rotating unbalance (∝ ω², x/y in quadrature) grows; small 1× sideband on phase current |
| `overheating` | Restricted cooling (fan effectiveness ↓) from a warm start → gradual winding-temperature rise |
| `jar_jam` | Load torque beyond the current limit → speed collapse, current at limit, one-axis shock → reflex trip |
| `bearing_degradation` | Intermittent impacts at an assumed BPFO order ringing a ~1.25 kHz resonance, rising severity, extra friction |
| `sensor_fault` | Healthy motor; one of missing samples / stuck / clipping / EMI burst / timestamp gap / disconnect |
| `heavy_load_restricted_cooling` | Combined: overload + overheating (primary + secondary labels) |
| `imbalance_with_noise_burst` | Combined: real imbalance + an accelerometer EMI burst (motor fault vs data fault) |

## How the signals are made (simplified physics)

* **Mechanics / electrics.** A current-limited PI speed controller with soft start sets the
  torque-producing current. `J dω/dt = Kt·i − T_load − T_friction − T_jam`, with load ∝ ω² × load factor
  (jar mode adds bias, Ornstein–Uhlenbeck fluctuation and, for dry grinding, content impacts).
  DC-bus current comes from the power balance (so it is **low** at stall while phase current is
  high), and mains current from input power and an assumed power factor.
* **Vibration.** `a(t) = Σ_k A_k(t)·sin(k·θ(t)+φ_k) + impacts + noise + offset`, where `θ = ∫ω dt`,
  so every rotation-locked component follows RPM. Unbalance amplitudes scale with ω².
* **Temperature.** A two-node thermal network (winding hot spot, controller heatsink) with copper,
  iron, friction and inverter losses, speed-dependent fan cooling, and an NTC sensor lag.
  Temperature never jumps unless a sensor fault is injected.
* **Sensors.** Per-recording bias, noise, ADC quantisation and range saturation. Sensor faults act on
  this layer only, with their own random stream, so the physics of a recording is unchanged by them.
* **Reproducibility.** Each recording seed spawns separate physics / sensor / fault streams, and the
  engine draws a fixed number of random values per 0.1 s block. The same seed therefore reproduces a
  recording bit-for-bit, and the live simulator's windows equal the offline recording
  (`test_dataset_and_live_paths_produce_identical_signals`).

Reflex rules act on *measurements*, so a sensor fault can legitimately cause a simulated trip (an
EMI burst can trip the vibration rule; an open winding NTC triggers the safe-state rule). Those
recordings keep their data-fault label.

## Dataset output (`datasets/synthetic_v1/`)

| File | Content |
|---|---|
| `recordings.csv` | One row per recording: scenario, primary/secondary condition, fault start/end, severity, mode, data-quality label, sensor-fault channels and timing, split, seed, simulated-trip outcome |
| `sensor_samples/<run>_slow.csv.gz` | 100 Hz readings + context + `gt_*` columns |
| `sensor_samples/<run>_fast.parquet` | 3200 Hz vibration XYZ + phase current |
| `features.csv.gz` | 0.5 s windows (0.25 s hop): measurement-only features, `dq_label` (checker output) and `label_*` truth |
| `events.csv`, `plans.jsonl` | Event log per recording; the exact sampled plan (commands, fault intervals) |
| `splits.json` | Motor → train / validation / test, assigned **before** windowing (no motor in two splits) |
| `dataset_manifest.json` | Schema version, full config snapshot, seeds, counts, motor variations, disclaimer |

Train only on `manifest.schema.feature_columns`. Use `label_*` as targets, and split by the `split` column.

## Real-time simulator

* Keeps one motor alive, so temperature, faults and trips carry across sessions. A continuous
  program of sessions (run 40–90 s, idle 8–20 s) picks scenarios by weight; `auto_scenarios` can
  schedule specific ones.
* Each 0.5 s window becomes one `TelemetryBatch`: 10 Hz decimated readings, full-rate features,
  the data-quality report, events, ground truth, and (around trips / failed sensors) a raw 3200 Hz
  waveform snapshot. High-rate samples are never sent one by one.
* Control (in-process via API, or the `RealtimeSimulator.command` API): start / stop / pause /
  resume, select scenario, inject motor or sensor fault (delay, duration, ramp), clear faults,
  speed / load / mode, time scale, simulated emergency trip, manual reset.
* A trip latches: the motor stays stopped until a reset. The "simulated user" resets after
  `simulated_user_reset_after_s` (set it to `null` to require `/api/v1/simulator/reset`).
* Transport: HTTP with an on-disk spool when the backend is unreachable (flushed in order on
  reconnect; ingestion is idempotent per `(motor_id, run_id, batch_seq)`), or in-process.
  Every batch and event is also persisted to `runs/live/<session>/` for replay:
  `python -m havells_monitor.synthetic_data.replay runs/live/<session>`.

## API (`http://localhost:8020/docs`)

`POST /api/v1/ingest/batch` · `GET /api/v1/health` · `GET /api/v1/schema` · `GET /api/v1/motors` ·
`GET /api/v1/motors/{id}/live | readings | features | events | ground_truth | snapshots` ·
`GET /api/v1/snapshots/{id}` · `GET /api/v1/simulator/status | scenarios` ·
`POST /api/v1/simulator/start | stop | pause | resume | scenario | fault | sensor-fault | clear-faults | speed | load | mode | time-scale | motor-start | motor-stop | emergency-trip | reset`

Ingestion validates: schema version, `synthetic` marker, strict fields (`extra` forbidden), units
against the contract, known motor IDs, strictly increasing reading timestamps inside the batch
window, and that no `gt_`/`label_` key appears among features. Backend-side checks add range,
missing-value and gap flags.

## Limitations and next steps

* The model is simplified (lumped thermal nodes, sinusoidal phase current, assumed bearing
  geometry and resonance, no PWM / commutation detail, no supply sags). Realistic-looking waveforms
  are not a validated motor model.
* **Calibrate before trusting anything:** measure a healthy unit across modes and loads, then fit
  `motor_profiles.yaml` (current vs load, speed droop, thermal time constants, healthy vibration
  spectrum and baseline RMS) and `safety_rules.yaml` limits. Seed real faults (added mass, worn
  bearing, blocked vents, blocked jar) to check the synthetic signatures.
* Next steps: anomaly detection (Isolation Forest per operating mode) and the fault classifier on
  `features.csv.gz`, inference in the backend pipeline, then the root-cause graph and agent layers.
  WebSocket push and MQTT transport are not implemented yet; the dashboard polls once per second.
