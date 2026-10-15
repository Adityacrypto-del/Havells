# Agentic Predictive-Safety System for a Havells BLDC Mixer Grinder

**Goal:** Real-time fault detection, root-cause analysis, and safe auto-protection for a BLDC mixer motor, with a human in the loop for service decisions.

> **Important note on numbers:** Havells publishes marketing specs (e.g. "800 W BLDC motor, lifetime motor warranty") but **not** rated phase current, RPM, winding class or vibration limits for its BLDC mixers. Every threshold below is a **starting value** derived from physics and general practice. Calibrate it on your own healthy motor before trusting it. Values marked 🔧 must be calibrated.

> **Implementation guides:** the synthetic generator, continuous simulator, data pipeline and the Isolation Forest /
> XGBoost / TSFM models are documented in [docs/MONITORING_ML_PIPELINE.md](docs/MONITORING_ML_PIPELINE.md)
> (`havells_monitor/` package). The website is described in `website/README.md`. All data there is synthetic.
> Implementation status: [docs/IMPLEMENTATION_AUDIT.md](docs/IMPLEMENTATION_AUDIT.md) · changes:
> [docs/CHANGELOG_IMPLEMENTATION.md](docs/CHANGELOG_IMPLEMENTATION.md).

### Run the live monitoring dashboard

One-time setup (Windows paths shown):

```bash
python -m venv .venv
.venv\Scripts\python -m pip install -e .[test]                   # backend, pipeline, Isolation Forest / XGBoost
.venv\Scripts\python -m pip install torch --index-url https://download.pytorch.org/whl/cpu   # optional: TSFM challenger
cd website && npm install && cd ..
```

The trained models must exist in `artifacts/models/`. If they don't, train them once:
`.venv\Scripts\python -m havells_monitor.ml.train`. See [docs/MONITORING_ML_PIPELINE.md](docs/MONITORING_ML_PIPELINE.md).

Start three processes:

```bash
.venv\Scripts\python -m havells_monitor.backend        # :8020  simulator (MOTOR_001, MOTOR_002) + ingestion + quality + features + models
cd website && npm run server                          # :8787  website API (+ /api/v1 pass-through to :8020)
cd website && npm run dev                             # :5173  website
```

Open **http://localhost:5173/#/monitor**. The dashboard shows:

* connection and simulator status;
* live charts: speed, current, temperature, voltage, vibration per axis, anomaly score, raw waveforms;
* KPI cards and the Isolation Forest / XGBoost results;
* alerts, data-quality warnings and the event log.

Controls: **Start / Pause / Resume / Stop / Reset** (reset applies only after a simulated protective stop) and a
**scenario** selector (healthy, variable load, overload, imbalance, overheating, jar jam, bearing degradation, sensor
fault, combined). The same actions are available over HTTP:

```bash
curl -X POST "http://localhost:8020/api/v1/simulator/scenario?motor_id=MOTOR_001" -H "Content-Type: application/json" -d "{\"scenario\":\"jar_jam\"}"
curl -X POST "http://localhost:8020/api/v1/simulator/reset?motor_id=MOTOR_001"
curl "http://localhost:8020/api/v1/monitor/MOTOR_001"            # the dashboard's feed
```

The simulator can also run as a separate device process over HTTP:
`python -m havells_monitor.backend --no-simulator`, then `python -m havells_monitor.synthetic_data.realtime_simulator`.

**Tests:**
* `.venv\Scripts\python -m pytest tests`
* `.venv\Scripts\python -m pytest database/test_database.py`
* `cd website && npm test`

---

## 1. Reference: Havells BLDC mixer grinders

| Model | Motor | Notes |
|---|---|---|
| Havells Grace Plus BLDC | 800 W BLDC | Lifetime warranty on motor |
| Havells Craft | 800 W BLDC | Lifetime warranty on motor; 1.5 L blending jar, 800 ml dry/wet jar, 400 ml chutney jar |
| Other Havells (Hydro Plus etc.) | 500–1000 W, non-BLDC | 1000 W model quoted at 22,000 RPM, 230 V, single-phase AC, with overload protector |

