// All site content. Source: project README. Do not add numbers that are not here.

export const PROJECT = {
  brand: 'Kyro',
  title: 'Agentic Predictive-Safety System',
  device: 'Havells BLDC Mixer Grinder',
  summary: 'Sense → Sensor health check → Edge features → Reflex rules (instant stop) ‖ Anomaly detection → Fault classification → Root-cause graph → Customer popup + Havells ticket → Recommendation → HITL → Feedback to model',
  parallelNote: 'Safety runs in parallel with intelligence, never behind it.',
  numbersDisclaimer: 'Havells publishes marketing specs (e.g. 800 W BLDC, lifetime motor warranty) but not rated phase current, RPM, winding class or vibration limits. Every threshold here is a starting value derived from physics and general practice. Calibrate on your own healthy motor before trusting it.',
};

export const REFERENCE_MODELS = [
  { model: 'Havells Grace Plus BLDC', motor: '800 W BLDC', notes: 'Lifetime warranty on motor' },
  { model: 'Havells Craft', motor: '800 W BLDC', notes: 'Lifetime motor warranty; 1.5 L blending jar, 800 ml dry/wet jar, 400 ml chutney jar' },
  { model: 'Other Havells (e.g. Hydro Plus)', motor: '500–1000 W, non-BLDC', notes: '1000 W model quoted at 22,000 RPM, 230 V single-phase AC, with overload protector' },
];

export const ASSUMPTIONS = [ // all "verify on the actual unit"
  'Mains: 230 V, 50 Hz, single phase; internal DC bus ≈ 310 V DC peak; 3-phase inverter drive',
  'Rated input current at 800 W ≈ 3.5–4.5 A RMS (🔧 depends on efficiency and power factor)',
  'Operating speed assumed 15,000–22,000 RPM → rotation frequency ≈ 250–370 Hz (🔧 read from controller/Hall sensors)',
  'Short-time-duty appliance (some Havells models quote 30 min), so run time is itself a health parameter',
];

export const LOOPS = [
  { id: 1, name: 'Reflex',       where: 'Motor MCU (edge)',   speed: '< 50 ms',                ai: 'No (deterministic)', human: 'No'  },
  { id: 2, name: 'Intelligence', where: 'Edge + cloud',       speed: '100 ms – few seconds',   ai: 'Yes (ML)',           human: 'No'  },
  { id: 3, name: 'Agentic',      where: 'Cloud',              speed: 'Seconds – minutes',      ai: 'Yes (graph + LLM)',  human: 'Yes (HITL)' },
];

export const SENSORS = [
  { name: '1-phase current', icon: 'Activity',    use: 'Overload, stall, jar jam, winding fault, MCSA', spec: '≥ 10 kHz sample, ≥ 5 kHz bandwidth', note: 'Cannot reliably detect phase imbalance or single-phase loss. Compensate with a DC-bus current shunt and controller phase-fault flags; a 2nd phase sensor enables imbalance detection.' },
  { name: '3-axis accelerometer', icon: 'Vibrate', use: 'Bearing wear, imbalance, blade/jar looseness, mounting looseness', spec: '≥ ±8 g, ≥ 3.2 kHz ODR, ≥ 1.5 kHz bandwidth', note: 'Mount rigidly on the bearing housing, not the plastic body. At ~20,000 RPM (~333 Hz) 3.2 kHz ODR covers harmonics well but only lower bearing-defect bands.' },
  { name: 'Temperature (NTC)', icon: 'Thermometer', use: 'Winding/stator and heatsink overheating', spec: '2 channels (stator, inverter), 1–10 Hz', note: '' },
  { name: 'RPM (Hall sensors)', icon: 'Gauge',  use: 'Speed collapse, stall, load estimation', spec: 'Free in a BLDC; compare against commanded speed', note: '' },
  { name: 'DC-bus voltage', icon: 'Zap',        use: 'Supply sag/surge, controller health', spec: '1 kHz, divider + ADC', note: '' },
  { name: 'Mains voltage (optional)', icon: 'Plug', use: 'Separate "bad supply" from "bad motor"', spec: '1 kHz', note: '' },
  { name: 'Jar/lid interlock', icon: 'Lock',    use: 'Context: is a jar present? Avoids false alarms', spec: 'Digital', note: '' },
  { name: 'Run-time counter', icon: 'Timer',    use: 'Duty-cycle protection', spec: 'Digital', note: '' },
];

