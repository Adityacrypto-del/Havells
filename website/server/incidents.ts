import { db } from './db.ts';
import { decide, describe, SEVERITY_RANK, type EventKind, type IncidentState, type Severity } from './policy.ts';
import { placeCall, type CallResult } from './callAgent.ts';

export interface DeviceEvent {
  kind: EventKind;
  cause: string; // root-cause node (VENT, BRG, …) or reflex rule name ("Stall / jam")
  confidence?: number;
  evidence?: string;
  source: 'device' | 'simulator' | 'replay';
}

interface IncidentRow {
  id: number;
  severity: Severity;
  warn_count: number;
  havells_notified: number;
  popup_shown_at: string | null;
  popup_acked_at: string | null;
  last_call_at: string | null;
  center_id: number | null;
}

const ts = (s: string | null) => (s ? Date.parse(s.replace(' ', 'T') + 'Z') : null);
const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

export function log(incidentId: number, actor: string, action: string, detail?: string) {
  db.prepare('INSERT INTO incident_log (incident_id, actor, action, detail) VALUES (?, ?, ?, ?)').run(incidentId, actor, action, detail ?? null);
}

export const ticketId = (id: number) => `HVL-${String(id).padStart(6, '0')}`;

/** Apply one device event: update/create the incident, then popup / notify / call per policy. */
export async function handleEvent(customerId: number, ev: DeviceEvent) {
  const cust = db
    .prepare(
      `SELECT u.name, u.phone, p.consent_calls, p.assigned_center_id, c.name AS center_name, c.phone AS center_phone
       FROM users u JOIN customer_profiles p ON p.user_id = u.id
       LEFT JOIN service_centers c ON c.id = p.assigned_center_id WHERE u.id = ?`,
    )
    .get(customerId) as
    | { name: string; phone: string; consent_calls: number; assigned_center_id: number | null; center_name: string | null; center_phone: string | null }
    | undefined;
  if (!cust) throw new Error('customer not found');

  const open = db
    .prepare("SELECT * FROM incidents WHERE customer_id = ? AND cause = ? AND status != 'resolved' ORDER BY id DESC LIMIT 1")
    .get(customerId, ev.cause) as IncidentRow | undefined;

  const state: IncidentState | null = open
    ? {
        severity: open.severity,
        warnCount: open.warn_count,
        havellsNotified: !!open.havells_notified,
        popupShownAt: ts(open.popup_shown_at),
        popupAckedAt: ts(open.popup_acked_at),
        lastCallAt: ts(open.last_call_at),
      }
    : null;

  const d = decide({ kind: ev.kind, incident: state, consentCalls: !!cust.consent_calls, hasPhone: !!cust.phone, now: Date.now() });
  if (d.logOnly) return { incidentId: null, decision: d, call: null };

  let id: number;
  if (open) {
    id = open.id;
    db.prepare(
      `UPDATE incidents SET severity = ?, warn_count = warn_count + ?, event_count = event_count + 1,
         motor_stopped = MAX(motor_stopped, ?), confidence = COALESCE(?, confidence), evidence = COALESCE(?, evidence),
         updated_at = datetime('now') WHERE id = ?`,
    ).run(d.severity, ev.kind === 'warning' ? 1 : 0, ev.kind === 'stop' ? 1 : 0, ev.confidence ?? null, ev.evidence ?? null, id);
  } else {
    const r = db
      .prepare(
        `INSERT INTO incidents (customer_id, center_id, cause, severity, motor_stopped, warn_count, event_count, confidence, evidence, source)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(customerId, cust.assigned_center_id, ev.cause, d.severity, ev.kind === 'stop' ? 1 : 0, ev.kind === 'warning' ? 1 : 0, ev.confidence ?? null, ev.evidence ?? null, ev.source);
    id = Number(r.lastInsertRowid);
  }

  log(id, ev.source === 'device' ? 'device' : ev.source, `event:${ev.kind}`, [ev.cause, ev.evidence].filter(Boolean).join(' · '));
  if (d.escalated) log(id, 'policy', 'escalated', `${state?.severity} → ${d.severity}`);
  for (const r of d.reasons) log(id, 'policy', 'reason', r);

  const text = describe(ev.cause, ev.kind);
  if (d.showPopup) {
    // a new popup re-arms the acknowledgement only when the situation got worse
    if (!open || d.escalated || !open.popup_shown_at) db.prepare('UPDATE incidents SET popup_shown_at = ?, popup_acked_at = NULL WHERE id = ?').run(sqlNow(), id);
    log(id, 'policy', 'customer-popup', text.popup);
  }
  if (d.notifyHavells) {
    db.prepare('UPDATE incidents SET havells_notified = 1 WHERE id = ?').run(id);
    log(id, 'policy', 'havells-notified', cust.center_name ? `Service centre: ${cust.center_name}` : 'No local centre: central Havells queue');
  }
  if (d.callSkipped) log(id, 'policy', 'call-skipped', d.callSkipped);

  let call: CallResult | null = null;
  if (d.call) {
    call = await callCustomer(id, d.call.reason, ev.kind);
  }
  return { incidentId: id, decision: d, call };
}

export async function callCustomer(incidentId: number, reason: string, kind?: EventKind, actor = 'call-agent'): Promise<CallResult> {
  const row = db
    .prepare(
      `SELECT i.id, i.cause, i.severity, i.motor_stopped, u.name, u.phone, c.name AS center_name, c.phone AS center_phone
       FROM incidents i JOIN users u ON u.id = i.customer_id LEFT JOIN service_centers c ON c.id = i.center_id WHERE i.id = ?`,
    )
    .get(incidentId) as { id: number; cause: string; severity: Severity; motor_stopped: number; name: string; phone: string; center_name: string | null; center_phone: string | null };
  const text = describe(row.cause, kind ?? (row.motor_stopped ? 'stop' : SEVERITY_RANK[row.severity] >= 2 ? 'critical' : 'warning'));
  const result = await placeCall(row.phone, {
    customer_name: row.name.split(' ')[0],
    severity: row.severity,
    issue_title: text.title,
    what_to_do: text.whatToDo,
    motor_stopped: row.motor_stopped ? 'yes' : 'no',
    service_center_name: row.center_name ?? 'Havells customer care',
    service_center_phone: row.center_phone ?? '',
    ticket_id: ticketId(row.id),
    call_reason: reason,
  });
  // a failed call does not start the cooldown, so the next event can retry
  if (result.ok) db.prepare("UPDATE incidents SET last_call_at = datetime('now') WHERE id = ?").run(incidentId);
  log(
    incidentId,
    actor,
    result.ok ? (result.mode === 'live' ? 'call-placed' : 'call-dry-run') : 'call-failed',
    [reason, result.message, result.conversationId && `conversation ${result.conversationId}`, result.callSid && `Twilio ${result.callSid}`].filter(Boolean).join(' · '),
  );
  return result;
}
