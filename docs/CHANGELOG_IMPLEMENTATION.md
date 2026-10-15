# Changelog: live monitoring dashboard + integration (2026-10-15)

Scope:
* A new **Live monitoring** page (`#/monitor`) connected to the existing simulator → ingestion → data-quality →
  windows/features → Isolation Forest + XGBoost pipeline.
* One missing integration endpoint.
* Tests and documentation.

Not changed: the synthetic generator, the models (no retraining, no new comparisons), existing pages, styling,
database, and the Node live fleet. Baseline before changes: see `docs/IMPLEMENTATION_AUDIT.md`.

## Backend (Python, `havells_monitor/backend/`)

| File | Change | Why | Impact on existing behaviour |
|---|---|---|---|
| `ingestion_api.py` | **New** `GET /api/v1/monitor/{motor_id}` with cursors `since_reading`, `since_window`, `since_prediction`, `since_event`. Returns only new streamed readings, 0.5 s edge windows, 1 s model results, stored events, current alerts, simulator status, raw waveform tail, model status, units, and next cursors. Unknown motor → 404; negative `since_event` → 422. | The dashboard needs one bounded, incremental feed. The existing `/latest` returns a single point and `/live` resends up to 1,200 readings every call. | Additive; no existing route changed. Ground truth is deliberately **not** included in this operator feed. |
| `event_service.py` | `LiveState.since()`: incremental slice of the in-memory readings and windows, bounded. | Backs the cursor feed without new storage. | Additive. |
| `pipeline_service.py` | The compact prediction record (in-memory history and the SSE `/api/v1/predictions/stream` payload) now also carries: data-quality label and first 4 flags, operating phase and mode, anomaly and classifier `reason`, uncertainty reasons, top-3 explanatory features. | The dashboard shows *why* a window was blocked, uncertain or classified. These fields existed in the full result and were dropped from the compact one. | Additive fields only; existing consumers are unaffected. |

## Frontend (`website/`)

| File | Change | Why | Impact |
|---|---|---|---|
| `src/components/MonitorPage.tsx` | **New** page. See "Monitoring page contents" below. | Requirement: live monitoring page. | New route only. |
| `src/components/LiveChart.tsx` | **New** rolling time-axis SVG chart: multi-series, gaps for missing samples, optional threshold line, auto-range. Same look as `TrendChart` / `Scope`. | No existing chart supported a time axis with missing data. | None. |
| `src/lib/monitor.ts` | **New** `useMonitorFeed` hook. See "Feed hook behaviour" below. | Keeps the network and state logic out of the page; testable. | None. |
| `src/lib/monitor.test.ts` | **New** `node:test` unit tests for buffer merging: duplicates, stale replies, 120 s bound, cap. | Test frontend data handling. | None. |
| `src/hooks/useRoute.ts` | Added `{ path: '/monitor', label: 'Monitoring' }` after "Live data". | Register the page. | The navbar and the previous/next links now include "Monitoring". The "Live data" → "Database" neighbours become "Live data" → "Monitoring" → "Database". |
| `src/App.tsx` | Maps `/monitor` to `MonitorPage`. | Register the page. | None for other routes. |
| `package.json` | `test` script also runs `src/lib/monitor.test.ts`. | Include the new frontend tests in `npm test`. | `npm test` runs 15 tests instead of 12. |

### Monitoring page contents

* Status bar: connection state, "Simulation, not real device data" badge, motor selector, simulator state, and last
  update time.
* Overall state, built only from backend outputs, with the deterministic Loop 1 stop kept separate from ML results.
  The states are: normal, warning, anomalous, fault, and idle/stopped.
* Start, Pause/Resume, Stop, Reset and scenario controls. Each is enabled only when the backend supports it in the
  current state.
* 8 KPI cards.
* 6 rolling charts covering 120 s: speed, current, temperature, voltage, vibration per axis, and IF score against
  its threshold.