export const SENSOR_HEALTH_CHECKS = [
  ['Range check', 'Value inside physical limits', 'Open/short, saturation'],
  ['Flat-line / stuck', 'Variance ≈ 0 for N s while running', 'Stuck sensor, broken wire'],
  ['Rate-of-change', 'Max plausible slope (temp cannot jump 30 °C in 1 s)', 'Spikes, loose connection, EMI'],
  ['Noise floor', 'Compare idle noise to baseline', 'Degraded sensor, bad grounding'],
  ['Zero-offset self-test', 'Boot, motor off: current ≈ 0, accel ≈ 1 g on gravity axis', 'Offset drift'],
  ['Accelerometer self-test', 'Chip built-in self-test at boot', 'Dead MEMS'],
  ['Timing check', 'Jitter, dropped samples, overruns', 'Firmware/bus faults'],
  ['Communication check', 'I2C/SPI errors, CRC failures', 'Wiring, bus problems'],
  ['Cross-sensor plausibility', 'Physics consistency between signals', 'Subtle sensor faults'],
];
// Sensor states: OK / DEGRADED (keep running, lower confidence, flag service) / FAILED (safety-critical → safe state + notify Havells; non-critical → reduced protection + inform)
export const SENSOR_STATES = [
  { state: 'OK', color: '#22C55E', text: 'Trusted. Feeds features and models normally.' },
  { state: 'DEGRADED', color: '#F2A900', text: 'Keep running, lower model confidence, flag for service.' },
  { state: 'FAILED', color: '#E31E24', text: 'Safety-critical → safe state + notify Havells. Non-critical → reduced protection + inform customer and service.' },
];

export const REFLEX_RULES = [ // all 🔧
  { cond: 'Overcurrent (hardware)',        rule: 'Comparator trips at ~2x–2.5x rated peak, microseconds', action: 'Inverter shutdown (hardware)' },
  { cond: 'Sustained overload',            rule: 'Current RMS > ~1.3x rated for > 5–10 s',               action: 'Stop' },
  { cond: 'Stall / jam',                   rule: 'RPM < ~30% of commanded AND current high, > 100–200 ms', action: 'Stop immediately' },
  { cond: 'Sudden RPM collapse',           rule: 'RPM drop > ~40% in < 100 ms',                          action: 'Stop' },
  { cond: 'Winding over-temperature',      rule: 'Warn ~90 °C, stop ~110 °C (check insulation class)',   action: 'Warn, then stop' },
  { cond: 'Controller over-temperature',   rule: 'Per MOSFET/IGBT datasheet with margin',                action: 'Derate, then stop' },
  { cond: 'DC-bus under/over-voltage',     rule: 'Outside ~±15% nominal for > 50 ms',                    action: 'Stop' },
  { cond: 'Duty-cycle exceeded',           rule: 'Continuous run > rated duty (e.g. 30 min or manual)',  action: 'Warn, then stop' },
  { cond: 'Severe vibration',              rule: 'Overall RMS ~3–5x baseline for > 1 s',                 action: 'Stop' },
  { cond: 'Sensor critical failure',       rule: 'See sensor health',                                    action: 'Safe state' },
  { cond: 'Lid/jar interlock open',        rule: 'Interlock input (hardware already)',                   action: 'Stop' },
];
export const LOOP1_DESIGN_RULES = [
  'Hysteresis and debounce so one noise spike does not stop the motor',
  'Overcurrent protection also exists in hardware, independent of MCU and software',
  'The motor never restarts automatically after a safety stop; manual action required',
];

export const DEVELOPING_FAULTS = [
  ['Bearing wear', 'Rising kurtosis and high-frequency vibration energy, new sidebands, slowly rising temperature'],
  ['Imbalance / blade damage', 'Rising 1x RPM vibration amplitude'],
  ['Loose jar / mounting', 'Harmonics at 2x/3x RPM, vibration varies with load'],
  ['Overload / heavy-load habit', 'Higher mean current and temperature slope for the load mode'],
  ['Winding / insulation degradation', 'Rising current at same load/speed, rising temp, MCSA sideband changes'],
  ['Magnet demagnetisation (BLDC)', 'More current for same torque/speed, torque ripple'],
  ['Hall sensor fault', 'RPM jitter, commutation irregularity, failed plausibility with current'],
  ['Controller / inverter degradation', 'Current ripple growth, bus ripple, heatsink temp rise'],
  ['Supply problem', 'Bus voltage sag with otherwise normal motor signals'],
  ['Jar jam / blade blockage', 'Short current spike plus RPM dip, vibration burst'],
];

