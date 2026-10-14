import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, Database, FolderOpen, HardDrive, RefreshCw, Table2, Terminal, X } from 'lucide-react';
import { api, ApiError, faultName, fmtUnix, type DbEvent, type DbEventDetail, type DbInfo, type DbName } from '../lib/api';
import { hashParams } from '../hooks/useRoute';
import { Section, SectionHeader } from './ui';

const SEV_COLOR: Record<string, string> = { info: '#15803D', warning: '#7A5500', critical: '#9A3412', emergency: '#B3171C' };
const SEV_BG: Record<string, string> = { info: '#22C55E', warning: '#F2A900', critical: '#F97316', emergency: '#E31E24' };
const DB_LABEL: Record<DbName, { title: string; file: string; note: string }> = {
  live: { title: 'Live fault database', file: 'data/mixer/live.db', note: 'Written right now by the live fleet. Only fault events and the windows around them.' },
  recorded: { title: 'Recorded dataset', file: 'data/mixer/mixer.db', note: 'From the model branch (synthetic_v1). Opened read-only; tracked in git.' },
};

const fmtBytes = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(0)} kB`);

function setQuery(params: Record<string, string | null>) {
  const q = hashParams();
  for (const [k, v] of Object.entries(params)) (v === null ? q.delete(k) : q.set(k, v));
  const s = q.toString();
  history.replaceState(null, '', `#/database${s ? `?${s}` : ''}`);
}

function Cell({ v }: { v: unknown }) {
  if (v === null || v === undefined) return <span className="opacity-35">NULL</span>;
  const s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(4)) : String(v);
  return <span title={s.length > 60 ? s : undefined}>{s.length > 60 ? `${s.slice(0, 60)}…` : s}</span>;
}