Sources: havells.com product pages (Grace Plus BLDC 800 W, Craft Mixer Grinder) and Croma listing for Hydro Plus.

**Working assumptions for your design (verify on the actual unit):**

- Mains input: 230 V, 50 Hz, single phase. A BLDC mixer converts this internally to a DC bus (roughly 310 V DC peak) and drives the 3-phase motor through an inverter.
- Rated input current at 800 W: about 3.5 to 4.5 A RMS from the mains (🔧 depends on efficiency and power factor).
- Operating speed: mixers run in the high-thousands to ~20,000 RPM range. Assume **15,000 to 22,000 RPM**, i.e. a rotation frequency of about 250 to 370 Hz (🔧 read from the controller or Hall sensors).
- Duty: mixer grinders are **short-time duty** appliances (some Havells models quote a 30-minute rating). Run time is therefore itself a health parameter.

---

## 2. Corrected architecture: three loops by speed

The key correction: **auto-stop must not sit at the end of the pipeline.** Safety runs first, locally, in parallel with everything else.

```mermaid
flowchart TD
    S[Sensors: phase current, 3-axis vibration, temp, RPM, voltages] --> SH[Sensor Health Monitor]
    SH --> F[Edge feature extraction]
    F --> R{Loop 1: Reflex rules, under 50 ms}
    R -- limit exceeded --> STOP[Cut motor drive + buzzer/LED]
    STOP --> EV[Event to cloud, Havells always notified]
    F --> A[Loop 2: Anomaly detection]
    A -- normal --> LOG[Store features only]
    A -- anomaly --> C[Fault classifier + severity]
    C --> RC[Loop 3: Root-cause agent over fault knowledge graph]
    RC --> CU[Customer popup]
    RC --> SV[Havells service dashboard + ticket]
    SV --> REC[Recommendation agent]
    REC --> H{Human approval}
    H --> FB[Feedback to training data]
    FB --> A
```

| Loop | Where | Speed | Contains AI? | Human? |
|---|---|---|---|---|
| 1. Reflex | Motor MCU (edge) | < 50 ms | No (deterministic) | No |
| 2. Intelligence | Edge + cloud | 100 ms to few seconds | Yes (ML) | No |
| 3. Agentic | Cloud | Seconds to minutes | Yes (graph + LLM) | Yes (HITL) |

---

## 3. Sensors and what each one is for

| Sensor / signal | Used for | Suggested spec | Notes |
|---|---|---|---|
| **1-phase current** (shunt or Hall) | Overload, stall, jar jam, winding fault, motor current signature (MCSA) | Sample ≥ 10 kHz, bandwidth ≥ 5 kHz | See limitation below |
| **3-axis accelerometer** (MEMS) | Bearing wear, imbalance, blade/jar looseness, mounting looseness | ≥ ±8 g range, ≥ 3.2 kHz ODR, ≥ 1.5 kHz bandwidth | Mount rigidly on the bearing housing, not on the plastic body |
| **Temperature** (NTC) | Winding/stator and controller heatsink overheating | 2 channels, 1 to 10 Hz | One near the stator, one on the inverter |
| **RPM** | Speed collapse, stall, load estimation | From Hall sensors (free in a BLDC) | Compare against commanded speed |
| **DC-bus voltage** | Supply sag/surge, controller health | 1 kHz | Cheap divider + ADC |
| **Mains voltage** (optional) | Brown-out and surge diagnosis | 1 kHz | Helps separate "bad supply" from "bad motor" |
| **Jar/lid interlock state** | Context (is a jar present?) | Digital | Avoids false alarms |
| **Run-time counter** | Duty-cycle protection | Digital | Short-time-duty appliance |

**Limitation of one phase current sensor:** it can detect overload, stall, jams and spectral signatures, but it **cannot reliably detect phase imbalance** or single-phase loss. Compensate by (a) adding a **DC-bus current** shunt, which is also needed for overcurrent protection, and (b) using the controller's own phase-fault flags if available. If budget allows, a second phase sensor makes imbalance detection possible.

**Vibration frequency note:** at ~20,000 RPM the rotation frequency is ~333 Hz, so useful content (1x, 2x, 3x harmonics, bearing sidebands) lies up to a few kHz. A 3.2 kHz ODR sensor covers harmonics well but only the lower bearing-defect bands. State this limit in your project report.

