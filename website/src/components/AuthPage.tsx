import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Building2, Crosshair, Loader2, LogIn, MapPin, PhoneCall, User as UserIcon, UserPlus, Wrench } from 'lucide-react';
import { api, ApiError, type Role, type User } from '../lib/api';
import { dashboardPath, useAuth } from '../hooks/useAuth';
import { hashParams, href } from '../hooks/useRoute';

const STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
  'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
];

const inputCls =
  'w-full rounded-xl border border-black/15 bg-white px-3.5 py-2.5 text-[15px] text-[#111] outline-none transition-colors placeholder:text-black/35 focus:border-[#E31E24] focus:ring-2 focus:ring-[#E31E24]/20';

function Field({ label, hint, children, className = '' }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`flex flex-col gap-1.5 ${className}`}>
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs leading-relaxed opacity-60">{hint}</span>}
    </label>
  );
}

function Legend({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <legend className="mb-4 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.16em] text-[#B3171C]">
      {icon}
      {children}
    </legend>
  );
}

export default function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const { user, setUser } = useAuth();
  const [role, setRole] = useState<Role>(() => (hashParams().get('role') === 'service' ? 'service' : 'customer'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // shared
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('+91');
  const [password, setPassword] = useState('');
  // customer location
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('');
  const [pincode, setPincode] = useState('');
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [geoMsg, setGeoMsg] = useState<string | null>(null);
  const [serial, setSerial] = useState('');
  const [consent, setConsent] = useState(true);
  const [preview, setPreview] = useState<{ name: string; city: string; phone: string; match: string } | null | 'none'>(null);
  // service
  const [invite, setInvite] = useState('');
  const [centerName, setCenterName] = useState('');
  const [centerCity, setCenterCity] = useState('');
  const [centerState, setCenterState] = useState('');
  const [centerPhone, setCenterPhone] = useState('+91');
  const [pincodes, setPincodes] = useState('');

  useEffect(() => {
    if (user) window.location.hash = `#${dashboardPath(user)}`;
  }, [user]);

  // links like #/login?role=service switch the tab even when this page is already open
  useEffect(() => {
    const sync = () => {
      const r = hashParams().get('role');
      if (r === 'service' || r === 'customer') setRole(r);
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  // live preview of the local service centre for the entered PIN code
  useEffect(() => {
    if (mode !== 'signup' || role !== 'customer' || !/^[1-9]\d{5}$/.test(pincode)) {
      setPreview(null);
      return;
    }
    const t = setTimeout(() => {
      api<{ center: { name: string; city: string; phone: string } | null; match: string | null }>(
        `/centers/lookup?pincode=${pincode}&city=${encodeURIComponent(city)}`,
      )
        .then(r => setPreview(r.center ? { ...r.center, match: r.match ?? '' } : 'none'))
        .catch(() => setPreview(null));
    }, 300);
    return () => clearTimeout(t);
  }, [mode, role, pincode, city]);

  const locate = () => {
    if (!('geolocation' in navigator)) return setGeoMsg('Location is not available in this browser.');
    setGeoMsg('Locating…');
    navigator.geolocation.getCurrentPosition(
      p => {
        setCoords({ lat: Number(p.coords.latitude.toFixed(5)), lng: Number(p.coords.longitude.toFixed(5)) });
        setGeoMsg(`Saved GPS location (±${Math.round(p.coords.accuracy)} m). Please still fill in your address and PIN code.`);
      },
      e => setGeoMsg(e.code === e.PERMISSION_DENIED ? 'Location permission denied. Enter your address below.' : 'Could not get your location.'),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let body: unknown;
      if (mode === 'login') body = { email, password, role };
      else if (role === 'customer')
        body = {
          role, name, email, phone, password, consentCalls: consent, deviceSerial: serial || undefined,
          location: { address, city, state, pincode, ...(coords ?? {}) },
        };
      else
        body = {
          role, name, email, phone, password, inviteCode: invite,
          center: { name: centerName, city: centerCity, state: centerState, phone: centerPhone, pincodes },
        };
      const r = await api<{ user: User }>(`/auth/${mode}`, { body });
      setUser(r.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  const isSignup = mode === 'signup';
  const switchHref = `${href(isSignup ? '/login' : '/signup')}${role === 'service' ? '?role=service' : ''}`;

  return (
    <section className="min-h-[calc(100svh-56px)] bg-[#F6F4EF] px-4 py-12 text-[#111] sm:px-8 sm:py-16">
      <div className="mx-auto w-full max-w-2xl">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-[#B3171C]">{isSignup ? 'Create account' : 'Welcome back'}</p>
        <h1 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">{isSignup ? 'Sign up' : 'Log in'}</h1>

        <div role="tablist" aria-label="Account type" className="mt-8 grid grid-cols-2 gap-1 rounded-2xl bg-black/[0.06] p-1">
          {(
            [
              ['customer', 'Customer', UserIcon],
              ['service', 'Havells service team', Wrench],
            ] as const
          ).map(([r, label, Icon]) => (
            <button
              key={r}
              type="button"
              role="tab"
              aria-selected={role === r}
              onClick={() => {
                setRole(r);
                setError(null);
              }}
              className={`flex items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors ${
                role === r ? 'bg-white text-[#111] shadow-sm' : 'text-black/60 hover:text-black'
              }`}
            >
              <Icon aria-hidden className="h-4 w-4" /> {label}
            </button>
          ))}
        </div>

        <form onSubmit={submit} className="mt-6 flex flex-col gap-8 rounded-3xl border border-black/10 bg-white p-5 shadow-sm sm:p-8" noValidate={false}>
          <fieldset className="grid gap-4 sm:grid-cols-2">
            <Legend icon={<UserIcon aria-hidden className="h-4 w-4" />}>{isSignup ? 'Your details' : role === 'service' ? 'Service team login' : 'Customer login'}</Legend>
            {isSignup && (
              <Field label="Full name" className="sm:col-span-2">
                <input className={inputCls} value={name} onChange={e => setName(e.target.value)} required autoComplete="name" />
              </Field>
            )}
            <Field label="Email" className={isSignup ? '' : 'sm:col-span-2'}>
              <input className={inputCls} type="email" value={email} onChange={e => setEmail(e.target.value)} required autoComplete="email" />
            </Field>
            {isSignup && (
              <Field label="Mobile number" hint="International format. Used for safety calls.">
                <input className={inputCls} type="tel" value={phone} onChange={e => setPhone(e.target.value)} required autoComplete="tel" placeholder="+919812345678" />
              </Field>
            )}
            <Field label="Password" hint={isSignup ? 'At least 8 characters.' : undefined} className="sm:col-span-2">
              <input
                className={inputCls}
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                minLength={isSignup ? 8 : undefined}
                autoComplete={isSignup ? 'new-password' : 'current-password'}
              />
            </Field>
          </fieldset>

          {isSignup && role === 'customer' && (
            <>
              <fieldset className="grid gap-4 sm:grid-cols-2">
                <Legend icon={<MapPin aria-hidden className="h-4 w-4" />}>Where is your mixer?</Legend>
                <p className="-mt-2 text-sm opacity-70 sm:col-span-2">
                  Your PIN code decides which local Havells service centre handles your alerts and visits.
                </p>
                <div className="sm:col-span-2">
                  <button type="button" onClick={locate} className="inline-flex items-center gap-2 rounded-xl border border-black/15 px-3.5 py-2 text-sm font-medium hover:bg-black/[0.04]">
                    <Crosshair aria-hidden className="h-4 w-4" /> Use my current location
                  </button>
                  {geoMsg && <p className="mt-2 text-xs opacity-70">{geoMsg}</p>}
                  {coords && <p className="mt-1 font-mono text-xs opacity-60">{coords.lat}, {coords.lng}</p>}
                </div>
                <Field label="House / street address" className="sm:col-span-2">
                  <input className={inputCls} value={address} onChange={e => setAddress(e.target.value)} required autoComplete="street-address" />
                </Field>
                <Field label="City">
                  <input className={inputCls} value={city} onChange={e => setCity(e.target.value)} required autoComplete="address-level2" />
                </Field>
                <Field label="State">
                  <select className={inputCls} value={state} onChange={e => setState(e.target.value)} required>
                    <option value="" disabled>
                      Select state
                    </option>
                    {STATES.map(s => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </Field>
                <Field label="PIN code">
                  <input
                    className={inputCls}
                    value={pincode}
                    onChange={e => setPincode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    required
                    inputMode="numeric"
                    pattern="[1-9][0-9]{5}"
                    autoComplete="postal-code"
                  />
                </Field>
                <Field label="Mixer serial number (optional)">
                  <input className={inputCls} value={serial} onChange={e => setSerial(e.target.value)} />
                </Field>
                {preview && (
                  <div className={`rounded-xl p-3 text-sm sm:col-span-2 ${preview === 'none' ? 'bg-[#F2A900]/15' : 'bg-[#22C55E]/12'}`} aria-live="polite">
                    {preview === 'none' ? (
                      <>No local service centre covers this PIN code yet. Your alerts go to the central Havells queue until one does.</>
                    ) : (
                      <span className="flex items-start gap-2">
                        <Building2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[#15803D]" />
                        <span>
                          Served by <strong>{preview.name}</strong>, {preview.city}
                          {preview.match !== 'pincode' && <span className="opacity-70"> (nearest centre for your {preview.match})</span>}
                        </span>
                      </span>
                    )}
                  </div>
                )}
              </fieldset>

              <fieldset>
                <Legend icon={<PhoneCall aria-hidden className="h-4 w-4" />}>Safety calls</Legend>
                <label className="flex items-start gap-3 rounded-xl border border-black/10 p-4">
                  <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} className="mt-1 h-4 w-4 accent-[#E31E24]" />
                  <span className="text-sm leading-relaxed">
                    Call me with an automated Havells voice assistant when my mixer needs attention.
                    <span className="mt-2 block text-xs opacity-70">
                      <strong>Stop:</strong> if a hard safety limit is crossed, the mixer stops itself locally (no internet, no AI) and we call you.{' '}
                      <strong>Warn:</strong> a developing fault shows a popup first; we call only if it keeps getting worse.{' '}
                      Your local service centre is notified whenever the motor stopped or a pattern is building. You can turn calls off anytime.
                    </span>
                  </span>
                </label>
              </fieldset>
            </>
          )}

          {isSignup && role === 'service' && (
            <fieldset className="grid gap-4 sm:grid-cols-2">
              <Legend icon={<Building2 aria-hidden className="h-4 w-4" />}>Service centre</Legend>
              <Field label="Havells staff invite code" hint="Provided by Havells. Customers cannot create service accounts." className="sm:col-span-2">
                <input className={inputCls} value={invite} onChange={e => setInvite(e.target.value)} required autoComplete="off" />
              </Field>
              <Field label="Service centre name" hint="Joining an existing centre? Use the same name and city." className="sm:col-span-2">
                <input className={inputCls} value={centerName} onChange={e => setCenterName(e.target.value)} required />
              </Field>
              <Field label="City">
                <input className={inputCls} value={centerCity} onChange={e => setCenterCity(e.target.value)} required />
              </Field>
              <Field label="State">
                <select className={inputCls} value={centerState} onChange={e => setCenterState(e.target.value)} required>
                  <option value="" disabled>
                    Select state
                  </option>
                  {STATES.map(s => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </Field>
              <Field label="Centre phone">
                <input className={inputCls} type="tel" value={centerPhone} onChange={e => setCenterPhone(e.target.value)} required />
              </Field>
              <Field label="PIN codes you serve" hint="Comma-separated. Customers in these areas are routed to you.">
                <input className={inputCls} value={pincodes} onChange={e => setPincodes(e.target.value)} required placeholder="110001, 110002" inputMode="numeric" />
              </Field>
            </fieldset>
          )}

          {error && (
            <p role="alert" className="rounded-xl bg-[#E31E24]/10 px-4 py-3 text-sm font-medium text-[#B3171C]">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse items-stretch gap-4 sm:flex-row sm:items-center sm:justify-between">
            <a href={switchHref} className="text-sm font-medium text-[#B3171C] underline-offset-4 hover:underline">
              {isSignup ? 'Already have an account? Log in' : 'New here? Create an account'}
            </a>
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center justify-center gap-2 rounded-full bg-[#E31E24] px-6 py-3 text-sm font-semibold text-white transition-transform duration-150 hover:scale-[1.03] disabled:opacity-60"
            >
              {busy ? <Loader2 aria-hidden className="h-4 w-4 animate-spin" /> : isSignup ? <UserPlus aria-hidden className="h-4 w-4" /> : <LogIn aria-hidden className="h-4 w-4" />}
              {isSignup ? 'Create account' : 'Log in'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
