import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Bell, Building2, Copy, KeyRound, MapPin, OctagonX, PhoneCall, ShieldCheck, Zap } from 'lucide-react';
import { api, ApiError, causeLabel, fmtTime, SEVERITY_STYLE, type EventResult, type Incident, type User } from '../lib/api';
import { useAuth } from '../hooks/useAuth';
import { href } from '../hooks/useRoute';
import IncidentTimeline from './IncidentTimeline';

const POLL_MS = 10_000;
// the ElevenLabs SDK is large; load it only on this page
const VoiceAssistant = lazy(() => import('./VoiceAssistant'));

const card = 'rounded-3xl border border-black/10 bg-white p-5 sm:p-6';
const h2 = 'flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.14em]';

const DEMO_EVENTS: { label: string; kind: 'warning' | 'critical' | 'stop'; cause: string; evidence: string }[] = [
  { label: 'Warning: bearing wear', kind: 'warning', cause: 'BRG', evidence: 'Kurtosis and HF vibration rising' },
  { label: 'Critical: bearing wear', kind: 'critical', cause: 'BRG', evidence: 'temp ↑, current ↑, HF vibration ↑' },
  { label: 'Warning: blocked vents', kind: 'warning', cause: 'VENT', evidence: 'Winding temp slope high, current normal' },
  { label: 'Stop: jar jam', kind: 'stop', cause: 'Stall / jam', evidence: 'RPM < 30% of commanded and current > 1.5× rated for 150 ms' },
];

