import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const DB_PATH = process.env.DB_PATH ?? join(here, 'data', 'havells.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS service_centers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,
  pincodes TEXT NOT NULL,              -- comma-separated 6-digit PIN codes served
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (name, city)
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer', 'service')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  center_id INTEGER REFERENCES service_centers(id),  -- service staff: their centre
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customer_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  pincode TEXT NOT NULL,
  lat REAL,
  lng REAL,
  device_serial TEXT,
  device_key_hash TEXT,
  consent_calls INTEGER NOT NULL DEFAULT 0,
  assigned_center_id INTEGER REFERENCES service_centers(id),
  assignment_match TEXT                -- 'pincode' | 'area' | 'city' | NULL (central queue)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  center_id INTEGER REFERENCES service_centers(id),
  cause TEXT NOT NULL,                 -- grouping key: root cause or reflex rule
  severity TEXT NOT NULL,              -- info | warning | critical | emergency (only ever escalates)
  motor_stopped INTEGER NOT NULL DEFAULT 0,
  warn_count INTEGER NOT NULL DEFAULT 0,
  event_count INTEGER NOT NULL DEFAULT 0,
  confidence REAL,
  evidence TEXT,
  source TEXT NOT NULL DEFAULT 'device',  -- device | simulator
  status TEXT NOT NULL DEFAULT 'open',    -- open | acknowledged | scheduled | resolved
  havells_notified INTEGER NOT NULL DEFAULT 0,
  popup_shown_at TEXT,
  popup_acked_at TEXT,
  last_call_at TEXT,
  visit_at TEXT,
  resolution TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS incidents_open ON incidents (customer_id, cause, status);

CREATE TABLE IF NOT EXISTS incident_log (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,                 -- 'device' | 'policy' | 'call-agent' | 'customer:<id>' | 'service:<id>'
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

export type Row = Record<string, unknown>;
