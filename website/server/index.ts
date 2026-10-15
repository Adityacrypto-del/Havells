/**
 * Havells predictive-safety API. Plain node:http, node:sqlite, node:crypto (Node >= 23.6).
 * Run: npm run server   (dev, with Vite proxying /api)   or   npm start   (serves dist/ too)
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.ts';
import {
  clearLoginFailures,
  createSession,
  destroySession,
  hashPassword,
  loginBlocked,
  randomToken,
  recordLoginFailure,
  sha256,
  userIdForSession,
  verifyPassword,
} from './auth.ts';
import { assignCenter, reassignUnassigned, type Center } from './locality.ts';
import { callCustomer, handleEvent, log, ticketId, type DeviceEvent } from './incidents.ts';
import { AGENT_ID, callsConfigured, conversationToken } from './callAgent.ts';
import { describe, type EventKind } from './policy.ts';
import { fleetDb, listRuns, runPackets, runWaveform, summary, type Packet } from './fleet.ts';
import { evaluate } from './evaluate.ts';
import { FAULTS, inject, manualRestart, setAuto, snapshot, startLiveFleet, subscribe, type FaultCode } from './liveFleet.ts';
import { LIVE_DB, liveDb } from './liveDb.ts';
import { MIXER_DB } from './fleet.ts';
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { AGENTS, WORKFLOWS } from './agents/registry.ts';
import { knowledge, recentEvents } from './agents/context.ts';
import { importMonitorEvent, monitorEvents, MonitorUnavailable, PY_API as MONITOR_URL } from './agents/monitor.ts';
import { cancel as cancelRun, review as reviewRun, RunError, startFleetReview, startInvestigation } from './agents/runs.ts';
import { activeRuns, agentStats, investigatedEvents, listRuns as listAgentRuns, recentSteps, runStats, runWithSteps, subscribe as subscribeAgents } from './agents/store.ts';
import { ALWAYS, CONDITIONAL, HARD_DEPS, PLANNABLE } from './agents/investigation.ts';
import { agentEnabled, agentModel, agentOverride, AUTO_TRIGGERS, listModels, OPTIONAL_AGENTS, publicSettings, setAgentEnabled, setAgentModel, setApiKey, setAutoCooldownS, setAutoInvestigate, setAutoTriggers, setTierModel, type AutoTrigger } from './agents/settings.ts';

const PORT = Number(process.env.PORT ?? 8787);
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const SECURE_COOKIE = process.env.NODE_ENV === 'production';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const bad = (msg: string) => new HttpError(400, msg);

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers['content-type'] ?? '').includes('application/json')) throw new HttpError(415, 'Expected application/json');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 100_000) throw new HttpError(413, 'Body too large');
    chunks.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw bad('Invalid JSON');
  }
}

const cookies = (req: IncomingMessage) =>
  Object.fromEntries((req.headers.cookie ?? '').split(';').map(c => c.trim().split('=').map(decodeURIComponent)).filter(p => p[0]));

const sessionCookie = (token: string, maxAge: number) =>
  `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;

const str = (v: unknown, field: string, { min = 1, max = 200 } = {}) => {
  if (typeof v !== 'string') throw bad(`${field} is required`);
  const s = v.trim();
  if (s.length < min) throw bad(`${field} is required`);
  if (s.length > max) throw bad(`${field} is too long`);
  return s;
};
const optStr = (v: unknown, field: string, max = 200) => (v === undefined || v === null || v === '' ? null : str(v, field, { max }));
const email = (v: unknown) => {
  const s = str(v, 'Email', { max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('Enter a valid email');
  return s;
};
const phone = (v: unknown) => {
  const s = str(v, 'Phone', { max: 20 }).replace(/[\s-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(s)) throw bad('Phone must be in international format, e.g. +919812345678');
  return s;
};
const pincode = (v: unknown) => {
  const s = str(v, 'PIN code', { max: 6 });
  if (!/^[1-9]\d{5}$/.test(s)) throw bad('PIN code must be 6 digits');
  return s;
};
const password = (v: unknown) => {
  if (typeof v !== 'string' || v.length < 8) throw bad('Password must be at least 8 characters');
  if (v.length > 200) throw bad('Password is too long');
  return v;
};
const coord = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

interface User {
  id: number;
  role: 'customer' | 'service';
  name: string;
  email: string;
  phone: string;
  center_id: number | null;
}

function currentUser(req: IncomingMessage): User | null {
  const id = userIdForSession(cookies(req).sid);
  if (!id) return null;
  return (db.prepare('SELECT id, role, name, email, phone, center_id FROM users WHERE id = ?').get(id) as unknown as User) ?? null;
}
function requireUser(req: IncomingMessage, role?: User['role']): User {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, 'Please log in');
  if (role && u.role !== role) throw new HttpError(403, 'Not allowed for this account type');
  return u;
}

function profile(u: User) {
  if (u.role === 'customer') {
    const p = db
      .prepare(
        `SELECT p.address, p.city, p.state, p.pincode, p.lat, p.lng, p.device_serial, p.consent_calls, p.assignment_match,
                (p.device_key_hash IS NOT NULL) AS has_device_key,
                c.id AS center_id, c.name AS center_name, c.city AS center_city, c.phone AS center_phone
         FROM customer_profiles p LEFT JOIN service_centers c ON c.id = p.assigned_center_id WHERE p.user_id = ?`,
      )
      .get(u.id) as Record<string, unknown>;
    return { ...u, profile: p };
  }
  const c = db.prepare('SELECT id, name, city, state, phone, pincodes FROM service_centers WHERE id = ?').get(u.center_id);
  return { ...u, center: c };
}

const EVENT_KINDS: EventKind[] = ['info', 'warning', 'critical', 'stop'];
function parseEvent(b: Record<string, unknown>, source: DeviceEvent['source']): DeviceEvent {
  if (!EVENT_KINDS.includes(b.kind as EventKind)) throw bad('kind must be one of info, warning, critical, stop');
  const confidence = typeof b.confidence === 'number' && b.confidence >= 0 && b.confidence <= 1 ? b.confidence : undefined;
  return { kind: b.kind as EventKind, cause: str(b.cause, 'cause', { max: 60 }), confidence, evidence: optStr(b.evidence, 'evidence', 500) ?? undefined, source };
}

function incidentsFor(where: string, ...params: (string | number)[]) {
  const rows = db
    .prepare(
      `SELECT i.*, u.name AS customer_name, u.phone AS customer_phone, u.email AS customer_email,
              p.address, p.city, p.pincode, p.lat, p.lng, p.device_serial, c.name AS center_name
       FROM incidents i JOIN users u ON u.id = i.customer_id JOIN customer_profiles p ON p.user_id = i.customer_id
       LEFT JOIN service_centers c ON c.id = i.center_id
       WHERE ${where} ORDER BY (i.status = 'resolved'), i.updated_at DESC LIMIT 200`,
    )
    .all(...params) as Record<string, unknown>[];
  const logStmt = db.prepare('SELECT actor, action, detail, created_at FROM incident_log WHERE incident_id = ? ORDER BY id');
  return rows.map(r => ({
    ...r,
    ticket: ticketId(r.id as number),
    message: describe(String(r.cause), r.motor_stopped ? 'stop' : 'warning'),
    log: logStmt.all(r.id as number),
  }));
}

function ownIncident(id: number, where: string, param: number) {
  const row = db.prepare(`SELECT * FROM incidents WHERE id = ? AND ${where}`).get(id, param);
  if (!row) throw new HttpError(404, 'Incident not found');
  return row as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

type Handler = (req: IncomingMessage, res: ServerResponse, params: string[]) => Promise<void> | void;
const routes: [string, RegExp, Handler][] = [];
const route = (method: string, path: string, h: Handler) => routes.push([method, new RegExp(`^${path.replace(/:\w+/g, '(\\d+)')}$`), h]);

route('GET', '/api/health', (_q, res) => send(res, 200, { ok: true, callsConfigured: callsConfigured(), agentId: AGENT_ID }));

// public: which centre serves a PIN code (signup preview)
route('GET', '/api/centers/lookup', (req, res) => {
  const url = new URL(req.url!, 'http://x');
  const pin = url.searchParams.get('pincode') ?? '';
  const city = url.searchParams.get('city') ?? '';
  if (!/^[1-9]\d{5}$/.test(pin)) return send(res, 200, { center: null });
  const a = assignCenter(pin, city);
  send(res, 200, { center: a ? { name: a.center.name, city: a.center.city, phone: a.center.phone } : null, match: a?.match ?? null });
});

route('POST', '/api/auth/signup', async (req, res) => {
  const b = await readJson(req);
  const role = b.role === 'service' ? 'service' : b.role === 'customer' ? 'customer' : null;
  if (!role) throw bad('Choose customer or service team');
  const name = str(b.name, 'Name', { max: 100 });
  const mail = email(b.email);
  const ph = phone(b.phone);
  const pwHash = await hashPassword(password(b.password));
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(mail)) throw new HttpError(409, 'An account with this email already exists');

  let userId: number;
  if (role === 'customer') {
    const loc = (b.location ?? {}) as Record<string, unknown>;
    const address = str(loc.address, 'Address', { max: 300 });
    const city = str(loc.city, 'City', { max: 80 });
    const state = str(loc.state, 'State', { max: 80 });
    const pin = pincode(loc.pincode);
    const lat = coord(loc.lat, -90, 90);
    const lng = coord(loc.lng, -180, 180);
    const serial = optStr(b.deviceSerial, 'Device serial', 60);
    const consent = b.consentCalls === true ? 1 : 0;
    const a = assignCenter(pin, city);

    db.exec('BEGIN');
    try {
      userId = Number(db.prepare('INSERT INTO users (role, name, email, phone, password_hash) VALUES (?, ?, ?, ?, ?)').run('customer', name, mail, ph, pwHash).lastInsertRowid);
      db.prepare(
        `INSERT INTO customer_profiles (user_id, address, city, state, pincode, lat, lng, device_serial, consent_calls, assigned_center_id, assignment_match)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(userId, address, city, state, pin, lat, lng, serial, consent, a?.center.id ?? null, a?.match ?? null);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } else {
    const required = process.env.SERVICE_SIGNUP_CODE;
    if (!required) throw new HttpError(403, 'Service-team signup is disabled. Set SERVICE_SIGNUP_CODE on the server.');
    if (b.inviteCode !== required) throw new HttpError(403, 'Invalid Havells service invite code');
    const c = (b.center ?? {}) as Record<string, unknown>;
    const cname = str(c.name, 'Service centre name', { max: 120 });
    const ccity = str(c.city, 'Centre city', { max: 80 });
    const cstate = str(c.state, 'Centre state', { max: 80 });
    const cphone = phone(c.phone);
    const pins = String(c.pincodes ?? '')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (!pins.length) throw bad('List at least one PIN code your centre serves');
    for (const p of pins) pincode(p);

    db.exec('BEGIN');
    try {
      const existing = db.prepare('SELECT * FROM service_centers WHERE name = ? AND city = ?').get(cname, ccity) as Center | undefined;
      let centerId: number;
      if (existing) {
        centerId = existing.id;
        const merged = [...new Set([...existing.pincodes.split(','), ...pins])].join(',');
        db.prepare('UPDATE service_centers SET pincodes = ? WHERE id = ?').run(merged, centerId);
      } else {
        centerId = Number(db.prepare('INSERT INTO service_centers (name, city, state, phone, pincodes) VALUES (?, ?, ?, ?, ?)').run(cname, ccity, cstate, cphone, pins.join(',')).lastInsertRowid);
      }
      userId = Number(db.prepare('INSERT INTO users (role, name, email, phone, password_hash, center_id) VALUES (?, ?, ?, ?, ?, ?)').run('service', name, mail, ph, pwHash, centerId).lastInsertRowid);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    reassignUnassigned();
  }

  const s = createSession(userId);
  const u = db.prepare('SELECT id, role, name, email, phone, center_id FROM users WHERE id = ?').get(userId) as unknown as User;
  send(res, 201, { user: profile(u) }, { 'Set-Cookie': sessionCookie(s.token, s.maxAge) });
});

route('POST', '/api/auth/login', async (req, res) => {
  const b = await readJson(req);
  const mail = email(b.email);
  if (loginBlocked(mail)) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
  const row = db.prepare('SELECT id, role, name, email, phone, center_id, password_hash FROM users WHERE email = ?').get(mail) as
    | (User & { password_hash: string })
    | undefined;
  const ok = row && typeof b.password === 'string' && (await verifyPassword(b.password, row.password_hash));
  if (!row || !ok) {
    recordLoginFailure(mail);
    throw new HttpError(401, 'Email or password is incorrect');
  }
  if (b.role && b.role !== row.role) throw new HttpError(403, row.role === 'service' ? 'This is a service-team account. Use the Havells service tab.' : 'This is a customer account. Use the customer tab.');
  clearLoginFailures(mail);
  const s = createSession(row.id);
  const { password_hash: _ph, ...u } = row;
  send(res, 200, { user: profile(u) }, { 'Set-Cookie': sessionCookie(s.token, s.maxAge) });
});

route('POST', '/api/auth/logout', (req, res) => {
  destroySession(cookies(req).sid);
  send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
});

route('GET', '/api/me', (req, res) => {
  const u = currentUser(req);
  send(res, 200, { user: u ? profile(u) : null, callsConfigured: callsConfigured() });
});

// ---- customer ----
route('GET', '/api/customer/incidents', (req, res) => {
  const u = requireUser(req, 'customer');
  send(res, 200, { incidents: incidentsFor('i.customer_id = ?', u.id) });
});

route('POST', '/api/customer/incidents/:id/ack', (req, res, [id]) => {
  const u = requireUser(req, 'customer');
  ownIncident(Number(id), 'customer_id = ?', u.id);
  db.prepare("UPDATE incidents SET popup_acked_at = datetime('now') WHERE id = ?").run(Number(id));
  log(Number(id), `customer:${u.id}`, 'popup-acknowledged');
  send(res, 200, { ok: true });
});

route('POST', '/api/customer/simulate', async (req, res) => {
  const u = requireUser(req, 'customer');
  const b = await readJson(req);
  const ev = parseEvent(b, b.source === 'replay' ? 'replay' : 'simulator');
  send(res, 200, await handleEvent(u.id, ev));
});

route('POST', '/api/customer/device-key', (req, res) => {
  const u = requireUser(req, 'customer');
  const key = `dk_${randomToken(24)}`;
  db.prepare('UPDATE customer_profiles SET device_key_hash = ? WHERE user_id = ?').run(sha256(key), u.id);
  send(res, 200, { deviceKey: key });
});

route('PATCH', '/api/customer/profile', async (req, res) => {
  const u = requireUser(req, 'customer');
  const b = await readJson(req);
  if (b.phone !== undefined) db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone(b.phone), u.id);
  if (typeof b.consentCalls === 'boolean') db.prepare('UPDATE customer_profiles SET consent_calls = ? WHERE user_id = ?').run(b.consentCalls ? 1 : 0, u.id);
  const fresh = db.prepare('SELECT id, role, name, email, phone, center_id FROM users WHERE id = ?').get(u.id) as unknown as User;
  send(res, 200, { user: profile(fresh) });
});

route('GET', '/api/agent/session', async (req, res) => {
  const u = requireUser(req);
  const token = await conversationToken().catch(() => null);
  const open = u.role === 'customer'
    ? (db.prepare("SELECT cause, severity, motor_stopped, id FROM incidents WHERE customer_id = ? AND status != 'resolved' ORDER BY updated_at DESC LIMIT 1").get(u.id) as
        | { cause: string; severity: string; motor_stopped: number; id: number }
        | undefined)
    : undefined;
  const center = u.role === 'customer'
    ? (db.prepare('SELECT c.name, c.phone FROM customer_profiles p LEFT JOIN service_centers c ON c.id = p.assigned_center_id WHERE p.user_id = ?').get(u.id) as { name: string | null; phone: string | null })
    : null;
  const text = open ? describe(open.cause, open.motor_stopped ? 'stop' : 'warning') : null;
  send(res, 200, {
    agentId: AGENT_ID,
    conversationToken: token,
    dynamicVariables: {
      customer_name: u.name.split(' ')[0],
      severity: open?.severity ?? 'none',
      issue_title: text?.title ?? 'no open issue',
      what_to_do: text?.whatToDo ?? '',
      motor_stopped: open?.motor_stopped ? 'yes' : 'no',
      service_center_name: center?.name ?? 'Havells customer care',
      service_center_phone: center?.phone ?? '',
      ticket_id: open ? ticketId(open.id) : '',
      call_reason: 'Customer opened the assistant',
    },
  });
});


// ---- recorded fleet data (model branch: data/mixer/mixer.db, read-only) ----
const packetCache = new Map<number, ReturnType<typeof runPackets>>();
function cachedRun(id: number) {
  if (!packetCache.has(id)) {
    if (packetCache.size > 20) packetCache.delete(packetCache.keys().next().value!);
    packetCache.set(id, runPackets(id));
  }
  return packetCache.get(id)!;
}
const requireFleet = () => {
  if (!fleetDb()) throw new HttpError(503, 'Fleet database not found. Expected data/mixer/mixer.db (from the model branch).');
};

route('GET', '/api/fleet/summary', (_req, res) => {
  requireFleet();
  send(res, 200, summary());
});

route('GET', '/api/fleet/evaluation', (_req, res) => {
  requireFleet();
  send(res, 200, evaluate());
});

route('GET', '/api/fleet/runs', (req, res) => {
  requireFleet();
  const url = new URL(req.url!, 'http://x');
  send(res, 200, { runs: listRuns(url.searchParams.get('fault'), url.searchParams.get('severity')) });
});

route('GET', '/api/fleet/runs/:id', (_req, res, [id]) => {
  requireFleet();
  const r = cachedRun(Number(id));
  if (!r) throw new HttpError(404, 'Run not found');
  send(res, 200, { run: r.run, labels: r.labels, windows: r.packets.length, durationS: r.packets.length ? r.packets.at(-1)!.ts - r.packets[0].ts : 0 });
});

route('GET', '/api/fleet/runs/:id/waveform', async (req, res, [id]) => {
  requireFleet();
  const kind = new URL(req.url!, 'http://x').searchParams.get('kind') === 'slow' ? 'slow' : 'fast';
  const w = await runWaveform(Number(id), kind);
  if (!w) throw new HttpError(404, 'No waveform stored for this run');
  send(res, 200, w);
});

/** Server-Sent Events: replays a recorded run window by window at its recorded pace (× speed). */
route('GET', '/api/fleet/runs/:id/stream', (req, res, [id]) => {
  requireFleet();
  const r = cachedRun(Number(id));
  if (!r) throw new HttpError(404, 'Run not found');
  const url = new URL(req.url!, 'http://x');
  const speed = Math.min(32, Math.max(0.25, Number(url.searchParams.get('speed')) || 1));
  let i = Math.min(r.packets.length, Math.max(0, Number(url.searchParams.get('from')) || 0));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  let timer: NodeJS.Timeout | null = null;
  const emit = (p: Packet) => res.write(`id: ${p.i}\nevent: window\ndata: ${JSON.stringify(p)}\n\n`);
  const tick = () => {
    if (i >= r.packets.length) {
      res.write('event: end\ndata: {}\n\n');
      return res.end();
    }
    const p = r.packets[i++];
    emit(p);
    const next = r.packets[i];
    const gapMs = next ? Math.max(20, ((next.ts - p.ts) * 1000) / speed) : 0;
    timer = setTimeout(tick, gapMs);
  };
  req.on('close', () => timer && clearTimeout(timer));
  tick();
});