export default function CustomerDashboard() {
  const { user, loading, setUser, callsConfigured } = useAuth();
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<string | null>(null);
  const [deviceKey, setDeviceKey] = useState<string | null>(null);
  const [phone, setPhone] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!loading && !user) window.location.hash = '#/login';
    if (!loading && user?.role === 'service') window.location.hash = '#/service';
    if (user) setPhone(user.phone);
  }, [user, loading]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ incidents: Incident[] }>('/customer/incidents');
      setIncidents(r.incidents);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load alerts');
    }
  }, []);

  useEffect(() => {
    if (user?.role !== 'customer') return;
    void load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [user, load]);

  if (!user || user.role !== 'customer' || !user.profile) return <div className="min-h-[60vh] bg-[#F6F4EF]" />;
  const p = user.profile;

  const popups = incidents.filter(i => i.status !== 'resolved' && i.popup_shown_at && !i.popup_acked_at);
  const active = incidents.filter(i => i.status !== 'resolved');

  const ack = async (id: number) => {
    await api(`/customer/incidents/${id}/ack`, { method: 'POST', body: {} }).catch(() => undefined);
    void load();
  };

  const simulate = async (ev: (typeof DEMO_EVENTS)[number]) => {
    try {
      const r = await api<EventResult>('/customer/simulate', { body: { kind: ev.kind, cause: ev.cause, evidence: ev.evidence } });
      const d = r.decision;
      setLastResult(
        [
          `Severity ${d.severity}`,
          d.showPopup && 'popup shown',
          d.notifyHavells && 'Havells notified',
          r.call ? `call ${r.call.mode === 'dry-run' ? '(dry run)' : r.call.ok ? 'placed' : 'failed'}` : d.callSkipped ? `no call: ${d.callSkipped}` : 'no call yet',
        ]
          .filter(Boolean)
          .join(' · '),
      );
      void load();
    } catch (e) {
      setLastResult(e instanceof ApiError ? e.message : 'Failed');
    }
  };

  const saveCalls = async (consentCalls: boolean) => {
    setSaving(true);
    try {
      const r = await api<{ user: User }>('/customer/profile', { method: 'PATCH', body: { phone, consentCalls } });
      setUser(r.user);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  const newKey = async () => {
    const r = await api<{ deviceKey: string }>('/customer/device-key', { body: {} });
    setDeviceKey(r.deviceKey);
  };

  return (
    <section className="min-h-[calc(100svh-56px)] bg-[#F6F4EF] px-4 py-10 text-[#111] sm:px-8 sm:py-14">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-[#B3171C]">Customer dashboard</p>
            <h1 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">Hi, {user.name.split(' ')[0]}</h1>
          </div>
          <p className="flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm shadow-sm">
            {active.length === 0 ? (
              <>
                <ShieldCheck aria-hidden className="h-4 w-4 text-[#15803D]" /> No open issues
              </>
            ) : (
              <>
                <AlertTriangle aria-hidden className="h-4 w-4 text-[#F97316]" /> {active.length} open issue{active.length > 1 ? 's' : ''}
              </>
            )}
          </p>
        </header>

        {error && (
          <p role="alert" className="rounded-xl bg-[#E31E24]/10 px-4 py-3 text-sm text-[#B3171C]">
            {error}
          </p>
        )}

        {/* popups: warn first, escalate later */}
        {popups.map(i => {
          const s = SEVERITY_STYLE[i.severity];
          return (
            <div key={i.id} role="alertdialog" aria-labelledby={`pop-${i.id}`} className="flex flex-col gap-4 rounded-3xl border-2 bg-white p-5 shadow-lg sm:flex-row sm:items-center sm:p-6" style={{ borderColor: s.bg }}>
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl" style={{ background: `${s.bg}22`, color: s.color }}>
                {i.motor_stopped ? <OctagonX aria-hidden className="h-6 w-6" /> : <Bell aria-hidden className="h-6 w-6" />}
              </span>
              <div className="flex-1">
                <p className="text-xs font-semibold uppercase tracking-wider" style={{ color: s.color }}>
                  {s.label} · {i.ticket}
                  {i.source === 'simulator' ? ' · simulated' : i.source === 'replay' ? ' · recorded replay' : ''}
                </p>
                <p id={`pop-${i.id}`} className="mt-1 text-[15px] font-medium leading-snug">
                  {i.message.popup}
                </p>
              </div>
              <button type="button" onClick={() => ack(i.id)} className="rounded-full bg-[#111] px-5 py-2.5 text-sm font-semibold text-white">
                I understand
              </button>
            </div>
          );
        })}

        <div className="grid gap-6 lg:grid-cols-3">
          {/* location + centre */}
          <div className={card}>
            <h2 className={h2}>
              <MapPin aria-hidden className="h-4 w-4 text-[#E31E24]" /> Your location
            </h2>
            <p className="mt-3 text-sm leading-relaxed">
              {p.address}
              <br />
              {p.city}, {p.state} {p.pincode}
            </p>
            {p.lat !== null && p.lng !== null && <p className="mt-1 font-mono text-xs opacity-60">GPS {p.lat}, {p.lng}</p>}
            {p.device_serial && <p className="mt-2 text-xs opacity-70">Mixer serial: {p.device_serial}</p>}
            <div className="mt-5 rounded-2xl bg-[#F6F4EF] p-4">
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider opacity-70">
                <Building2 aria-hidden className="h-3.5 w-3.5" /> Your service centre
              </p>
              {p.center_name ? (
                <>
                  <p className="mt-1.5 font-semibold">{p.center_name}</p>
                  <p className="text-sm opacity-70">
                    {p.center_city} · {p.center_phone}
                  </p>
                  {p.assignment_match !== 'pincode' && <p className="mt-1 text-xs opacity-60">Nearest centre for your {p.assignment_match}.</p>}
                </>
              ) : (
                <p className="mt-1.5 text-sm">No local centre covers PIN {p.pincode} yet. Alerts go to the central Havells queue.</p>
              )}
            </div>
          </div>

          {/* calls */}
          <div className={card}>
            <h2 className={h2}>
              <PhoneCall aria-hidden className="h-4 w-4 text-[#E31E24]" /> Safety calls
            </h2>
            <ul className="mt-3 flex flex-col gap-2 text-sm leading-relaxed">
              <li>
                <strong>Stop:</strong> mixer stops itself on a hard limit, locally. We call you.
              </li>
              <li>
                <strong>Warn:</strong> popup first; a call only if it keeps getting worse.
              </li>
              <li>
                <strong>Notify:</strong> your service centre hears about every stop or building pattern.
              </li>
            </ul>
            <label className="mt-4 flex flex-col gap-1.5 text-sm">
              <span className="font-medium">Phone for calls</span>
              <input className="rounded-xl border border-black/15 px-3 py-2" type="tel" value={phone} onChange={e => setPhone(e.target.value)} />
            </label>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => saveCalls(!p.consent_calls)}
                className={`rounded-full px-4 py-2 text-sm font-semibold ${p.consent_calls ? 'bg-[#22C55E]/15 text-[#15803D]' : 'bg-black/[0.06]'}`}
                aria-pressed={!!p.consent_calls}
              >
                Calls {p.consent_calls ? 'ON' : 'OFF'}
              </button>
              <button type="button" disabled={saving} onClick={() => saveCalls(!!p.consent_calls)} className="rounded-full border border-black/15 px-4 py-2 text-sm">
                Save phone
              </button>
            </div>
            {!callsConfigured && <p className="mt-3 text-xs opacity-60">Server is in dry-run mode: calls are logged, not dialled.</p>}
          </div>

          {/* assistant */}
          <div className={card}>
            <h2 className={h2}>
              <Zap aria-hidden className="h-4 w-4 text-[#E31E24]" /> Voice assistant
            </h2>
            <p className="mb-4 mt-3 text-sm opacity-75">Ask about an alert, what to do next, or book a visit. It already knows your open issue and service centre.</p>
            <Suspense fallback={<p className="text-sm opacity-60">Loading assistant…</p>}>
              <VoiceAssistant />
            </Suspense>
          </div>
        </div>

        {/* incidents */}
        <div className={card}>
          <h2 className={h2}>Alert history</h2>
          {incidents.length === 0 ? (
            <p className="mt-3 text-sm opacity-70">No alerts yet. When your mixer reports a problem it shows up here.</p>
          ) : (
            <ul className="mt-4 flex flex-col gap-4">
              {incidents.map(i => {
                const s = SEVERITY_STYLE[i.severity];
                return (
                  <li key={i.id} className="rounded-2xl border border-black/10 p-4">
                    <details>
                      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-3">
                        <span className="rounded-full px-2.5 py-0.5 text-xs font-semibold" style={{ background: `${s.bg}26`, color: s.color }}>
                          {s.label}
                        </span>
                        <span className="font-semibold">{causeLabel(i.cause)}</span>
                        {i.motor_stopped ? <span className="text-xs font-semibold text-[#B3171C]">Motor stopped</span> : null}
                        <span className="ml-auto text-xs opacity-60">
                          {i.ticket} · {i.status}
                          {i.visit_at && ` · visit ${fmtTime(i.visit_at)}`}
                        </span>
                      </summary>
                      <p className="mt-3 text-sm">{i.message.popup}</p>
                      {i.resolution && <p className="mt-2 text-sm text-[#15803D]">Resolved: {i.resolution}</p>}
                      <div className="mt-4">
                        <IncidentTimeline log={i.log} compact />
                      </div>
                    </details>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          {/* simulate */}
          <div className={`${card} border-dashed`}>
            <h2 className={h2}>Simulate a fault on my mixer</h2>
            <p className="mt-2 text-sm opacity-70">
              Demo only: sends a <strong>simulated</strong> event as if your mixer reported it, so you can see the popup → escalation → call flow.
              Or run the full <a className="text-[#B3171C] underline" href={href('/simulator')}>simulator</a> with “Report to my account” on.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {DEMO_EVENTS.map(ev => (
                <button key={ev.label} type="button" onClick={() => simulate(ev)} className="rounded-full border border-black/15 px-3.5 py-2 text-sm hover:bg-black/[0.04]">
                  {ev.label}
                </button>
              ))}
            </div>
            {lastResult && (
              <p className="mt-3 rounded-xl bg-[#F6F4EF] px-3 py-2 font-mono text-xs" aria-live="polite">
                {lastResult}
              </p>
            )}
          </div>

          {/* device key */}
          <div className={card}>
            <h2 className={h2}>
              <KeyRound aria-hidden className="h-4 w-4 text-[#E31E24]" /> Connect a real device
            </h2>
            <p className="mt-2 text-sm opacity-70">
              Your mixer (or its Wi-Fi bridge) posts events to <code className="font-mono text-xs">POST /api/device/events</code> with header{' '}
              <code className="font-mono text-xs">X-Device-Key</code>. The key is shown only once.
            </p>
            {deviceKey ? (
              <div className="mt-3 flex items-center gap-2 rounded-xl bg-[#111] px-3 py-2 font-mono text-xs text-white">
                <span className="min-w-0 flex-1 break-all">{deviceKey}</span>
                <button type="button" aria-label="Copy device key" onClick={() => navigator.clipboard?.writeText(deviceKey)} className="shrink-0 rounded p-1 hover:bg-white/10">
                  <Copy className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <button type="button" onClick={newKey} className="mt-3 rounded-full border border-black/15 px-4 py-2 text-sm">
                {p.has_device_key ? 'Generate a new key (old one stops working)' : 'Generate device key'}
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