---

## 4. Sensor health monitoring (runs before everything else)

Rule: **never trust a model's output if its sensor is unhealthy.** A bad sensor must raise a "sensor fault," not a "motor fault," and must not silently feed the ML model.

### 4.1 Checks per sensor

| Check | How | Catches |
|---|---|---|
| **Range check** | Value inside physical limits (e.g. temp −20 to 150 °C, current 0 to ADC full-scale) | Open/short circuit, saturation |
| **Flat-line / stuck check** | Variance ≈ 0 for N seconds while motor is running | Stuck sensor, broken wire |
| **Rate-of-change check** | Max plausible slope (e.g. temp cannot jump 30 °C in 1 s) | Spikes, loose connection, EMI |
| **Noise-floor check** | Compare idle noise with baseline | Degraded sensor, bad grounding |
| **Zero-offset self-test** | At power-up with motor off: current ≈ 0, accelerometer reads ≈ 1 g on gravity axis | Offset drift, miscalibration |
| **Accelerometer self-test** | Use the chip's built-in self-test pin/register at boot | Dead or damaged MEMS |
| **Timing check** | Sample jitter, dropped samples, buffer overruns | Firmware or bus faults |
| **Communication check** | I2C/SPI errors, CRC failures | Wiring, bus problems |
| **Cross-sensor plausibility** | Physics consistency between signals (table below) | Subtle sensor faults |

### 4.2 Cross-sensor plausibility rules

| If this happens... | ...then this must also be true | Otherwise suspect |
|---|---|---|
| Current rises sharply | RPM drops or vibration rises, or load changed | Current sensor |
| Motor running (RPM > 0) | Vibration RMS above idle floor | Accelerometer |
| RPM > 0 | Current > no-load current | Current sensor / RPM Hall sensor |
| Temperature rises | Current or run time has been elevated | Temperature sensor |
| Vibration spikes on all 3 axes equally and at once | Real mechanical event (one axis dominant is more typical) | Accelerometer EMI or loose mount |

### 4.3 Output: sensor health score

- Each sensor gets a score from 0 to 1 and a state: **OK / DEGRADED / FAILED**.
- **DEGRADED:** keep running, lower model confidence, flag for service.
- **FAILED (safety-critical sensor, e.g. current or temp):** go to **safe state** (stop or limp mode), notify Havells.
- **FAILED (non-critical sensor, e.g. accelerometer):** continue with reduced protection, tell the customer and service team.

---

## 5. Parameters to monitor and starting thresholds

### 5.1 Raw signals and engineered features

| Signal | Features computed on the edge |
|---|---|
| Phase current | RMS, peak, crest factor, ripple, spectrum around fundamental (MCSA sidebands), rate of rise (di/dt) |
| Vibration X/Y/Z | RMS per axis, peak, crest factor, **kurtosis**, skewness, spectral energy at 1x / 2x / 3x RPM, high-frequency band energy (bearing), overall magnitude √(x²+y²+z²) |
| RPM | Mean, drop rate, ripple, deviation from commanded speed |
| Temperature | Absolute value, slope (°C/min), time above warning |
| DC-bus voltage | Mean, sag depth, ripple |
| Context | Run time, jar type/load mode (dry, wet, chutney), speed setting |

### 5.2 Reflex-loop limits (Loop 1, deterministic) 🔧