* Two raw waveform tails: vibration X/Y/Z and phase current.
* Alerts, data-quality warnings, a chronological event log, and model versions.

### Feed hook behaviour

* Polls the cursor feed every 1 s, sequentially and with no overlapping requests.
* Merges replies into bounded buffers: 120 s and an item cap, de-duplicated by timestamp or id.
* On failure it backs off exponentially up to 10 s, shows "reconnecting", and keeps the last data on screen.
* It resets the buffers when the simulator session changes.
* It exposes only the backend-supported controls.
* It retries loading the scenario list until the backend is up.

## Tests and docs

| File | Change |
|---|---|
| `tests/test_monitor_dashboard.py` | **New**, 6 tests. See "New tests" below. |
| `docs/IMPLEMENTATION_AUDIT.md` | **New**: audit of existing, partial, missing and untested components, with evidence. |
| `docs/CHANGELOG_IMPLEMENTATION.md` | **New**: this file. |
| `README.md` | Added "Run the live monitoring dashboard": setup, three start commands, dashboard URL, controls, scenario curl examples, test commands. The design content is unchanged. |

### New tests

1. Feed schema, units, strictly increasing timestamps, and no ground truth in the feed. Cursors return only newer
   items.
2. Motors are isolated. An unknown motor gives 404, an invalid cursor gives 422, and a malformed cursor doesn't
   break the feed.
3. An injected accelerometer disconnect gives `invalid` data quality. Both models report `not_run` with a "FAILED"
   reason, and `sensor_disconnect` flags are reported.
4. Controls end to end:
   * reset is rejected (409) when nothing is tripped;
   * start works;
   * the `jar_jam` scenario produces a deterministic trip and a `simulated_trip` event;
   * reset, pause/resume and stop work;
   * the other motor is untouched.
5. The pipeline runs with TSFM unavailable.
6. Frontend/backend contract: every field of the TypeScript `MonitorReply` and `Prediction` interfaces exists in the
   real backend reply. The fields are parsed from `website/src/lib/monitor.ts`.

## Test results after the changes (actually executed)

| Check | Result |
|---|---|
| `.venv\Scripts\python -m pytest tests` | **111 passed** (105 existing + 6 new) in 11 min 55 s, `runs/logs/final_pytest.log` |
| `.venv\Scripts\python -m pytest tests/test_monitor_dashboard.py` | 6 passed |
| `.venv\Scripts\python -m pytest database/test_database.py` | 11 passed (run during the audit; this code was not changed) |
| `cd website && npm test` | **15 passed** (12 existing + 3 new) |
| `npx tsc -p tsconfig.json --noEmit` / `npx tsc -p tsconfig.server.json --noEmit` | no errors |
| `npm run build` | built successfully |

### Browser checks (manual, against the running stack)

* `#/monitor` goes live, and a second poll returns only new items.
* Running "jar jam" from the page shows a protective stop (stall/jam) labelled as the deterministic rule. Reset is
  enabled only while tripped; Run is disabled.
* Stop → stopped, and Start → a new session with fresh buffers.
* With the backend stopped, the page shows "connection lost, retrying" and keeps its data. After a restart it
  recovered in about 32 s without a page reload.
* At 375 px width there is no horizontal overflow.
* Existing pages (Home, Simulator, Live data, Database, Safety) still render. The Simulator page is still live, and
  the Live-data fleet still shows 4 motors.
* Production mode: `:8787/api/v1/monitor/MOTOR_001` goes through the Node pass-through.

## Known limitations introduced or left open

* Polling every 1 s rather than push. SSE exists for predictions only, while the dashboard also needs readings,
  windows and events; a 1 s poll with cursors was the simplest reliable option through both proxies.
* Raw waveform and controls require the in-process simulator. If the simulator runs as a separate process
  (`--no-simulator`), the feed still shows readings and predictions, but there's no waveform tail and the controls
  return 409.
* There are no automated visual or UI tests. The frontend is covered by unit tests, typecheck, build, the contract
  test, and manual browser checks.
