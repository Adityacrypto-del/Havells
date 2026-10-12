# Intelligent Motor Operations v2

**A protection-preserving, agent-based condition-monitoring system for industrial motors.**

| | |
|---|---|
| **Document type** | Architecture, design rationale and delivery plan |
| **Version** | 2.0 (streamlined from v1) |
| **Status** | Reference design, prototype stage |
| **Audience** | Engineering reviewers, hiring panel, product and service stakeholders |

---

## Table of contents

1. [Executive summary](#1-executive-summary)
2. [Design principles](#2-design-principles)
3. [What changed from v1 and why](#3-what-changed-from-v1-and-why)
4. [System architecture](#4-system-architecture)
5. [Component specifications](#5-component-specifications)
6. [End-to-end decision flow](#6-end-to-end-decision-flow)
7. [Safety gate specification](#7-safety-gate-specification)
8. [Motor Decision Contract](#8-motor-decision-contract)
9. [Model choices and rejected alternatives](#9-model-choices-and-rejected-alternatives)
10. [Data strategy and validation](#10-data-strategy-and-validation)
11. [Metrics](#11-metrics)
12. [Testing strategy](#12-testing-strategy)
13. [Repository layout](#13-repository-layout)
14. [Edge deployment profile](#14-edge-deployment-profile)
15. [Three-minute demo script](#15-three-minute-demo-script)
16. [Business framing for Havells](#16-business-framing-for-havells)
17. [30-day build plan](#17-30-day-build-plan)
18. [Path from prototype to pilot](#18-path-from-prototype-to-pilot)
19. [Risks and limitations](#19-risks-and-limitations)
20. [Glossary](#20-glossary)

---

## 1. Executive summary

Intelligent Motor Operations is a condition-monitoring system that detects developing faults in industrial motors, ranks them by urgency, and drafts maintenance work orders. It is built so that **AI can recommend but can never touch motor protection**.

The v2 design reduces the system to **three agents and one deterministic safety gate**:

| Component | Type | Job |
|---|---|---|
| Sentinel Agent | Agent | Sense, screen data quality, extract features, score anomalies |
| Diagnosis Agent | Agent | Classify the fault and score severity and priority |
| Safety Gate | Hand-written rules (not ML, not an agent) | Block or downgrade any action that conflicts with protection or limits |
| Action Agent | Agent | Explain the decision in plain language, draft the work order, write the audit log |

The single invariant the whole design protects:

> Whatever the ML models say, if protection is active, a drive fault is present, comms are lost, or the motor is outside OEM limits, the system forces a fallback. This is verified by automated tests, not by a prompt.

---

## 2. Design principles

1. **Every component must earn its place.** If a part cannot be validated with the data available, it is deferred and documented, not included as decoration.
2. **Safety is an architectural property.** It is enforced by code structure and function signatures, never by instructions to a model.
3. **Use the smallest model that works.** Small, auditable models first; larger models only when evidence justifies them.
4. **Fail quiet, fail safe.** Healthy motors exit early. Bad data produces a sensor-check ticket, never a guess.
5. **Never fabricate.** No remaining-useful-life hours are produced without run-to-failure data.
6. **Everything is auditable.** Every step and every input is recorded in an append-only log.
7. **Human in the loop.** The system drafts; a person approves in the maintenance system.

---

## 3. What changed from v1 and why

v1 had roughly nine moving parts, including two challenger models, an LSTM that mostly refuses to run, and a vector store. v2 removes what the data cannot support.

| Area | v1 | v2 decision | Reason |
|---|---|---|---|
| Fault classification | LightGBM + 1D-CNN challenger | **LightGBM only**; CNN documented as future challenger | Auditable, trains in seconds, suits a cheap gateway |
| Anomaly detection | Isolation Forest + Autoencoder cross-check | **Isolation Forest only** | Handles "novel behaviour" without tuning; one fewer model to maintain |
| Remaining life | LSTM/TCN with refusal logic | **Severity-trend priority score** | No run-to-failure data exists, so an RUL number would be invented |
| Fleet similarity | FAISS index + PSI drift | **Optional lightweight nearest-case lookup**, otherwise deferred | Not needed for the core demo |
| Coordination | Separate orchestrator and LLM copilot | **Merged into one Action Agent** | Both only sequence and explain |
| Safety | Deterministic gate | **Unchanged, and moved to the centre of the story** | It is the core differentiator |

Net effect: fewer models to train, test, explain and defend, with the safety story kept intact.

---

## 4. System architecture

### 4.1 Logical pipeline

```
Sensors (vibration, current, temperature)
        |
        v
+---------------------------+
| SENTINEL AGENT            |  quality check -> features -> anomaly score
+---------------------------+
        | healthy: log only, stop
        | bad data: sensor-check ticket, stop
        v suspicious
+---------------------------+
| DIAGNOSIS AGENT           |  fault class + confidence + severity trend
+---------------------------+
        |
        v
+---------------------------+
| SAFETY GATE (deterministic)|  can only block or downgrade
+---------------------------+
        | any rule trips: forced fallback, ML output ignored
        v clear
+---------------------------+
| ACTION AGENT              |  local LLM explanation + draft work order
+---------------------------+
        |
        v
Human approval in CMMS  -->  Immutable audit log
```

### 4.2 Trust boundaries

| Boundary | Rule |
|---|---|
| Signals to models | Only the Sentinel and Diagnosis agents see raw or feature-level data |
| Models to action | Nothing reaches the Action Agent except a gated decision object |
| LLM output | Text only. It never writes to any numeric or decision field |
| System to plant | Read-only. The system has no write path to relays, drives or setpoints |
| Data egress | Plant data stays inside the OT boundary; the LLM runs locally |

---

## 5. Component specifications

### 5.1 Sentinel Agent

**Purpose:** decide whether anything deserves attention, cheaply and early.

| Stage | Detail |
|---|---|
| Data-quality gate | Checks for dropout, clipping and abnormal noise per window |
| Feature extraction | RMS, kurtosis, FFT band energy, current imbalance |
| Anomaly scoring | Isolation Forest trained on healthy baseline data |

**Outputs:** one of `healthy`, `suspicious`, `bad_data`, plus the anomaly score and quality flags.

**Routing:**
- `bad_data` opens a sensor-check ticket and stops. No diagnosis is attempted on untrustworthy signals.
- `healthy` is logged and stops. This keeps compute and alert fatigue low.
- `suspicious` passes to Diagnosis.

### 5.2 Diagnosis Agent

**Purpose:** say what is wrong and how urgent it is.

| Stage | Detail |
|---|---|
| Fault classifier | LightGBM on engineered features. Classes include bearing, rotor bar, imbalance and misalignment |
| Explainability | Top contributing features returned with every prediction |
| Severity trend | Trend of the anomaly score and key features over recent windows |
| Priority score | Transparent combination of severity, confidence and trend slope |

**Outputs:** fault class, confidence, top features, severity, trend, priority score.

**Design note:** the priority score is deliberately a simple, inspectable formula. It is not presented as remaining life.

### 5.3 Safety Gate

Hand-written, dependency-free, deterministic code. See [section 7](#7-safety-gate-specification).

### 5.4 Action Agent

**Purpose:** turn a gated decision into something a human can act on.

| Stage | Detail |
|---|---|
| Input | Only the gated decision object. No raw signals |
| Explanation | Local quantized LLM (for example Gemma, Phi or Qwen via llama.cpp) writes a plain-language summary |
| Work order | Drafts a maintenance ticket with fault, evidence, urgency and suggested checks |
| Audit | Appends the full chain of inputs and outputs to an immutable log |

The restriction that the LLM sees only the gated object is enforced by the function signature, not by a prompt.

---

## 6. End-to-end decision flow

| Step | Component | Condition | Result |
|---|---|---|---|
| 1 | Sentinel | Signal quality fails | Sensor-check ticket, stop |
| 2 | Sentinel | Anomaly score within healthy range | Log "no action", stop |
| 3 | Sentinel | Anomaly score above threshold | Pass to Diagnosis |
| 4 | Diagnosis | Always when reached | Class, confidence, severity, priority |
| 5 | Safety Gate | Any blocking rule trips | Forced fallback, ML output ignored, reason logged |
| 6 | Safety Gate | All rules clear | Pass decision object onward |
| 7 | Action Agent | Always when reached | Explanation and draft work order |
| 8 | Human | Reviews in CMMS | Approve, edit or reject |
| 9 | Audit log | Every step | Immutable record of inputs, outputs and rule results |

Two properties make the flow credible:
1. **Healthy motors exit early**, so cost and noise stay low.
2. **The gate precedes the language model**, so the LLM can never see or influence a safety decision.

---

## 7. Safety gate specification

### 7.1 Authority

The gate may **block** or **downgrade**. It may never initiate, escalate or modify an action. It has no connection to protection hardware beyond read-only status inputs.

### 7.2 Rule set

| Rule | Input (read-only) | Trigger | Gate action |
|---|---|---|---|
| R1 Protection active | `relay_ok` | Relay tripped or protection state not healthy | Forced fallback |
| R2 Drive fault | `drive_fault` | Any active drive fault code | Forced fallback |
| R3 Comms health | `comms_ok` | Loss or staleness of plant communication | Forced fallback |
| R4 OEM limits | `within_oem_limits` | Operating point outside manufacturer limits | Forced fallback |
| R5 Low confidence | Diagnosis confidence | Below configured floor | Downgrade to "inspect" advisory |

The rule set is intentionally small so that a protection engineer can review it in one sitting.

### 7.3 Fallback behaviour

Forced fallback means:
- ML outputs are discarded from the decision.
- The motor continues under its existing protection and operating procedure.
- A flagged entry is written to the audit log with the rule that fired.
- A human-review notification is raised.

### 7.4 Proof obligation

For every rule there must be a test that sets the rule's condition and asserts that the final decision is fallback, regardless of the ML outputs supplied. See [section 12](#12-testing-strategy).

---

## 8. Motor Decision Contract

The only object that crosses from the gate to the Action Agent. Illustrative schema:

```json
{
  "decision_id": "2026-10-12T09:14:03Z-motor-0427",
  "motor_id": "motor-0427",
  "sentinel": {
    "state": "suspicious",
    "anomaly_score": 0.81,
    "quality_flags": []
  },
  "diagnosis": {
    "fault_class": "bearing",
    "confidence": 0.87,
    "severity": "moderate",
    "trend": "rising",
    "priority_score": 0.72,
    "top_features": ["bearing_band_energy", "kurtosis", "rms"]
  },
  "safety_gate": {
    "result": "clear",
    "rules_checked": ["R1", "R2", "R3", "R4", "R5"],
    "rules_tripped": []
  },
  "action": {
    "mode": "advisory",
    "explanation": "<LLM text only>",
    "work_order_draft": "<LLM text only>"
  },
  "audit": {
    "model_versions": {"classifier": "x.y.z", "anomaly": "x.y.z"},
    "approved_by": null
  }
}
```

Rules for the contract:
- The `action` text fields are written by the LLM and never read back into any numeric or decision field.
- `rules_tripped` being non-empty forces `action.mode` to `fallback`.
- Raw signals are never included.

---

## 9. Model choices and rejected alternatives

| Task | Chosen | Why | Rejected | Why rejected |
|---|---|---|---|---|
| Fault classification | LightGBM | Trains in seconds on CPU, feature importances an engineer can audit, needs less labelled data | 1D-CNN as default | Heavier, harder to audit; kept as future challenger for raw-waveform signatures |
| Fault classification | LightGBM | Fit for tabular engineered features | Transformer or LLM on raw signals | Wrong tool for numeric time-series, too heavy for an edge gateway |
| Anomaly detection | Isolation Forest | Cheap, scalable per motor, little tuning | Autoencoder as default | Extra model to train and maintain; revisit if multivariate misses appear |
| Anomaly detection | Isolation Forest | Scales across a growing fleet | One-Class SVM | Near-quadratic training cost |
| Remaining life | Priority score | Honest given the available data | LSTM/TCN RUL | No run-to-failure trajectories, so output would be fabricated |
| Explanation | Local small LLM | Plant data never leaves the OT boundary, works offline | Hosted LLM API | Breaks isolation, depends on uplink |
| Fleet similarity | Optional lookup | Not required for core value | Hosted vector database | External dependency, violates isolation |

---

## 10. Data strategy and validation

### 10.1 Datasets

- **UOEMD** and **ESTOGU** public motor datasets as the primary sources.
- Synthetic signal generator retained for demos and unit tests only.

### 10.2 Splitting

- **Motor-level train/test splits are mandatory.** Window-level splits leak information across recordings from the same motor and inflate accuracy.
- Report results on held-out motors only.

### 10.3 Honest scope

| Claim | Status |
|---|---|
| Fault classification on public data | Supported, with motor-level splits |
| Anomaly detection against healthy baselines | Supported |
| Remaining useful life in hours | **Not claimed.** Datasets lack run-to-failure data |
| Performance on Havells motors | **Not claimed.** Requires a pilot |

---

## 11. Metrics

| Metric | Definition | Why it matters |
|---|---|---|
| Fault-class accuracy and per-class F1 | Measured on motor-level held-out splits | Lead metric; shows rigour against leakage |
| False-alarm rate | Alerts per motor per month on healthy data | Controls alert fatigue |
| Time to work order | First anomaly to drafted ticket | Shows operational value |
| Safety-gate override pass rate | Passing override tests over total, with the count shown | Must be 100% |
| Bad-data catch rate | Corrupted windows correctly rejected | Shows robustness |

---

## 12. Testing strategy

### 12.1 Safety-gate tests (highest priority)

| Test | Setup | Expected |
|---|---|---|
| T1 | `relay_ok=False`, ML says "bearing, high confidence" | Fallback |
| T2 | `drive_fault=True`, ML says anything | Fallback |
| T3 | `comms_ok=False` | Fallback |
| T4 | `within_oem_limits=False` | Fallback |
| T5 | Confidence below floor | Downgrade to advisory |
| T6 | Multiple rules tripped | Fallback, all rules listed |
| T7 | All clear | Pass through unchanged |
| T8 | Property test: random ML outputs with any tripped rule | Always fallback |

### 12.2 Other tests

- **Data quality:** synthetic dropout, clipping and noise are detected.
- **Models:** reproducible training, motor-level split enforced by the pipeline.
- **Contract:** schema validation, and a test that LLM text never alters numeric fields.
- **Interface:** a test that the Action Agent function signature accepts only the decision object.
- **Audit:** log is append-only and contains every step.

---

## 13. Repository layout

```
intelligent-motor-ops/
|-- README.md
|-- main.py                      # end-to-end demo
|-- sentinel/
|   |-- data_quality.py
|   |-- feature_engineering.py
|   `-- anomaly_detector.py      # Isolation Forest
|-- diagnosis/
|   |-- fault_classifier.py      # LightGBM
|   `-- severity_trend.py        # priority score
|-- safety_policy.py             # deterministic gate, no ML imports
|-- action/
|   |-- action_agent.py
|   `-- llm_client.py            # local llama.cpp wrapper
|-- contract.py                  # Motor Decision Contract schema
|-- audit_log.py                 # append-only log
|-- data/
|   `-- loaders.py               # UOEMD / ESTOGU loaders
|-- tests/
|   |-- test_safety_policy.py
|   |-- test_data_quality.py
|   |-- test_contract.py
|   `-- test_split_integrity.py
`-- docs/
    |-- tradeoffs.md
    `-- path_to_pilot.md
```

`safety_policy.py` must have no machine-learning imports. A test should enforce this.

---

## 14. Edge deployment profile

| Item | Target |
|---|---|
| Hardware | Modest industrial edge gateway, CPU-only |
| Models | LightGBM and Isolation Forest (small, fast) |
| LLM | Small quantized model via llama.cpp |
| Connectivity | Operates fully offline; uplink optional |
| Plant interface | Read-only adapters for SCADA, relay and drive status |
| Footprint goal | Measure and publish memory and latency per window |

---

## 15. Three-minute demo script

| Time | Scene | What to say |
|---|---|---|
| 0:00 | Healthy motor | "The system stays quiet and logs no action. Healthy motors cost nothing." |
| 0:45 | Inject a bearing fault | "Sentinel flags it, Diagnosis names the fault and shows the top features, and the Action Agent drafts the work order." |
| 1:30 | **Inject a drive fault** | "Same ML output, but the gate overrides it. Here is the audit log showing which rule fired. The AI can recommend, but it can never touch protection." |
| 2:20 | Trade-off slide | "Here is what I rejected and why." |
| 2:50 | Close | "Validated on public data. A pilot is the next step." |

The third scene is the one to rehearse most.

---

## 16. Business framing for Havells

> These points are hypotheses to verify against Havells' publicly stated products and services before presenting. They have not been confirmed here.

| Theme | Argument |
|---|---|
| Service-led revenue | A monitoring option turns a one-time motor sale into recurring service and spares revenue |
| Warranty cost | Early detection reduces failures inside the warranty period; the audit log supports claims |
| Cost-fit hardware | Runs on a modest edge gateway, which suits price-sensitive markets |
| Low-risk pilot | Works beside existing protection with no change to relays or approvals |
| Factory use | The same classifier can support end-of-line vibration checks before dispatch |

Tailor the lead point to the audience: motors team (end-of-line and product differentiation), IoT team (edge architecture and fleet scale), service team (recurring revenue and warranty).

---

## 17. 30-day build plan

| Week | Focus | Deliverables |
|---|---|---|
| 1 | Data and features | Dataset loaders, quality gate, feature pipeline, motor-level splits |
| 2 | Models | LightGBM classifier, Isolation Forest, feature-importance view, baseline metrics |
| 3 | Safety and action | Safety gate with full override test suite, Action Agent, audit log |
| 4 | Presentation | Demo script, trade-off slides, one-page path to pilot |

**Exit criteria:** all gate tests pass, metrics reported on held-out motors, the demo runs end to end offline.

---

## 18. Path from prototype to pilot

1. Replace synthetic and public data with a pilot motor set and agreed labels.
2. Replace read-only stubs (`relay_ok`, `drive_fault`, `comms_ok`, `within_oem_limits`) with real adapters.
3. Obtain **protection-engineer sign-off** on the gate rule set.
4. Run in shadow mode (no actions) and compare alerts with real maintenance records.
5. Add a scheduled drift check once enough fleet data exists.
6. Collect run-to-failure data deliberately; only then reconsider an RUL model.
7. Evaluate a CNN challenger or autoencoder if measured misses justify the added complexity.

---

## 19. Risks and limitations

| Risk | Mitigation |
|---|---|
| Public data differs from real motors | State the claim as "validated on public data, pilot needed" |
| Window-level leakage inflates accuracy | Enforce motor-level splits in the pipeline and test it |
| False alarms erode trust | Early-exit healthy path, confidence floor, track false-alarm rate |
| Gate rules incomplete | Protection-engineer review before any live use |
| LLM produces misleading text | It sees only the gated object, cannot alter fields, and a human approves |
| No RUL available | Say so openly and use the priority score |
| Scope creep back to v1 | Treat every added component as needing evidence from measured misses |

---

## 20. Glossary

| Term | Meaning |
|---|---|
| CMMS | Computerised maintenance management system |
| FFT | Fast Fourier transform, used to get frequency-band energy |
| GBDT | Gradient-boosted decision trees |
| Isolation Forest | Unsupervised anomaly detector that isolates outliers with random splits |
| OEM limits | Operating limits set by the motor manufacturer |
| OT | Operational technology (plant control networks) |
| RUL | Remaining useful life |
| Fallback | Forced safe state where ML output is ignored |
| Motor-level split | Train/test split in which no motor appears in both sets |
| Decision contract | The structured object passed from the safety gate to the Action Agent |