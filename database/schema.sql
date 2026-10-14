-- Mixer-grinder predictive-safety database (SQLite prototype).
--
-- One schema serves both the training dataset (test-bench runs, seeded-fault
-- labels) and the live system (features, events, diagnoses, tickets, HITL
-- reviews, audit log). Raw waveforms are stored as files; only their index
-- lives here. Times are Unix seconds (UTC) stored as REAL.
--
-- Fault-only storage: signal data is kept only when a fault occurs. Every
-- feature window and waveform must belong to a fault event (live data,
-- captured by fault_capture.py) or a seeded-fault run (the dataset), and
-- 'healthy' is never a label. Normal running data is not stored.
--
-- Table groups map to README sections:
--   reference data .......... fault_types, kg_nodes, kg_edges   (§5.3, §8)
--   devices and sensors ..... devices, sensors                  (§1, §3)
--   training dataset ........ runs, labels                      (§6 training tip, §13 phases 2-4)
--   signal storage .......... feature_windows, feature_values, waveforms   (§5.1, §10)
--   sensor health ........... sensor_health                     (§4)
--   events and diagnosis .... events, diagnoses, root_causes    (§2, §6, §8, §9)
--   service loop ............ tickets, hitl_reviews, notifications         (§7, §9)
--   models and traceability . model_versions, audit_log         (§6 feedback, §7 guardrails)

PRAGMA foreign_keys = ON;

-- Reference data ----------------------------------------------------------

CREATE TABLE IF NOT EXISTS fault_types (
    code        TEXT PRIMARY KEY,                 -- e.g. 'bearing_wear'
    name        TEXT NOT NULL,
    category    TEXT NOT NULL CHECK (category IN
                    ('none', 'mechanical', 'electrical', 'thermal', 'supply', 'usage', 'sensor')),
    signature   TEXT                              -- what to watch, from README §5.3
);

-- Fault knowledge graph (README §8). Root causes link to fault_types so the
-- root-cause agent's answer can become a training label.
CREATE TABLE IF NOT EXISTS kg_nodes (
    node_id     TEXT PRIMARY KEY,                 -- e.g. 'BRG'
    label       TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('root_cause', 'symptom', 'outcome')),
    fault_code  TEXT REFERENCES fault_types(code)
);

CREATE TABLE IF NOT EXISTS kg_edges (
    src         TEXT NOT NULL REFERENCES kg_nodes(node_id),
    dst         TEXT NOT NULL REFERENCES kg_nodes(node_id),
    relation    TEXT NOT NULL DEFAULT 'causes',
    weight      REAL,                             -- prior strength; NULL until calibrated
    PRIMARY KEY (src, dst, relation)
);

-- Devices and sensors -----------------------------------------------------