// ---- live fleet: virtual motors generating data now (fault-only storage in data/mixer/live.db) ----
route('GET', '/api/live/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const send1 = (snap: unknown) => res.write(`data: ${JSON.stringify(snap)}\n\n`);
  send1(snapshot());
  const off = subscribe(send1);
  req.on('close', off);
});

route('POST', '/api/live/auto', async (req, res) => {
  const b = await readJson(req);
  setAuto(b.on === true);
  send(res, 200, { autoFaults: b.on === true });
});

route('POST', '/api/live/motors/(LIVE_\\d{3})/inject', async (req, res, [id]) => {
  const b = await readJson(req);
  if (!FAULTS.includes(b.fault as FaultCode)) throw bad(`fault must be one of ${FAULTS.join(', ')}`);
  const sev = b.severity === 'low' || b.severity === 'medium' ? b.severity : 'high';
  const err = inject(id, b.fault as FaultCode, sev);
  if (err) throw new HttpError(409, err);
  send(res, 200, { ok: true });
});

route('POST', '/api/live/motors/(LIVE_\\d{3})/restart', (_req, res, [id]) => {
  const err = manualRestart(id);
  if (err) throw new HttpError(409, err);
  send(res, 200, { ok: true });
});

// ---- database browser (read-only queries on both SQLite files) ----
const dbFor = (name: string): { db: DatabaseSync; path: string } => {
  if (name === 'live') return { db: liveDb(), path: LIVE_DB };
  const d = fleetDb();
  if (!d) throw new HttpError(404, 'Recorded dataset database not found');
  return { db: d, path: MIXER_DB };
};
const tableNames = (d: DatabaseSync) =>
  (d.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { name: string; type: string }[]);