export const MODEL_STACK = [
  ['Sensor health', 'Rules + statistical checks (z-score, flat-line, physics residuals)', 'Edge MCU'],
  ['Reflex safety', 'Deterministic rules with hysteresis (NOT ML)', 'Edge MCU + hardware comparator'],
  ['Feature extraction', 'DSP: FFT, RMS, kurtosis, filtering', 'Edge MCU'],
  ['Operating-mode detection', 'Small decision tree / k-means on current, RPM (dry / wet / chutney, speed)', 'Edge'],
  ['Anomaly detection', 'Start: Isolation Forest / one-class SVM / Mahalanobis per mode. Upgrade: tiny 1D-CNN or dense autoencoder (TinyML)', 'Edge or cloud'],
  ['Fault classification', 'Start: Random Forest / XGBoost / LightGBM. Upgrade: 1D-CNN on vibration spectrograms', 'Cloud'],
  ['Severity & confidence', 'Calibrated probabilities + rule table', 'Cloud'],
  ['Trend / health index', 'EWMA, Kalman filter, simple regression', 'Cloud'],
  ['Remaining useful life (stretch)', 'LSTM / GRU or survival model (needs run-to-failure data)', 'Cloud'],
  ['Root-cause reasoning', 'Fault knowledge graph + Bayesian network (from FMEA / fault tree)', 'Cloud'],
  ['Explanation text', 'LLM (explanation only)', 'Cloud'],
  ['Recommendations', 'RAG over service manuals, past tickets, parts catalogue + LLM', 'Cloud'],
  ['Feedback learning', 'Scheduled retraining (MLOps)', 'Cloud'],
];

export const AGENTS = [
  { name: 'Safety controller', type: 'NOT an agent: deterministic reflex controller', autonomy: 'Full, safe direction only', role: 'Stops the motor' },
  { name: 'Sensor-health agent', type: 'Simple reflex / rule-based', autonomy: 'Full (flags and degrades)', role: 'Validates data, raises sensor faults' },
  { name: 'Monitoring agent', type: 'Reactive, model-based', autonomy: 'Full', role: 'Watches stream, flags anomalies, routes by severity' },
  { name: 'Diagnostic agent', type: 'Tool-using (classifier + trend tools)', autonomy: 'Full (no side effects)', role: 'Classifies fault, attaches confidence and evidence' },
  { name: 'Root-cause agent', type: 'ReAct-style over knowledge graph', autonomy: 'Advisory', role: 'Builds dependency graph, ranks root cause' },
  { name: 'Recommendation agent', type: 'Planner + RAG', autonomy: 'Advisory (proposes only)', role: 'Proposes actions, parts, urgency' },
  { name: 'Notification / ticket agent', type: 'Deterministic workflow (no LLM decisions)', autonomy: 'Full for notifications, drafts tickets', role: 'Customer popup, Havells alert, service ticket' },
  { name: 'HITL gate', type: 'Human approval step', autonomy: 'Human decides', role: 'Approve / edit / reject' },
  { name: 'Learning agent', type: 'Offline batch learning', autonomy: 'Human sign-off before deploy', role: 'Retrains from feedback' },
  { name: 'Orchestrator', type: 'Supervisor pattern (e.g. LangGraph)', autonomy: 'Coordinates the above', role: 'Routes events, keeps audit log' },
];
export const AGENT_GUARDRAILS = [
  'Agents may read, analyse, recommend, notify. Agents may NOT restart the motor, change safety limits, or push firmware without a human.',
  'LLM output is for explanations and wording, never for the stop decision.',
  'Every agent action is logged (who, what, evidence, time).',
  'Root-cause agent cites sensor evidence and a confidence value; below threshold it says "uncertain, service inspection needed."',
];

