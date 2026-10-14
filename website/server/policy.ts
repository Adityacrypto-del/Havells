/**
 * Alert routing policy. Pure: no I/O, no clock reads (pass `now`), unit-tested in policy.test.ts.
 *
 *   STOP   – a hard safety limit was crossed. The MCU has ALREADY cut the motor locally
 *            (deterministic rule, no internet, no AI). The server is only told afterwards;
 *            nothing here can stop or restart a motor.
 *   WARN   – a fault is developing: show the customer a popup first, escalate to a phone
 *            call if it keeps getting worse.
 *   NOTIFY – Havells is notified in every case where a stop happened or a pattern is building.
 */

export type EventKind = 'info' | 'warning' | 'critical' | 'stop';
export type Severity = 'info' | 'warning' | 'critical' | 'emergency';

export const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2, emergency: 3 };
const KIND_SEVERITY: Record<EventKind, Severity> = { info: 'info', warning: 'warning', critical: 'critical', stop: 'emergency' };

// Escalation tuning (🔧 starting values, adjust with the service team)
export const PATTERN_WARNINGS = 3; // this many warning reports on one open incident = pattern building
export const UNACKED_POPUP_MIN = 30; // popup ignored this long while the fault persists → call
export const CALL_COOLDOWN_MIN: Record<Severity, number> = { info: Infinity, warning: 6 * 60, critical: 6 * 60, emergency: 10 };

export interface IncidentState {
  severity: Severity;
  warnCount: number; // warning reports so far (before this event)
  havellsNotified: boolean;
  popupShownAt: number | null; // ms epoch
  popupAckedAt: number | null;
  lastCallAt: number | null;
}

export interface PolicyInput {
  kind: EventKind;
  incident: IncidentState | null; // open incident for the same cause, if any
  consentCalls: boolean;
  hasPhone: boolean;
  now: number;
}

export interface PolicyDecision {
  severity: Severity; // new incident severity (never decreases)
  escalated: boolean; // severity went up because of this event
  showPopup: boolean;
  notifyHavells: boolean; // newly notify (false if already notified)
  call: { reason: string } | null;
  callSkipped: string | null; // why a call that policy wanted was not placed
  logOnly: boolean;
  reasons: string[];
}

const minutes = (ms: number) => ms / 60000;

export function decide({ kind, incident, consentCalls, hasPhone, now }: PolicyInput): PolicyDecision {
  const reasons: string[] = [];
  const prev = incident?.severity ?? 'info';
  const incoming = KIND_SEVERITY[kind];
  const severity: Severity = SEVERITY_RANK[incoming] > SEVERITY_RANK[prev] ? incoming : prev;
  const escalated = !!incident && SEVERITY_RANK[severity] > SEVERITY_RANK[prev];
  const warnCount = (incident?.warnCount ?? 0) + (kind === 'warning' ? 1 : 0);

  if (kind === 'info' && !incident) {
    return { severity: 'info', escalated: false, showPopup: false, notifyHavells: false, call: null, callSkipped: null, logOnly: true, reasons: ['Info: minor drift, log only'] };
  }

  // ---- popup ----
  const showPopup = kind !== 'info';

  // ---- notify Havells: any stop, or a pattern building ----
  let wantNotify = false;
  if (kind === 'stop') {
    wantNotify = true;
    reasons.push('Stop: motor was cut by the local reflex rule, Havells is always notified');
  } else if (severity === 'critical') {
    wantNotify = true;
    reasons.push('Critical: fault likely within hours or days');
  } else if (kind === 'warning' && warnCount >= PATTERN_WARNINGS) {
    wantNotify = true;
    reasons.push(`Pattern building: ${warnCount} warnings on the same open issue`);
  } else if (escalated) {
    wantNotify = true;
    reasons.push(`Getting worse: ${prev} → ${severity}`);
  }
  const notifyHavells = wantNotify && !incident?.havellsNotified;

  // ---- call the customer ----
  let callReason: string | null = null;
  if (kind === 'stop') callReason = 'Motor stopped by a safety limit';
  else if (kind === 'critical') callReason = 'Critical fault developing';
  else if (kind === 'warning') {
    if (escalated) callReason = `Fault getting worse (${prev} → ${severity})`;
    else if (warnCount >= PATTERN_WARNINGS) callReason = `Warning repeated ${warnCount} times`;
    else if (incident?.popupShownAt && !incident.popupAckedAt && minutes(now - incident.popupShownAt) >= UNACKED_POPUP_MIN)
      callReason = `Popup not acknowledged for ${Math.round(minutes(now - incident.popupShownAt))} min while the fault persists`;
    else reasons.push('Warning: popup only for now; a call follows if it keeps getting worse');
  }

  let call: PolicyDecision['call'] = null;
  let callSkipped: string | null = null;
  if (callReason) {
    const cooldown = CALL_COOLDOWN_MIN[severity];
    // escalation (getting worse) always gets through; otherwise respect the cooldown
    if (incident?.lastCallAt && !escalated && minutes(now - incident.lastCallAt) < cooldown) {
      callSkipped = `Already called ${Math.round(minutes(now - incident.lastCallAt))} min ago (cooldown ${cooldown} min)`;
    } else if (!consentCalls) {
      callSkipped = 'Customer has not consented to automated calls';
    } else if (!hasPhone) {
      callSkipped = 'No phone number on file';
    } else {
      call = { reason: callReason };
    }
  }

  return { severity, escalated, showPopup, notifyHavells, call, callSkipped, logOnly: false, reasons };
}

// ---------------------------------------------------------------------------
// Wording for the customer (popup + call script variables)
// ---------------------------------------------------------------------------

const CAUSE_TEXT: Record<string, { title: string; todo: string }> = {
  VENT: { title: 'motor overheating, likely blocked ventilation', todo: 'Let it rest and check that the vents are clear.' },
  BRG: { title: 'early signs of bearing wear', todo: 'You can keep using it for light loads; please book the suggested service visit.' },
  OVL: { title: 'heavy or overfilled load', todo: 'Use smaller batches and do not overfill the jar.' },
  IMB: { title: 'blade or jar imbalance', todo: 'Check that the jar and blade are seated correctly.' },
  SUPP: { title: 'low supply voltage', todo: 'Try a different socket; avoid using it during voltage drops.' },
  'Stall / jam': { title: 'the jar jammed and the motor stopped itself', todo: 'Unplug it, clear the jar, then restart it manually.' },
  'Winding over-temperature': { title: 'the motor got too hot and stopped itself', todo: 'Unplug it and let it cool down before restarting it manually.' },
  'Severe vibration': { title: 'severe vibration and the motor stopped itself', todo: 'Unplug it and check that the jar and blade are seated correctly before restarting it manually.' },
  'Sustained overload': { title: 'the motor was overloaded for too long and stopped itself', todo: 'Unplug it, reduce the load in the jar, then restart it manually.' },
  'Sensor critical failure': { title: 'a safety sensor stopped responding, so the motor stopped itself', todo: 'Do not use it until our technician has checked it.' },
};

export function describe(cause: string, kind: EventKind) {
  const c = CAUSE_TEXT[cause] ?? { title: 'an unusual reading', todo: 'A service check is recommended.' };
  const stopped = kind === 'stop';
  return {
    title: c.title,
    whatToDo: stopped ? `${c.todo} If it stops again, do not use it until our technician has checked it.` : c.todo,
    popup: stopped
      ? `Your mixer stopped to protect the motor: ${c.title}. ${c.todo}`
      : `We noticed ${c.title}. ${c.todo}`,
  };
}