route('GET', '/api/db/(live|recorded)/info', (_req, res, [name]) => {
  const { db: d, path } = dbFor(name);
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {}
  const tables = tableNames(d)
    .filter(t => t.type === 'table')
    .map(t => ({ name: t.name, rows: Number((d.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n) }));
  send(res, 200, { name, path, sizeBytes: size, tables, views: tableNames(d).filter(t => t.type === 'view').map(t => t.name) });
});

route('GET', '/api/db/(live|recorded)/events', (req, res, [name]) => {
  const { db: d } = dbFor(name);
  const limit = Math.min(200, Math.max(1, Number(new URL(req.url!, 'http://x').searchParams.get('limit')) || 50));
  const events = d
    .prepare(
      `SELECT e.event_id, e.device_id, e.ts, e.loop, e.kind, e.severity, e.rule, e.motor_stopped,
              (SELECT COUNT(*) FROM feature_windows w WHERE w.event_id = e.event_id) AS windows,
              (SELECT fault_code FROM diagnoses g WHERE g.event_id = e.event_id ORDER BY confidence DESC LIMIT 1) AS diagnosis,
              (SELECT confidence FROM diagnoses g WHERE g.event_id = e.event_id ORDER BY confidence DESC LIMIT 1) AS confidence,
              (SELECT w.event_id FROM feature_windows w WHERE w.device_id = e.device_id AND w.ts <= e.ts + 0.001 AND w.event_id IS NOT NULL
                 ORDER BY w.ts DESC LIMIT 1) AS recording
       FROM events e ORDER BY e.event_id DESC LIMIT ?`,
    )
    .all(limit);
  send(res, 200, { events });
});

route('GET', '/api/db/(live|recorded)/events/:id', (_req, res, [name, idStr]) => {
  const { db: d } = dbFor(name);
  const id = Number(idStr);
  const event = d.prepare('SELECT * FROM events WHERE event_id = ?').get(id) as Record<string, unknown> | undefined;
  if (!event) throw new HttpError(404, 'Event not found');
  // A fault raised during an ongoing recording extends it; its windows stay linked to the first event
  // (database/fault_capture.py). Show that recording's windows.
  const own = (d.prepare('SELECT COUNT(*) AS n FROM feature_windows WHERE event_id = ?').get(id) as { n: number }).n;
  const rec = own
    ? id
    : ((d
        .prepare('SELECT event_id FROM feature_windows WHERE device_id = ? AND ts <= ? AND event_id IS NOT NULL ORDER BY ts DESC LIMIT 1')
        .get(event.device_id as string, (event.ts as number) + 0.001) as { event_id: number } | undefined)?.event_id ?? id);
  const windows = d
    .prepare('SELECT window_id, ts, operating_phase, quality_label, operating_mode, speed_setting FROM feature_windows WHERE event_id = ? ORDER BY ts')
    .all(rec) as Record<string, unknown>[];
  const KEY = ['rpm_mean', 'target_rpm_mean', 'i_rms_mean_a', 'i_rms_max_a', 'winding_temp_c', 'vib_overall_rms_g', 'vib_1x_g', 'vib_hf_residual_g'];
  const vals = d
    .prepare(`SELECT window_id, name, value FROM feature_values WHERE window_id IN (SELECT window_id FROM feature_windows WHERE event_id = ?) AND name IN (${KEY.map(() => '?').join(',')})`)
    .all(rec, ...KEY) as { window_id: number; name: string; value: number }[];
  const byW = new Map<number, Record<string, number>>();
  for (const v of vals) (byW.get(v.window_id) ?? byW.set(v.window_id, {}).get(v.window_id)!)[v.name] = v.value;
  const labelAt = d.prepare('SELECT fault_code, severity FROM labels WHERE device_id = ? AND start_ts <= ? AND (end_ts IS NULL OR end_ts > ?) LIMIT 1');
  const rows = windows.map(w => ({ ...w, features: byW.get(w.window_id as number) ?? {}, truth: labelAt.get(event.device_id as string, w.ts as number, w.ts as number) ?? null }));
  send(res, 200, {
    event,
    recording: rec,
    windows: rows,
    diagnoses: d.prepare('SELECT * FROM diagnoses WHERE event_id = ?').all(id),
    rootCauses: d.prepare('SELECT r.*, n.label FROM root_causes r JOIN kg_nodes n USING (node_id) WHERE event_id = ? ORDER BY rank').all(id),
    notifications: d.prepare('SELECT * FROM notifications WHERE event_id = ?').all(id),
    audit: d.prepare('SELECT * FROM audit_log WHERE target = ? ORDER BY audit_id').all(`event:${id}`),
  });
});

route('GET', '/api/db/(live|recorded)/tables/([a-z_]+)', (req, res, [name, table]) => {
  const { db: d } = dbFor(name);
  if (!tableNames(d).some(t => t.name === table)) throw new HttpError(404, 'Unknown table');
  const url = new URL(req.url!, 'http://x');
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const total = Number((d.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
  let rows: unknown[];
  try {
    rows = d.prepare(`SELECT * FROM "${table}" ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(limit, offset);
  } catch {
    rows = d.prepare(`SELECT * FROM "${table}" ORDER BY 1 DESC LIMIT ? OFFSET ?`).all(limit, offset); // WITHOUT ROWID tables, views
  }
  send(res, 200, { table, total, limit, offset, rows });
});

// ---- real device (or bridge) reporting with its device key ----
route('POST', '/api/device/events', async (req, res) => {
  const key = req.headers['x-device-key'];
  if (typeof key !== 'string') throw new HttpError(401, 'Missing X-Device-Key');
  const row = db.prepare('SELECT user_id FROM customer_profiles WHERE device_key_hash = ?').get(sha256(key)) as { user_id: number } | undefined;
  if (!row) throw new HttpError(401, 'Unknown device key');
  const ev = parseEvent(await readJson(req), 'device');
  send(res, 200, await handleEvent(row.user_id, ev));
});

// ---- Havells service team ----
route('GET', '/api/service/incidents', (req, res) => {
  const u = requireUser(req, 'service');
  const url = new URL(req.url!, 'http://x');
  const all = url.searchParams.get('include') === 'early';
  send(res, 200, { incidents: incidentsFor(`i.center_id = ?${all ? '' : ' AND i.havells_notified = 1'}`, u.center_id ?? -1) });
});

const serviceAction = (action: 'ack' | 'schedule' | 'resolve' | 'call'): Handler => async (req, res, [idStr]) => {
  const u = requireUser(req, 'service');
  const id = Number(idStr);
  ownIncident(id, 'center_id = ?', u.center_id ?? -1);
  const actor = `service:${u.id}`;
  if (action === 'ack') {
    db.prepare("UPDATE incidents SET status = 'acknowledged', updated_at = datetime('now') WHERE id = ? AND status = 'open'").run(id);
    log(id, actor, 'acknowledged', u.name);
  } else if (action === 'schedule') {
    const b = await readJson(req);
    const when = str(b.visitAt, 'Visit time', { max: 40 });
    if (Number.isNaN(Date.parse(when))) throw bad('Visit time is not a valid date');
    db.prepare("UPDATE incidents SET status = 'scheduled', visit_at = ?, updated_at = datetime('now') WHERE id = ?").run(when, id);
    log(id, actor, 'visit-scheduled', `${when} by ${u.name}`);
  } else if (action === 'resolve') {
    const b = await readJson(req);
    const note = str(b.resolution, 'Resolution note', { max: 1000 });
    db.prepare("UPDATE incidents SET status = 'resolved', resolution = ?, updated_at = datetime('now') WHERE id = ?").run(note, id);
    log(id, actor, 'resolved', `${note} (outcome feeds training data)`);
  } else {
    const r = await callCustomer(id, `Manual call by ${u.name}`, undefined, actor);
    return send(res, 200, { call: r });
  }
  send(res, 200, { ok: true });
};
route('POST', '/api/service/incidents/:id/ack', serviceAction('ack'));
route('POST', '/api/service/incidents/:id/schedule', serviceAction('schedule'));
route('POST', '/api/service/incidents/:id/resolve', serviceAction('resolve'));
route('POST', '/api/service/incidents/:id/call', serviceAction('call'));

// ---- Agent Ops: LangGraph workflows (service team only) ----
const asHttp = <T,>(fn: () => T): T => {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RunError) throw new HttpError(e.status, e.message);
    throw e;
  }
};
const modelName = (v: unknown, field: string) => {
  const m = str(v, field, { max: 80 });
  if (!/^[a-z0-9][a-z0-9.\-]*$/i.test(m)) throw bad(`${field} is not a valid model id`);
  return m;
};

route('GET', '/api/agents/overview', (req, res) => {
  requireUser(req, 'service');
  send(res, 200, {
    agents: AGENTS.map(a => ({ ...a, model: a.kind === 'llm' ? agentModel(a.id, a.tier ?? 'fast') : null, override: a.kind === 'llm' ? agentOverride(a.id) : null })),
    workflows: WORKFLOWS,
    settings: publicSettings(),
    stats: { ...runStats(), active: activeRuns() },
    faultTypes: knowledge().faultTypes.map(f => ({ code: f.code, name: f.name })),
  });
});

// orchestration blueprint + per-agent state, for the Orchestration page
route('GET', '/api/agents/orchestration', (req, res) => {
  requireUser(req, 'service');
  const stats = agentStats();
  const plannable = new Set<string>(PLANNABLE);
  send(res, 200, {
    agents: AGENTS.map(a => ({
      ...a,
      model: a.kind === 'llm' ? agentModel(a.id, a.tier ?? 'fast') : null,
      override: a.kind === 'llm' ? agentOverride(a.id) : null,
      enabled: agentEnabled(a.id),
      optional: (OPTIONAL_AGENTS as readonly string[]).includes(a.id),
      requirement: ALWAYS.includes(a.id as never) || a.id === 'planner' || a.workflows.includes('fleet_review') ? 'always' : (CONDITIONAL[a.id] ?? 'chosen by the planner'),
      dependsOn: plannable.has(a.id) ? HARD_DEPS[a.id as keyof typeof HARD_DEPS] : a.id === 'fleet_analyst' ? ['fleet_stats'] : [],
      stats: stats[a.id] ?? null,
    })),
    workflows: WORKFLOWS,
    settings: publicSettings(),
    triggers: AUTO_TRIGGERS,
    runs: { ...runStats(), active: activeRuns() },
  });
});

route('GET', '/api/agents/agents/([a-z_]+)/steps', (req, res, [agentId]) => {
  requireUser(req, 'service');
  if (!AGENTS.some(a => a.id === agentId)) throw new HttpError(404, 'Unknown agent');
  send(res, 200, { steps: recentSteps(agentId, 12) });
});

route('GET', '/api/agents/events', (req, res) => {
  requireUser(req, 'service');
  const runs = investigatedEvents();
  send(res, 200, { events: recentEvents(40).map(e => ({ ...e, run: runs.get(e.event_id as number) ?? null })) });
});

route('GET', '/api/agents/monitor/events', async (req, res) => {
  requireUser(req, 'service');
  try {
    send(res, 200, { url: MONITOR_URL, reachable: true, events: await monitorEvents(40) });
  } catch (e) {
    send(res, 200, { url: MONITOR_URL, reachable: false, events: [], error: (e as Error).message });
  }
});

route('GET', '/api/agents/runs', (req, res) => {
  requireUser(req, 'service');
  send(res, 200, { runs: listAgentRuns(100) });
});

route('GET', '/api/agents/runs/:id', (req, res, [id]) => {
  requireUser(req, 'service');
  const r = runWithSteps(Number(id));
  if (!r) throw new HttpError(404, 'Run not found');
  send(res, 200, { run: r });
});

route('POST', '/api/agents/runs', async (req, res) => {
  const u = requireUser(req, 'service');
  const b = await readJson(req);
  const by = `service:${u.id} ${u.name}`;
  if (b.workflow === 'fault_investigation' && b.source === 'monitor') {
    const motorId = str(b.motorId, 'motorId', { max: 40 });
    const pyId = Number(b.monitorEventId);
    if (!/^[A-Z0-9_]+$/.test(motorId) || !Number.isInteger(pyId) || pyId < 1) throw bad('motorId and monitorEventId are required');
    let eventId: number;
    try {
      eventId = await importMonitorEvent(motorId, pyId);
    } catch (e) {
      throw new HttpError(e instanceof MonitorUnavailable ? 503 : 404, (e as Error).message);
    }
    return send(res, 201, { id: asHttp(() => startInvestigation(eventId, 'manual', by)) });
  }
  if (b.workflow === 'fault_investigation') {
    const eventId = Number(b.eventId);
    if (!Number.isInteger(eventId) || eventId < 1) throw bad('eventId is required');
    return send(res, 201, { id: asHttp(() => startInvestigation(eventId, 'manual', by)) });
  }
  if (b.workflow === 'fleet_review') {
    const hours = Number(b.hours ?? 24);
    if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 30) throw bad('hours must be between 1 and 720');
    return send(res, 201, { id: asHttp(() => startFleetReview(Math.round(hours), by)) });
  }
  throw bad('workflow must be fault_investigation or fleet_review');
});

route('POST', '/api/agents/runs/:id/review', async (req, res, [id]) => {
  const u = requireUser(req, 'service');
  const b = await readJson(req);
  const decision = b.decision === 'approve' || b.decision === 'edit' || b.decision === 'reject' ? b.decision : null;
  if (!decision) throw bad('decision must be approve, edit or reject');
  const confirmed = optStr(b.confirmedFault, 'Confirmed fault', 40);
  if (confirmed && !liveDb().prepare('SELECT 1 FROM fault_types WHERE code = ?').get(confirmed)) throw bad('Unknown fault code');
  const urgency = b.urgency === undefined || b.urgency === null || b.urgency === '' ? null : ['monitor', 'within_7_days', 'within_48_hours', 'immediate'].includes(b.urgency as string) ? (b.urgency as string) : null;
  if (decision === 'edit' && !urgency && !optStr(b.notes, 'Notes', 1000)) throw bad('An edit needs a new urgency or notes');
  asHttp(() => reviewRun(Number(id), { decision, reviewer: u.name, notes: optStr(b.notes, 'Notes', 1000) ?? '', confirmedFault: confirmed, urgency }));
  send(res, 200, { ok: true });
});

route('POST', '/api/agents/runs/:id/cancel', (req, res, [id]) => {
  requireUser(req, 'service');
  asHttp(() => cancelRun(Number(id)));
  send(res, 200, { ok: true });
});

route('GET', '/api/agents/stream', (req, res) => {
  requireUser(req, 'service');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const off = subscribeAgents(m => res.write(`data: ${JSON.stringify(m)}\n\n`));
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    off();
    clearInterval(ping);
  });
});

route('PUT', '/api/agents/settings', async (req, res) => {
  requireUser(req, 'service');
  const b = await readJson(req);
  if (b.clearApiKey === true) setApiKey(null);
  else if (b.apiKey !== undefined) {
    const k = str(b.apiKey, 'API key', { min: 20, max: 200 });
    if (/\s/.test(k)) throw bad('API key must not contain spaces');
    await listModels(k).catch(e => {
      throw new HttpError(400, `Gemini rejected this key: ${(e as Error).message}`);
    });
    setApiKey(k);
  }
  const models = (b.models ?? {}) as Record<string, unknown>;
  for (const tier of ['fast', 'reasoning'] as const) if (models[tier] !== undefined) setTierModel(tier, models[tier] ? modelName(models[tier], `${tier} model`) : null);
  const per = (b.agentModels ?? {}) as Record<string, unknown>;
  for (const [agentId, m] of Object.entries(per)) {
    if (!AGENTS.some(a => a.id === agentId && a.kind === 'llm')) throw bad(`Unknown LLM agent ${agentId}`);
    setAgentModel(agentId, m ? modelName(m, `${agentId} model`) : null);
  }
  if (typeof b.autoInvestigate === 'boolean') setAutoInvestigate(b.autoInvestigate);
  const enable = (b.agentEnabled ?? {}) as Record<string, unknown>;
  for (const [agentId, on] of Object.entries(enable)) {
    if (!(OPTIONAL_AGENTS as readonly string[]).includes(agentId)) throw bad(`${agentId} is mandatory and cannot be switched off`);
    if (typeof on !== 'boolean') throw bad('agentEnabled values must be true or false');
    setAgentEnabled(agentId, on);
  }
  if (b.autoTriggers !== undefined) {
    if (!Array.isArray(b.autoTriggers) || b.autoTriggers.some(t => !(AUTO_TRIGGERS as readonly string[]).includes(t as string)))
      throw bad(`autoTriggers must be a list of ${AUTO_TRIGGERS.join(', ')}`);
    setAutoTriggers(b.autoTriggers as AutoTrigger[]);
  }
  if (b.autoCooldownS !== undefined) {
    const s = Number(b.autoCooldownS);
    if (!Number.isInteger(s) || s < 10 || s > 3600) throw bad('autoCooldownS must be 10-3600 seconds');
    setAutoCooldownS(s);
  }
  send(res, 200, { settings: publicSettings() });
});

route('GET', '/api/agents/models', async (req, res) => {
  requireUser(req, 'service');
  try {
    send(res, 200, { models: await listModels() });
  } catch (e) {
    send(res, 200, { models: [], error: (e as Error).message });
  }
});

// ---------------------------------------------------------------------------
// static files (production build) + server
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };

async function serveStatic(req: IncomingMessage, res: ServerResponse) {
  const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST)) return send(res, 404, { error: 'Not found' });
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
  } catch {
    file = join(DIST, 'index.html');
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    send(res, 404, { error: 'Not found. Run `npm run build` first, or use `npm run dev` for the frontend.' });
  }
}

// ---- Python monitoring backend (live synthetic simulator, data pipeline, Isolation Forest + XGBoost) ----
// Same-origin pass-through so the site can reach it in production mode too (dev mode uses the Vite proxy).
const PY_API = new URL(process.env.PY_API_URL ?? 'http://127.0.0.1:8020');
function proxyPython(req: IncomingMessage, res: ServerResponse) {
  const up = httpRequest(
    { host: PY_API.hostname, port: PY_API.port, method: req.method, path: req.url, headers: { ...req.headers, host: PY_API.host } },
    r => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on('error', () => send(res, 502, { error: 'Monitoring backend not reachable. Start it: python -m havells_monitor.backend' }));
  req.pipe(up);
}

createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (path.startsWith('/api/v1/')) return proxyPython(req, res);
  try {
    if (!path.startsWith('/api/')) {
      if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, res);
      return send(res, 405, { error: 'Method not allowed' });
    }
    for (const [method, re, h] of routes) {
      const m = path.match(re);
      if (m && method === req.method) return await h(req, res, m.slice(1));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
}).listen(PORT, () => {
  try {
    startLiveFleet();
    console.log(`Live fleet generating data · fault-only storage in ${LIVE_DB}`);
  } catch (e) {
    console.error('Live fleet not started:', (e as Error).message);
  }
  console.log(`Havells API on http://localhost:${PORT}  ·  calls: ${callsConfigured() ? 'LIVE (ElevenLabs + Twilio)' : 'DRY-RUN'}`);
});