function TableBrowser({ db, table, onClose }: { db: DbName; table: string; onClose: () => void }) {
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; rows: Record<string, unknown>[] } | null>(null);
  const limit = 25;
  useEffect(() => setOffset(0), [db, table]);
  useEffect(() => {
    api<{ total: number; rows: Record<string, unknown>[] }>(`/db/${db}/tables/${table}?limit=${limit}&offset=${offset}`)
      .then(setData)
      .catch(() => setData({ total: 0, rows: [] }));
  }, [db, table, offset]);
  const cols = data?.rows[0] ? Object.keys(data.rows[0]) : [];
  return (
    <div className="rounded-3xl border border-black/10 bg-white p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h3 className="flex items-center gap-2 font-mono text-sm font-semibold">
          <Table2 aria-hidden className="h-4 w-4 text-[#B3171C]" /> {table}
        </h3>
        <span className="text-xs opacity-60">{data ? `${data.total.toLocaleString('en-IN')} rows · newest first` : 'loading…'}</span>
        <div className="ml-auto flex items-center gap-1">
          <button type="button" aria-label="Previous page" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - limit))} className="grid h-8 w-8 place-items-center rounded-full hover:bg-black/5 disabled:opacity-30">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="font-mono text-xs">
            {offset + 1}–{Math.min(offset + limit, data?.total ?? 0)}
          </span>
          <button type="button" aria-label="Next page" disabled={!data || offset + limit >= data.total} onClick={() => setOffset(o => o + limit)} className="grid h-8 w-8 place-items-center rounded-full hover:bg-black/5 disabled:opacity-30">
            <ChevronRight className="h-4 w-4" />
          </button>
          <button type="button" aria-label="Close table" onClick={onClose} className="grid h-8 w-8 place-items-center rounded-full hover:bg-black/5">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
      <div className="scroll-x">
        <table className="w-full min-w-max text-left font-mono text-[11px]">
          <thead>
            <tr className="border-b border-black/10">
              {cols.map(c => (
                <th key={c} scope="col" className="whitespace-nowrap px-2 py-2 font-semibold">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data?.rows.map((r, i) => (
              <tr key={i} className="border-b border-black/5">
                {cols.map(c => (
                  <td key={c} className="whitespace-nowrap px-2 py-1.5">
                    <Cell v={r[c]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {data && data.rows.length === 0 && <p className="py-4 text-sm opacity-60">Empty table.</p>}
      </div>
    </div>
  );
}

function EventDetail({ db, id, onClose }: { db: DbName; id: number; onClose: () => void }) {
  const [d, setD] = useState<DbEventDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setD(null);
    api<DbEventDetail>(`/db/${db}/events/${id}`)
      .then(setD)
      .catch(e => setError(e instanceof ApiError ? e.message : 'Could not load event'));
  }, [db, id]);
  if (error) return <p className="rounded-xl bg-[#E31E24]/10 p-4 text-sm text-[#B3171C]">{error}</p>;
  if (!d) return <p className="p-4 text-sm opacity-60">Loading event #{id}…</p>;
  const e = d.event;
  const t0 = d.windows[0]?.ts ?? e.ts;
  const details = e.details ? (JSON.parse(e.details) as Record<string, unknown>) : null;

  return (
    <div className="rounded-3xl border-2 bg-white p-4 sm:p-6" style={{ borderColor: SEV_BG[e.severity] }}>
      <div className="flex flex-wrap items-start gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider" style={{ color: SEV_COLOR[e.severity] }}>
            Event #{e.event_id} · {e.severity} · loop {String(e.loop)}
          </p>
          <h3 className="mt-1 text-xl font-semibold">
            {e.device_id}: {e.kind.replace('_', ' ')}
            {e.rule ? ` · ${e.rule}` : ''}
          </h3>
          <p className="text-sm opacity-60">
            {fmtUnix(e.ts)}
            {e.motor_stopped ? ' · motor stopped by Loop 1' : ''}
            {d.recording !== e.event_id && ` · windows stored under recording #${d.recording}`}
          </p>
        </div>
        <button type="button" aria-label="Close event" onClick={onClose} className="ml-auto grid h-9 w-9 place-items-center rounded-full hover:bg-black/5">
          <X className="h-5 w-5" />
        </button>
      </div>

      {details && (
        <div className="mt-4 flex flex-wrap gap-2 font-mono text-[11px]">
          {Object.entries(details)
            .filter(([, v]) => typeof v !== 'object')
            .map(([k, v]) => (
              <span key={k} className="rounded-full bg-black/[0.05] px-2.5 py-1">
                {k}: {String(v)}
              </span>
            ))}
        </div>
      )}

      <div className="mt-5 grid gap-4 lg:grid-cols-3">
        <div className="rounded-2xl bg-[#F6F4EF] p-4 text-sm">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider opacity-60">Diagnosis</p>
          {d.diagnoses.length ? d.diagnoses.map((g, i) => <p key={i}>{faultName(g.fault_code)} · {Math.round(g.confidence * 100)}% <span className="opacity-50">({g.model_name})</span></p>) : <p className="opacity-50">none</p>}
          <p className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wider opacity-60">Root causes</p>
          {d.rootCauses.length ? (
            <ol className="list-inside list-decimal">
              {d.rootCauses.map(r => (
                <li key={r.rank}>
                  {r.label} · {Math.round(r.probability * 100)}%
                </li>
              ))}
            </ol>
          ) : (
            <p className="opacity-50">none</p>
          )}
        </div>
        <div className="rounded-2xl bg-[#F6F4EF] p-4 text-sm">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider opacity-60">Notifications</p>
          {d.notifications.length ? (
            d.notifications.map((n, i) => (
              <p key={i} className="mb-2">
                <span className="font-semibold">{n.audience}</span> <span className="opacity-50">({n.channel})</span>: {n.message}
              </p>
            ))
          ) : (
            <p className="opacity-50">none</p>
          )}
        </div>
        <div className="rounded-2xl bg-[#F6F4EF] p-4 text-sm">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider opacity-60">Audit log (append-only)</p>
          {d.audit.map(a => (
            <p key={a.audit_id} className="font-mono text-[11px]">
              {a.actor} · {a.action}
            </p>
          ))}
        </div>
      </div>

      <p className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider opacity-60">
        Stored feature windows ({d.windows.length}) · the seconds before the fault came from the in-memory buffer
      </p>
      <div className="scroll-x rounded-2xl border border-black/10">
        <table className="w-full min-w-[760px] text-left font-mono text-[11px]">
          <thead className="bg-black/[0.04]">
            <tr>
              {['t (s)', 'phase', 'quality', 'truth label', 'rpm / target', 'current A', 'peak A', 'winding °C', 'vib g', '1× g', 'HF g'].map(h => (
                <th key={h} scope="col" className="whitespace-nowrap px-2 py-2 font-semibold">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {d.windows.map(w => {
              const f = w.features;
              const atEvent = Math.abs(w.ts - e.ts) < 0.13;
              return (
                <tr key={w.window_id} className={`border-t border-black/5 ${atEvent ? 'bg-[#E31E24]/10 font-semibold' : w.operating_phase === 'tripped' ? 'bg-[#E31E24]/[0.04]' : ''}`}>
                  <td className="px-2 py-1">{(w.ts - t0).toFixed(2)}</td>
                  <td className="px-2 py-1">{w.operating_phase}</td>
                  <td className={`px-2 py-1 ${w.quality_label !== 'valid' ? 'text-[#B3171C]' : ''}`}>{w.quality_label}</td>
                  <td className="px-2 py-1">{w.truth ? `${w.truth.fault_code} (${w.truth.severity})` : <span className="opacity-40">healthy</span>}</td>
                  <td className="px-2 py-1">
                    {Math.round(f.rpm_mean ?? 0)} / {Math.round(f.target_rpm_mean ?? 0)}
                  </td>
                  <td className="px-2 py-1">{f.i_rms_mean_a?.toFixed(2)}</td>
                  <td className="px-2 py-1">{f.i_rms_max_a?.toFixed(2)}</td>
                  <td className="px-2 py-1">{f.winding_temp_c?.toFixed(1)}</td>
                  <td className="px-2 py-1">{f.vib_overall_rms_g?.toFixed(3)}</td>
                  <td className="px-2 py-1">{f.vib_1x_g?.toFixed(3)}</td>
                  <td className="px-2 py-1">{f.vib_hf_residual_g?.toFixed(3)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {d.windows.length === 0 && <p className="p-4 text-sm opacity-60">No windows stored for this event.</p>}
      </div>
      <p className="mt-2 text-[11px] opacity-50">Highlighted row: the window where the event fired. Each window has 40+ stored features; open the feature_values table for all of them.</p>
    </div>
  );
}

export default function DatabasePage() {
  const [db, setDb] = useState<DbName>(() => (hashParams().get('db') === 'recorded' ? 'recorded' : 'live'));
  const [eventId, setEventId] = useState<number | null>(() => Number(hashParams().get('event')) || null);
  const [table, setTable] = useState<string | null>(() => hashParams().get('table'));
  const [info, setInfo] = useState<DbInfo | null>(null);
  const [events, setEvents] = useState<DbEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(() => {
    api<DbInfo>(`/db/${db}/info`)
      .then(i => {
        setInfo(i);
        setError(null);
      })
      .catch(e => setError(e instanceof ApiError ? e.message : 'Could not open database'));
    api<{ events: DbEvent[] }>(`/db/${db}/events?limit=60`)
      .then(r => setEvents(r.events))
      .catch(() => setEvents([]));
  }, [db]);

  useEffect(() => {
    load();
    if (db !== 'live') return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [db, load]);

  useEffect(() => setQuery({ db, event: eventId ? String(eventId) : null, table }), [db, eventId, table]);

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(text);
    setTimeout(() => setCopied(null), 1500);
  };

  const meta = DB_LABEL[db];
  const commands = [
    `sqlite3 ${meta.file}`,
    `sqlite3 ${meta.file} "SELECT event_id, device_id, kind, severity, rule FROM events ORDER BY event_id DESC LIMIT 10;"`,
    `.venv/bin/python -c "from database import db; c = db.connect('${meta.file}'); print(c.execute('select count(*) from labelled_windows').fetchone()[0])"`,
  ];

  return (
    <Section id="database" tone="light" labelledBy="db-title">
      <SectionHeader
        id="db-title"
        eyebrow="Database"
        title={<>Everything that<br />was worth storing</>}
        intro="Two SQLite files with the same schema (database/schema.sql): the live fault database the fleet writes to right now, and the recorded dataset. Healthy running is never stored, only fault events and the windows around them."
      />

      <div role="tablist" aria-label="Database" className="mb-6 inline-grid grid-cols-2 gap-1 rounded-2xl bg-black/[0.06] p-1">
        {(['live', 'recorded'] as const).map(n => (
          <button
            key={n}
            type="button"
            role="tab"
            aria-selected={db === n}
            onClick={() => {
              setDb(n);
              setEventId(null);
              setTable(null);
            }}
            className={`flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold ${db === n ? 'bg-white shadow-sm' : 'text-black/60 hover:text-black'}`}
          >
            {n === 'live' ? <HardDrive aria-hidden className="h-4 w-4" /> : <Database aria-hidden className="h-4 w-4" />} {DB_LABEL[n].title}
          </button>
        ))}
      </div>

      {error && <p className="mb-6 rounded-xl bg-[#E31E24]/10 px-4 py-3 text-sm text-[#B3171C]">{error}</p>}

      <div className="grid gap-4 lg:grid-cols-[1fr,1.2fr]">
        <div className="rounded-3xl border border-black/10 bg-white p-5">
          <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#B3171C]">
            <FolderOpen aria-hidden className="h-4 w-4" /> Where it is
          </p>
          <p className="mt-2 break-all font-mono text-sm font-semibold">{meta.file}</p>
          <p className="mt-1 break-all font-mono text-[11px] opacity-50">{info?.path}</p>
          <p className="mt-3 text-sm opacity-75">{meta.note}</p>
          <p className="mt-3 text-sm">
            Size <strong>{info ? fmtBytes(info.sizeBytes) : '…'}</strong>
            {db === 'live' && <span className="opacity-60"> · refreshes every 3 s</span>}
          </p>
          <p className="mt-4 text-xs opacity-70">
            Open it outside the website with <strong>DB Browser for SQLite</strong> (free) or from the repo root:
          </p>
          <ul className="mt-2 flex flex-col gap-1.5">
            {commands.map(c => (
              <li key={c} className="flex items-start gap-2 rounded-xl bg-[#111] px-3 py-2 font-mono text-[11px] text-[#F6F4EF]">
                <Terminal aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" />
                <span className="min-w-0 flex-1 break-all">{c}</span>
                <button type="button" aria-label="Copy command" onClick={() => copy(c)} className="shrink-0 opacity-60 hover:opacity-100">
                  {copied === c ? '✓' : <Copy className="h-3.5 w-3.5" />}
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-3xl border border-black/10 bg-white p-5">
          <div className="flex items-center justify-between">
            <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#B3171C]">
              <Table2 aria-hidden className="h-4 w-4" /> Tables
            </p>
            <button type="button" onClick={load} aria-label="Refresh" className="grid h-8 w-8 place-items-center rounded-full hover:bg-black/5">
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {info?.tables.map(t => (
              <button
                key={t.name}
                type="button"
                onClick={() => setTable(t.name)}
                aria-pressed={table === t.name}
                className={`flex items-baseline justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs ${table === t.name ? 'border-[#E31E24] bg-[#E31E24]/10' : 'border-black/10 hover:border-black/30'} ${t.rows ? '' : 'opacity-45'}`}
              >
                <span className="truncate font-mono">{t.name}</span>
                <span className="font-mono font-semibold">{t.rows.toLocaleString('en-IN')}</span>
              </button>
            ))}
          </div>
          {info && info.views.length > 0 && <p className="mt-3 text-[11px] opacity-60">Views: {info.views.join(', ')} (training rows: every stored window with exactly one fault label)</p>}
        </div>
      </div>

      {table && (
        <div className="mt-6">
          <TableBrowser db={db} table={table} onClose={() => setTable(null)} />
        </div>
      )}

      {eventId !== null && (
        <div className="mt-6">
          <EventDetail db={db} id={eventId} onClose={() => setEventId(null)} />
        </div>
      )}

      <div className="mt-6 rounded-3xl border border-black/10 bg-white p-5">
        <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-[#B3171C]">Fault events {db === 'live' && '(newest first, live)'}</p>
        {events.length === 0 ? (
          <p className="text-sm opacity-60">
            {db === 'live'
              ? 'No fault events yet. Go to Live data and inject a fault, or wait for a random one.'
              : 'The recorded dataset stores seeded-fault runs (see the runs, labels and feature_windows tables) rather than live events.'}
          </p>
        ) : (
          <div className="scroll-x">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="text-xs uppercase tracking-wider opacity-60">
                <tr>
                  {['#', 'Time', 'Motor', 'Loop · kind', 'Severity', 'Rule / diagnosis', 'Stored windows'].map(h => (
                    <th key={h} scope="col" className="px-2 py-2 font-semibold">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {events.map(e => (
                  <tr
                    key={e.event_id}
                    onClick={() => setEventId(e.event_id)}
                    className={`cursor-pointer border-t border-black/5 hover:bg-black/[0.03] ${eventId === e.event_id ? 'bg-[#E31E24]/[0.06]' : ''}`}
                  >
                    <td className="px-2 py-2 font-mono text-xs">
                      <button type="button" className="underline-offset-2 hover:underline" onClick={() => setEventId(e.event_id)}>
                        #{e.event_id}
                      </button>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 font-mono text-xs">{fmtUnix(e.ts)}</td>
                    <td className="px-2 py-2 font-semibold">{e.device_id}</td>
                    <td className="px-2 py-2">
                      {e.loop} · {e.kind.replace('_', ' ')}
                    </td>
                    <td className="px-2 py-2">
                      <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: `${SEV_BG[e.severity]}26`, color: SEV_COLOR[e.severity] }}>
                        {e.severity}
                      </span>
                    </td>
                    <td className="px-2 py-2">
                      {e.rule ?? ''}
                      {e.rule && e.diagnosis ? ' · ' : ''}
                      {e.diagnosis ? faultName(e.diagnosis) : ''}
                    </td>
                    <td className="px-2 py-2 font-mono text-xs">{e.windows ? e.windows : e.recording && e.recording !== e.event_id ? `in #${e.recording}` : '0'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Section>
  );
}