// Root-cause knowledge graph (edges cause → effect)
export const GRAPH_NODES = ['VENT','OVL','CUR','TEMP','BRG','VIB','FRI','IMB','VIB1','SHUT','SUPP','RPMD'] as const;
export type GraphNode = (typeof GRAPH_NODES)[number];
export const GRAPH_LABELS: Record<GraphNode, string> = { VENT:'Blocked ventilation / dust', OVL:'Heavy / overfilled load', CUR:'High current', TEMP:'Motor temp rising', BRG:'Bearing wear', VIB:'High-frequency vibration', FRI:'Extra friction', IMB:'Blade/jar imbalance', VIB1:'High 1x RPM vibration', SHUT:'Overheat risk, stop', SUPP:'Low bus voltage', RPMD:'RPM drop' };
export const GRAPH_EDGES: [GraphNode, GraphNode][] = [['VENT','TEMP'],['OVL','CUR'],['CUR','TEMP'],['BRG','VIB'],['BRG','FRI'],['FRI','CUR'],['IMB','VIB1'],['TEMP','SHUT'],['CUR','SHUT'],['SUPP','RPMD'],['RPMD','CUR']];

export const SEVERITY = [
  { level: 'Info',      trigger: 'Minor drift, mode-normal',                 action: 'Log, in-app tip',                                              human: 'None' },
  { level: 'Warning',   trigger: 'Developing fault, confidence medium+',     action: 'Customer popup, Havells dashboard flag',                       human: 'Service reviews' },
  { level: 'Critical',  trigger: 'Fault likely within hours or days',        action: 'Urgent popup, auto-ticket draft, recommendation',              human: 'HITL approval by service engineer; customer confirms visit' },
  { level: 'Emergency', trigger: 'Reflex limit exceeded',                    action: 'Motor already stopped by Loop 1, event sent',                  human: 'Service notified immediately; restart only manually' },
];

export const LATENCY: [string, string, number][] = [
  ['Sensor sampling + feature window', '10–50 ms', 50],
  ['Reflex decision and motor cut', '< 50 ms (hardware overcurrent: µs)', 50],
  ['Edge anomaly score', '100–500 ms', 500],
  ['Upload features to cloud', '0.2–1 s', 1000],
  ['Fault classification + severity', '< 1 s', 1000],
  ['Root-cause agent + graph', '2–10 s', 10000],
  ['Customer popup', '< 15 s from detection', 15000],
  ['Havells ticket + recommendation', 'Seconds to minutes (async)', 60000],
];

export const PIPELINE = [
  'Device: sample sensors, run health checks, extract features, run Loop 1',
  'Transport: MQTT (QoS 1) over TLS; features continuously, raw waveforms only around anomaly/stop events',
  'Offline buffering: store events locally without internet and sync later, so no safety event is lost',
  'Stream processing: validate, timestamp, tag with device ID and operating mode (Kafka / MQTT broker + small processor)',
  'Storage: TimescaleDB or InfluxDB (features), object storage (raw snapshots), Neo4j or in-memory graph (knowledge graph)',
  'Model serving: anomaly and classification models behind a simple API, plus on-device model',
];

export const FAIL_SAFE = [
  'If a safety-critical sensor fails, the model crashes, or the network drops, Loop 1 keeps protecting the motor locally',
  'Watchdog timer on the MCU: if firmware hangs, the drive is disabled',
  'Defaults are always the safe state (motor off)',
  'Layered protection: hardware overcurrent → MCU rules → ML → agents; each layer works without the ones above it',
  'All events are timestamped, buffered and delivered later if needed',
];

export const BUILD_PLAN: [number, string, string][] = [
  [1, 'Sensors, MCU firmware, sensor-health checks, Loop 1 rules', 'Safe motor that stops on jam/overheat'],
  [2, 'Data pipeline and healthy-data collection across modes and loads', 'Baseline "normal"'],
  [3, 'Fault seeding experiments, feature engineering, anomaly model', 'Good vs bad filter'],
  [4, 'Fault classifier, severity scoring', 'Labeled fault types'],
  [5, 'Knowledge graph, root-cause agent, popup and service dashboard', 'Explainable diagnosis'],
  [6, 'Recommendation agent with RAG, HITL workflow, feedback loop', 'Closed loop'],
];
export const DEMO_TIP = 'Most convincing live demo: a jar jam (instant stop within 50 ms), a blocked-vent overheating warning with the root-cause graph, and a bearing/imbalance case flagged early by vibration before it becomes an emergency.';
export const TRAINING_DATA_TIP = 'You will not have many real faults. Generate labeled fault data by seeding faults on test motors (imbalance weights, worn/damaged bearing, blocked jar, restricted ventilation, supply drop) and by simulation; record the fault label with every run.';

export const CUSTOMER_MESSAGE = 'Motor is getting too hot. Please let it rest and check that the vents are clear.';
export const CONCEPT_FOOTNOTE = 'Concept project. Havells product details are taken from public listings.';