| Condition | Starting rule | Action |
|---|---|---|
| Overcurrent (hardware) | Comparator trips at ~2x to 2.5x rated peak, microseconds | Inverter shutdown (hardware) |
| Sustained overload | Current RMS > ~1.3x rated for > 5 to 10 s | Stop |
| **Stall / jam** | RPM falls below ~30% of commanded **and** current is high, for > 100 to 200 ms | Stop immediately |
| Sudden RPM collapse | RPM drop > ~40% in < 100 ms | Stop |
| Winding/stator over-temperature | Warn at ~90 °C, stop at ~110 °C (check winding insulation class of your motor) | Warn, then stop |
| Controller over-temperature | Per MOSFET/IGBT datasheet, with margin | Derate, then stop |
| DC-bus under/over-voltage | Outside ~±15% of nominal for > 50 ms | Stop |
| Duty-cycle exceeded | Continuous run > rated duty (e.g. 30 min or the manual's value) | Warn, then stop |
| Vibration severe | Overall RMS above ~3 to 5x baseline for > 1 s | Stop |
| Sensor critical failure | See section 4 | Safe state |
| Lid/jar interlock open | Interlock input | Stop (should already exist in hardware) |

**Design rules for Loop 1:**

- Use **hysteresis and debounce** so a single noise spike does not stop the motor.
- Overcurrent protection must also exist **in hardware**, independent of the MCU and any software.
- The motor must **never restart automatically** after a safety stop. A manual action is required.

### 5.3 Intelligence-loop signals (Loop 2, ML)

These are softer signals that indicate **developing** faults, not emergencies:

| Developing fault | Signature to watch |
|---|---|
| Bearing wear | Rising kurtosis and high-frequency vibration energy, new spectral sidebands, slowly rising temperature |
| Imbalance / blade damage | Rising 1x RPM vibration amplitude |
| Loose jar / mounting | Harmonics at 2x/3x RPM, vibration varying with load |
| Overload / heavy-load habit | Higher mean current and temperature slope for the load mode |
| Winding / insulation degradation | Rising current at same load and speed, rising temperature, MCSA sideband changes |
| Magnet demagnetisation (BLDC) | Higher current needed for the same torque/speed, torque ripple |
| Hall sensor fault | RPM jitter, commutation irregularity, failed plausibility with current |
| Controller / inverter degradation | Current ripple growth, bus voltage ripple, heatsink temp rise |
| Supply problem | Bus voltage sag with otherwise normal motor signals |
| Jar jam / blade blockage | Short current spike plus RPM dip, vibration burst |

---

## 6. Which model to use where

| Stage | Model | Runs on | Why |
|---|---|---|---|
| **Sensor health** | Rules + statistical checks (z-score, flat-line, physics residuals) | Edge MCU | Fast, explainable, no training data needed |
| **Reflex safety** | **Deterministic rules** with hysteresis (NOT ML) | Edge MCU + hardware comparator | Certifiable, predictable, instant |
| **Feature extraction** | DSP: FFT, RMS, kurtosis, filtering | Edge MCU | Reduces data volume before sending |
| **Operating-mode detection** (dry / wet / chutney, speed) | Small decision tree or k-means on current, RPM | Edge | Needed so anomaly detection compares like with like |
| **Anomaly detection (good vs bad)** | **Start:** Isolation Forest / one-class SVM / Mahalanobis distance per operating mode. **Upgrade:** tiny 1D-CNN or dense **autoencoder** (TinyML) using reconstruction error | Edge (small) or cloud | You have lots of healthy data and almost no fault data, so learn "normal" |
| **Fault classification** | **Start:** Random Forest / XGBoost / LightGBM on engineered features. **Upgrade:** 1D-CNN on vibration spectrograms once you have enough labeled data | Cloud (or edge if small) | Works well with small tabular data, explainable via feature importance |
| **Severity and confidence** | Calibrated classifier probabilities + rule table | Cloud | Decides the route (log, recommend, escalate) |
| **Trend / health index** | EWMA, Kalman filter, simple regression | Cloud | Detects slow drift early |
| **Remaining useful life** (optional, later) | LSTM / GRU or survival model | Cloud | Needs run-to-failure data, so make it a stretch goal |
| **Root-cause reasoning** | **Fault knowledge graph + Bayesian network** (from FMEA/fault tree) | Cloud | Deterministic and explainable, LLM not needed for the logic |
| **Explanation text** | **LLM** (explanation only) | Cloud | Turns graph results into plain language |
| **Recommendations** | **RAG over service manuals, past tickets, parts catalogue**, plus LLM | Cloud | Grounded answers, no invention |
| **Feedback learning** | Scheduled retraining (MLOps pipeline) | Cloud | Improves with every confirmed diagnosis |

**Training data tip:** you will not have many real faults. Generate labeled fault data by **seeding faults on test motors** (add imbalance weights, run a worn or damaged bearing, block the jar, restrict ventilation, drop the supply voltage) and by simulation. Record the fault label with every run.

---

## 7. Which type of agent to use where

**Principle:** use an agent only where reasoning, tools, or flexibility add value. Anything safety-critical or fast is **not** an agent.

| Component | Agent type | Autonomy | Role |
|---|---|---|---|
| **Safety controller** | **Not an agent.** Deterministic reflex controller | Full, safe direction only | Stops the motor |
| **Sensor-health agent** | **Simple reflex / rule-based agent** | Full (flags and degrades) | Validates data, raises sensor faults |
| **Monitoring agent** | **Reactive, model-based agent** (state + anomaly model) | Full | Watches the stream, flags anomalies, routes by severity |
| **Diagnostic agent** | **Tool-using agent** calling the classifier and trend tools | Full (no side effects) | Classifies the fault, attaches confidence and evidence |
| **Root-cause agent** | **ReAct-style tool-using agent over a knowledge graph** (query graph, check evidence, rank causes) | Advisory | Builds the dependency graph, ranks the root cause |
| **Recommendation agent** | **Planner + RAG agent** | Advisory (proposes only) | Proposes actions, parts, urgency |
| **Notification / ticket agent** | **Deterministic workflow agent** (no LLM decisions) | Full for notifications, creates draft tickets | Customer popup, Havells alert, service ticket |
| **HITL gate** | Human approval step | Human decides | Approve / edit / reject |
| **Learning agent** | **Offline learning agent** (batch) | Needs human sign-off before deploying a model | Retrains from feedback |
| **Orchestrator** | **Supervisor pattern** (e.g. LangGraph) | Coordinates the above | Routes events between agents, keeps an audit log |

### Agent guardrails

- Agents may **read, analyse, recommend, notify**. Agents may **not** restart the motor, change safety limits, or push firmware without a human.
- LLM output is used for **explanations and wording**, never for the stop decision.
- Every agent action is **logged** (who, what, evidence, time) for traceability.
- The root-cause agent must cite the **sensor evidence** behind each conclusion and show a confidence value. Below a confidence threshold it should say "uncertain, service inspection needed."

---

## 8. Root-cause dependency graph

Build it on top of a **predefined fault knowledge graph** (from your FMEA), not from scratch every time. Live signals light up nodes and the agent finds the most likely root.

```mermaid
flowchart LR
    VENT[Blocked ventilation / dust] --> TEMP[Motor temp rising]
    OVL[Heavy / overfilled load] --> CUR[High current]
    CUR --> TEMP
    BRG[Bearing wear] --> VIB[High-frequency vibration]
    BRG --> FRI[Extra friction]
    FRI --> CUR
    IMB[Blade or jar imbalance] --> VIB1[High 1x RPM vibration]
    TEMP --> SHUT[Overheat risk, stop]
    CUR --> SHUT
    SUPP[Low bus voltage] --> RPMD[RPM drop]
    RPMD --> CUR
```

**How to read it:** if temperature, current and high-frequency vibration are all up, the agent traces backward and finds that **bearing wear** explains all three. Fixing only the "high temperature" symptom would not cure it.

**Shown to the customer (simple):** "Motor is getting too hot. Please let it rest and check that the vents are clear."
**Shown to Havells service (detailed):** the graph, sensor trends, confidence, suggested part and action.

---

## 9. Severity routing and HITL

| Severity | Trigger | System action | Human involvement |
|---|---|---|---|
| **Info** | Minor drift, mode-normal | Log, in-app tip | None |
| **Warning** | Developing fault, confidence medium+ | Customer popup, Havells dashboard flag | Service reviews |
| **Critical** | Fault likely within hours or days | Customer popup (urgent), auto-ticket draft, recommendation | **HITL approval** by service engineer, customer confirms visit |
| **Emergency** | Reflex limit exceeded | **Motor already stopped by Loop 1**, event sent | Service notified immediately, restart only manually |

**HITL actions for the service engineer:** approve, edit, reject, or request more data. The outcome (what was really wrong, which part was replaced) goes back into the training data.

**Autonomy rule:** the system acts alone **only in the safe direction (stopping)**. Restarting, changing limits or updating software always needs a human.

---

## 10. Data pipeline

1. **Device:** sample sensors, run health checks, extract features, run Loop 1.
2. **Transport:** MQTT (QoS 1) over TLS. Send **features** continuously, send **raw waveforms only around anomaly or stop events**.
3. **Offline buffering:** store events locally if there is no internet and sync when back, so no safety event is ever lost.
4. **Stream processing:** validate, timestamp, tag with device ID and operating mode (e.g. Kafka / MQTT broker + a small processor).
5. **Storage:** time-series DB (TimescaleDB or InfluxDB) for features, object storage for raw event snapshots, graph DB (Neo4j or an in-memory graph) for the fault knowledge graph.
6. **Model serving:** anomaly and classification models behind a simple API, plus the on-device model.

---

## 11. Latency budget

| Step | Target |
|---|---|
| Sensor sampling + feature window | 10 to 50 ms |
| Reflex decision and motor cut | **< 50 ms** (hardware overcurrent: microseconds) |
| Edge anomaly score | 100 to 500 ms |
| Upload features to cloud | 0.2 to 1 s |
| Fault classification + severity | < 1 s |
| Root-cause agent + graph | 2 to 10 s |
| Customer popup | < 15 s from detection |
| Havells ticket + recommendation | Seconds to minutes (async) |

"Real time" here means: **the stop is instant and local**, the diagnosis is near-real-time, the human decision is asynchronous.
11111
---

## 12. Fail-safe principles

- If a **safety-critical sensor fails**, the **model crashes**, or the **network drops**: Loop 1 keeps protecting the motor locally.
- Use a **watchdog timer** on the MCU. If firmware hangs, the drive is disabled.
- Defaults are always the **safe state** (motor off).
- Protection is **layered**: hardware overcurrent, then MCU rules, then ML, then agents. Each layer works without the ones above it.
- All events carry a timestamp and are buffered and delivered later if needed.

---

## 13. Suggested build plan

| Phase | What to build | Outcome |
|---|---|---|
| 1 | Sensors, MCU firmware, sensor-health checks, Loop 1 rules | Safe motor that stops on jam/overheat |
| 2 | Data pipeline and healthy-data collection across modes and loads | Baseline "normal" |
| 3 | Fault seeding experiments, feature engineering, anomaly model | Good vs bad filter |
| 4 | Fault classifier, severity scoring | Labeled fault types |
| 5 | Knowledge graph, root-cause agent, popup and service dashboard | Explainable diagnosis |
| 6 | Recommendation agent with RAG, HITL workflow, feedback loop | Closed loop |

**Demo tip:** the most convincing live demo is a **jar jam** (instant stop, within 50 ms), a **blocked-vent** overheating warning with the root-cause graph, and a **bearing/imbalance** case flagged early by vibration before it becomes an emergency.

---

## 14. One-line summary

**Sense → Sensor health check → Edge features → Reflex rules (instant stop) ‖ Anomaly detection → Fault classification → Root-cause graph → Customer popup + Havells ticket → Recommendation → HITL → Feedback to model**

The `‖` means safety runs **in parallel with** intelligence, never behind it.
---

## 15. Repository map

| Path | What |
|---|---|
| `website/` | Project website, accounts, alert policy, ElevenLabs/Twilio call agent, live fleet replay. See `website/README.md`. |
| `data/mixer/mixer.db`, `data/mixer/waveforms/` | Fault-only SQLite database (schema in `database/schema.sql`) built from the `synthetic_v1` dataset, plus raw waveforms. |
| `database/` | Database access (`db.py`), live fault capture (`fault_capture.py`: rolling pre-fault buffer, saves only around faults), importer, tests. |
| `models/`, `py files/`, `dataset_loaders.py` | Feature engineering, classifiers and the UOEMD/ESTOGU model comparison. Details in `docs/MODEL_PIPELINE.md`. |

Python: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`, then
`.venv/bin/python -m unittest database.test_database tests.test_dataset_loaders tests.test_model_comparison`.
On macOS, LightGBM also needs `brew install libomp`.
