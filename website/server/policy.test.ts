import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, PATTERN_WARNINGS, type IncidentState } from './policy.ts';

const NOW = Date.parse('2026-10-14T10:00:00Z');
const MIN = 60_000;
const base = { consentCalls: true, hasPhone: true, now: NOW };
const open = (o: Partial<IncidentState> = {}): IncidentState => ({
  severity: 'warning', warnCount: 1, havellsNotified: false, popupShownAt: NOW - 5 * MIN, popupAckedAt: null, lastCallAt: null, ...o,
});

test('stop: emergency, popup, Havells notified, customer called', () => {
  const d = decide({ ...base, kind: 'stop', incident: null });
  assert.equal(d.severity, 'emergency');
  assert.ok(d.showPopup && d.notifyHavells && d.call);
});

test('first warning: popup only, no call, Havells not yet notified', () => {
  const d = decide({ ...base, kind: 'warning', incident: null });
  assert.equal(d.severity, 'warning');
  assert.ok(d.showPopup);
  assert.equal(d.notifyHavells, false);
  assert.equal(d.call, null);
});

test('repeated warnings = pattern building: notify Havells and call', () => {
  const d = decide({ ...base, kind: 'warning', incident: open({ warnCount: PATTERN_WARNINGS - 1 }) });
  assert.ok(d.notifyHavells);
  assert.ok(d.call);
});

test('warning ignored for 30+ min while fault persists: call', () => {
  const d = decide({ ...base, kind: 'warning', incident: open({ popupShownAt: NOW - 31 * MIN }) });
  assert.ok(d.call);
});

test('acknowledged popup does not trigger the unacknowledged-popup call', () => {
  const d = decide({ ...base, kind: 'warning', incident: open({ popupShownAt: NOW - 60 * MIN, popupAckedAt: NOW - 50 * MIN }) });
  assert.equal(d.call, null);
});

test('warning → critical escalates, notifies and calls', () => {
  const d = decide({ ...base, kind: 'critical', incident: open() });
  assert.equal(d.severity, 'critical');
  assert.ok(d.escalated && d.notifyHavells && d.call);
});

test('severity never decreases', () => {
  const d = decide({ ...base, kind: 'warning', incident: open({ severity: 'critical' }) });
  assert.equal(d.severity, 'critical');
});

test('Havells is notified only once per incident', () => {
  const d = decide({ ...base, kind: 'stop', incident: open({ severity: 'emergency', havellsNotified: true, lastCallAt: NOW - 60 * MIN }) });
  assert.equal(d.notifyHavells, false);
  assert.ok(d.call, 'a new stop after the cooldown still calls');
});

test('call cooldown prevents repeated calls', () => {
  const d = decide({ ...base, kind: 'stop', incident: open({ severity: 'emergency', lastCallAt: NOW - 2 * MIN }) });
  assert.equal(d.call, null);
  assert.match(d.callSkipped ?? '', /cooldown/);
});

test('no consent: no call, but Havells still notified', () => {
  const d = decide({ ...base, consentCalls: false, kind: 'stop', incident: null });
  assert.equal(d.call, null);
  assert.ok(d.notifyHavells);
  assert.match(d.callSkipped ?? '', /consent/);
});

test('info with no open incident: log only', () => {
  const d = decide({ ...base, kind: 'info', incident: null });
  assert.ok(d.logOnly && !d.showPopup && !d.notifyHavells && !d.call);
});

test('escalation bypasses the call cooldown', () => {
  const d = decide({ ...base, kind: 'critical', incident: open({ lastCallAt: NOW - 1 * MIN }) });
  assert.ok(d.escalated);
  assert.ok(d.call, 'getting worse must reach the customer even right after a warning call');
});