CREATE TABLE IF NOT EXISTS devices (
    device_id       TEXT PRIMARY KEY,
    model           TEXT NOT NULL,                -- e.g. 'Havells Grace Plus BLDC'
    serial          TEXT,
    role            TEXT NOT NULL DEFAULT 'test_bench' CHECK (role IN ('test_bench', 'field')),
    rated_power_w   REAL,
    rated_current_a REAL,                         -- calibrate: not published by Havells
    rated_rpm       REAL,                         -- calibrate
    firmware        TEXT,
    synthetic       INTEGER NOT NULL DEFAULT 0,   -- 1: a simulated motor, not real hardware
    notes           TEXT,
    created_ts      REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS sensors (
    sensor_id       INTEGER PRIMARY KEY,
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    kind            TEXT NOT NULL CHECK (kind IN (
                        'phase_current', 'dc_bus_current', 'accelerometer',
                        'temp_stator', 'temp_inverter', 'rpm', 'dc_bus_voltage',
                        'mains_voltage', 'interlock', 'runtime')),
    channels        TEXT NOT NULL DEFAULT '["value"]',  -- JSON list, e.g. ["x","y","z"]
    sample_rate_hz  REAL,
    range_spec      TEXT,                         -- e.g. '±8 g', '0-150 °C'
    mount_location  TEXT,                         -- e.g. 'bearing housing'
    safety_critical INTEGER NOT NULL DEFAULT 0,   -- 1: FAILED forces safe state (README §4.3)
    calibration     TEXT,                         -- JSON: offsets, gains, date
    installed_ts    REAL,
    UNIQUE (device_id, kind, mount_location)
);

-- Training dataset --------------------------------------------------------

-- A run is one continuous seeded-fault recording on one device under one
-- set of conditions. Healthy recordings are not stored.
CREATE TABLE IF NOT EXISTS runs (
    run_id          INTEGER PRIMARY KEY,
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    purpose         TEXT NOT NULL DEFAULT 'seeded_fault' CHECK (purpose = 'seeded_fault'),
    jar_type        TEXT CHECK (jar_type IN ('dry', 'wet', 'chutney', 'blender', 'none')),
    speed_setting   TEXT,                         -- e.g. '1', '2', '3', 'pulse'
    load_desc       TEXT,                         -- e.g. '200 g rice, dry grind'
    load_mass_g     REAL,
    supply_v        REAL,
    ambient_c       REAL,
    started_ts      REAL NOT NULL,
    ended_ts        REAL,
    operator        TEXT,
    split           TEXT CHECK (split IN ('train', 'validation', 'test')),
    source_ref      TEXT UNIQUE,                  -- recording id in the source dataset, e.g. 'synthetic_v1/RUN_00012'
    notes           TEXT
);

-- Ground truth. Seeded faults, simulator truth for synthetic data,
-- service-confirmed faults (from HITL reviews) and expert labels all land
-- here, so training reads one table.
-- A label with NULL start/end covers its whole run.
CREATE TABLE IF NOT EXISTS labels (
    label_id        INTEGER PRIMARY KEY,
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    run_id          INTEGER REFERENCES runs(run_id),
    fault_code      TEXT NOT NULL REFERENCES fault_types(code),
    severity        TEXT,                         -- e.g. '2 g imbalance mass', 'vent 50% blocked'
    start_ts        REAL,
    end_ts          REAL,
    source          TEXT NOT NULL CHECK (source IN ('seeded', 'synthetic', 'service_confirmed', 'expert')),
    review_id       INTEGER REFERENCES hitl_reviews(review_id),
    labelled_by     TEXT,
    notes           TEXT,
    created_ts      REAL NOT NULL,
    CHECK (fault_code <> 'healthy'),
    CHECK (run_id IS NOT NULL OR (start_ts IS NOT NULL AND end_ts IS NOT NULL))
);

-- Signal storage ----------------------------------------------------------

-- One edge feature window (README §5.1), kept only as part of a fault event
-- or a seeded-fault run. Values are stored long-form so new features need no
-- migration.
CREATE TABLE IF NOT EXISTS feature_windows (
    window_id       INTEGER PRIMARY KEY,
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    run_id          INTEGER REFERENCES runs(run_id),
    event_id        INTEGER REFERENCES events(event_id),
    ts              REAL NOT NULL,                -- window start
    window_ms       REAL NOT NULL,
    operating_mode  TEXT,                         -- from mode detection: dry / wet / chutney
    operating_phase TEXT,                         -- startup / steady / speed_change / shutdown / tripped
    speed_setting   TEXT,
    rpm_commanded   REAL,
    runtime_s       REAL,                         -- continuous run time at window start
    quality_label   TEXT,                         -- data-quality verdict, e.g. 'valid', 'stuck_sensor'
    quality         TEXT,                         -- JSON: per-channel sensor health for this window
    batch_key       TEXT UNIQUE,                  -- 'motor/run/seq' of a streamed batch, for idempotent ingest
    CHECK (run_id IS NOT NULL OR event_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS ix_feature_windows_device_ts ON feature_windows(device_id, ts);
CREATE INDEX IF NOT EXISTS ix_feature_windows_run ON feature_windows(run_id);
CREATE INDEX IF NOT EXISTS ix_feature_windows_event ON feature_windows(event_id);

CREATE TABLE IF NOT EXISTS feature_values (
    window_id       INTEGER NOT NULL REFERENCES feature_windows(window_id) ON DELETE CASCADE,
    name            TEXT NOT NULL,                -- e.g. 'vib_x_kurtosis', 'current_rms'
    value           REAL,
    PRIMARY KEY (window_id, name)
) WITHOUT ROWID;

-- Raw waveform snapshots: seeded-fault runs, and the seconds around each
-- fault event (README §10). Samples live in .npz files.
CREATE TABLE IF NOT EXISTS waveforms (
    waveform_id     INTEGER PRIMARY KEY,
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    run_id          INTEGER REFERENCES runs(run_id),
    event_id        INTEGER REFERENCES events(event_id),
    start_ts        REAL NOT NULL,
    sample_rate_hz  REAL NOT NULL,
    n_samples       INTEGER NOT NULL,
    channels        TEXT NOT NULL,                -- JSON list of array names in the file
    path            TEXT NOT NULL UNIQUE,         -- relative to the waveform root
    sha256          TEXT NOT NULL,
    CHECK (run_id IS NOT NULL OR event_id IS NOT NULL)
);

-- Sensor health (README §4) -----------------------------------------------

CREATE TABLE IF NOT EXISTS sensor_health (
    sensor_id       INTEGER NOT NULL REFERENCES sensors(sensor_id),
    ts              REAL NOT NULL,
    window_id       INTEGER REFERENCES feature_windows(window_id),
    score           REAL NOT NULL CHECK (score BETWEEN 0 AND 1),
    state           TEXT NOT NULL CHECK (state IN ('OK', 'DEGRADED', 'FAILED')),
    failed_checks   TEXT,                         -- JSON list, e.g. ["flat_line","range"]
    PRIMARY KEY (sensor_id, ts)
);

-- Events and diagnosis ----------------------------------------------------

-- Anything any loop raised: a reflex stop (loop 1), an anomaly or diagnosis
-- (loop 2), or a sensor fault.
CREATE TABLE IF NOT EXISTS events (
    event_id        INTEGER PRIMARY KEY,
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    ts              REAL NOT NULL,
    loop            INTEGER NOT NULL CHECK (loop IN (1, 2, 3)),
    kind            TEXT NOT NULL CHECK (kind IN ('reflex_stop', 'reflex_warning', 'anomaly',
                                                  'diagnosis', 'sensor_fault')),
    severity        TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical', 'emergency')),
    rule            TEXT,                         -- loop-1 rule or model that fired, e.g. 'stall_jam'
    window_id       INTEGER REFERENCES feature_windows(window_id),
    motor_stopped   INTEGER NOT NULL DEFAULT 0,
    details         TEXT                          -- JSON: the values that crossed the limit
);
CREATE INDEX IF NOT EXISTS ix_events_device_ts ON events(device_id, ts);

CREATE TABLE IF NOT EXISTS diagnoses (
    diagnosis_id    INTEGER PRIMARY KEY,
    event_id        INTEGER NOT NULL REFERENCES events(event_id),
    fault_code      TEXT NOT NULL REFERENCES fault_types(code),
    confidence      REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    model_name      TEXT NOT NULL,
    model_version   TEXT,
    evidence        TEXT,                         -- JSON: features and values cited
    created_ts      REAL NOT NULL
);

-- Ranked output of the root-cause agent over the knowledge graph.
CREATE TABLE IF NOT EXISTS root_causes (
    event_id        INTEGER NOT NULL REFERENCES events(event_id),
    rank            INTEGER NOT NULL,
    node_id         TEXT NOT NULL REFERENCES kg_nodes(node_id),
    probability     REAL CHECK (probability BETWEEN 0 AND 1),
    explained       TEXT,                         -- JSON list of symptom node_ids it explains
    PRIMARY KEY (event_id, rank)
);

-- Service loop ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS tickets (
    ticket_id       INTEGER PRIMARY KEY,
    event_id        INTEGER NOT NULL REFERENCES events(event_id),
    device_id       TEXT NOT NULL REFERENCES devices(device_id),
    status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN
                        ('draft', 'approved', 'edited', 'rejected', 'more_data', 'closed')),
    urgency         TEXT,
    recommendation  TEXT,                         -- JSON from the recommendation agent
    created_ts      REAL NOT NULL,
    updated_ts      REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS hitl_reviews (
    review_id           INTEGER PRIMARY KEY,
    ticket_id           INTEGER NOT NULL REFERENCES tickets(ticket_id),
    reviewer            TEXT NOT NULL,
    action              TEXT NOT NULL CHECK (action IN ('approve', 'edit', 'reject', 'request_data')),
    confirmed_fault     TEXT REFERENCES fault_types(code),  -- what was really wrong
    parts_replaced      TEXT,
    notes               TEXT,
    reviewed_ts         REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
    notification_id INTEGER PRIMARY KEY,
    event_id        INTEGER NOT NULL REFERENCES events(event_id),
    audience        TEXT NOT NULL CHECK (audience IN ('customer', 'service')),
    channel         TEXT NOT NULL,                -- e.g. 'app_popup', 'dashboard', 'buzzer'
    message         TEXT NOT NULL,
    sent_ts         REAL                          -- NULL while queued offline
);

-- Models and traceability -------------------------------------------------

-- The learning agent registers retrained models here; nothing deploys until
-- a human approves (README §6, §7).
CREATE TABLE IF NOT EXISTS model_versions (
    model_name      TEXT NOT NULL,
    version         TEXT NOT NULL,
    trained_ts      REAL NOT NULL,
    label_count     INTEGER,
    metrics         TEXT,                         -- JSON
    artifact_path   TEXT,
    approved_by     TEXT,
    approved_ts     REAL,
    deployed        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (model_name, version),
    CHECK (deployed = 0 OR approved_by IS NOT NULL)
);

-- Append-only record of every agent and human action (README §7).
CREATE TABLE IF NOT EXISTS audit_log (
    audit_id        INTEGER PRIMARY KEY,
    ts              REAL NOT NULL,
    actor           TEXT NOT NULL,                -- agent name or person
    action          TEXT NOT NULL,
    target          TEXT,                         -- e.g. 'ticket:12'
    evidence        TEXT                          -- JSON
);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Training view -----------------------------------------------------------

-- Every feature window that has a ground-truth label, one row per window.
-- Windows whose labels disagree are excluded as ambiguous.
CREATE VIEW IF NOT EXISTS labelled_windows AS
WITH matches AS (
    SELECT w.window_id, l.fault_code, l.source, l.severity
    FROM feature_windows w
    JOIN labels l ON l.device_id = w.device_id AND (
        (l.run_id IS NOT NULL AND l.run_id = w.run_id
             AND (l.start_ts IS NULL OR w.ts >= l.start_ts)
             AND (l.end_ts IS NULL OR w.ts < l.end_ts))
        OR (l.run_id IS NULL AND w.ts >= l.start_ts AND w.ts < l.end_ts))
)
SELECT w.*, m.fault_code, MIN(m.source) AS label_source, MIN(m.severity) AS severity
FROM feature_windows w
JOIN matches m USING (window_id)
GROUP BY w.window_id
HAVING COUNT(DISTINCT m.fault_code) = 1;
