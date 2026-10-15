# Step-by-step commands

Every command for this project, in the order you need them. Run them from the **repository root**
(the folder with `README.md`, `website/`, `database/`, `data/`) unless a step says `cd website`.
The folder name contains a space, so always quote the path:

```bash
cd "/Users/ayushbhandari/Havells /Havells"
```

---

## 1. One-time setup

### 1.1 Tools you need

| Tool | Check | Needed for |
|---|---|---|
| Node.js **23.6 or newer** | `node --version` | Website + API (runs TypeScript directly, uses built-in `node:sqlite`) |
| Python 3.11+ | `python3 --version` | Monitoring backend, ML models, database scripts |
| sqlite3 CLI | `sqlite3 --version` | Looking inside the databases (preinstalled on macOS) |
| Homebrew `libomp` (macOS) | `brew list libomp` | XGBoost + LightGBM: `brew install libomp` |

### 1.2 Website dependencies

```bash
cd website
npm install
cp server/.env.example server/.env     # only if server/.env does not exist yet
cd ..
```

### 1.3 Python environment

```bash
brew install libomp                                  # macOS only, once (XGBoost / LightGBM need it)
python3 -m venv .venv
.venv/bin/pip install -e ".[test]"                   # havells_monitor + pipeline + Isolation Forest / XGBoost / LightGBM
.venv/bin/pip install torch                          # optional: TSFM challenger + CNN model comparison
```

### 1.4 Train the ML models (once, ~5 min)

The trained models live in `artifacts/models/`, which is git-ignored, so every new checkout needs them built once.
The raw recordings (`datasets/synthetic_v2/sensor_samples/`) are git-ignored too, so the first step regenerates
them. The generator is deterministic, so the committed `synthetic_v2` CSV/JSON files come out unchanged.

```bash
.venv/bin/python -m havells_monitor.synthetic_data.dataset_generator --config config/dataset.yaml   # ~2 min: raw recordings
.venv/bin/python -m havells_monitor.pipeline.build_dataset                                         # ~1-2 min: 32,768 feature windows
.venv/bin/python -m havells_monitor.ml.train                                                       # ~2 min: Isolation Forest + XGBoost
cat artifacts/models/registry.json                                                                 # versions now in use
```

Expected: `XGB test: macro-F1 ≈ 0.88`, `IF test: FPR ≈ 0.012`. The report is written to `reports/ml/training_report.json`.

Optional TSFM comparison (CC BY-NC 4.0 checkpoints, download only, never commit):

```bash
curl -L https://github.com/minseokChae1811/TSFM/raw/main/tsfm_ms_traced.pt -o third_party/tsfm/tsfm_ms_traced.pt
curl -L https://github.com/minseokChae1811/TSFM/raw/main/tsfm_ss_traced.pt -o third_party/tsfm/tsfm_ss_traced.pt
.venv/bin/python -m havells_monitor.pretrained.experiment
```

### 1.5 Gemini API key (Agent Ops)

Add your key to `website/server/.env`, or paste it later on the dashboard (**Agent Ops → API key & models**):

```bash
GEMINI_API_KEY=AIza...
# optional overrides
GEMINI_MODEL=gemini-3.5-flash                 # fast tier: diagnostic, recommendation
GEMINI_REASONING_MODEL=gemini-3.1-pro-preview # reasoning tier: planner, root cause, fleet analyst
GEMINI_FALLBACK_MODELS=gemini-3.5-flash,gemini-2.5-flash   # tried when a model is retired / out of quota / busy
```

Without a key every Gemini agent uses its rule-based answer, so everything still runs.

---

## 2. Run everything

**One command (recommended):** starts the Python monitoring backend, the API server and the website together, with
prefixed logs. `Ctrl+C` stops all three.

```bash
cd website
npm run dev:all
```

If you see `[vite] http proxy error: /api/... ECONNREFUSED`, the website is running without the API server: use
`npm run dev:all`, or start the API in its own terminal (`npm run server`).

**Or three terminals:**

**Terminal 1: Python monitoring backend** (2 simulated motors → data pipeline → Isolation Forest + XGBoost)

```bash
.venv/bin/python -m havells_monitor.backend          # http://127.0.0.1:8020 (writes data/monitor.db)
```

Wait for `in-process simulators started: ['MOTOR_001', 'MOTOR_002']`. The website works without this terminal, but
the Monitoring page, the live Simulator and the ML-model agent need it.

**Terminal 2: API server** (accounts, alerts, live fleet, databases, call agent, Agent Ops)

```bash
cd website
npm run server          # http://localhost:8787 (auto-restarts when server files change)
```

The first log line tells you the call mode: `calls: LIVE (ElevenLabs + Twilio)` or `calls: DRY-RUN`.
The second says `Live fleet generating data · fault-only storage in …/data/mixer/live.db`.

**Terminal 3: website**

```bashh
cd website
npm run dev             # http://localhost:5173
```

Open http://localhost:5173.

| Page | URL |
|---|---|
| Home | http://localhost:5173/#/ |
| **Agent Ops**: run and review investigations (service login) | http://localhost:5173/#/ops |
| **Orchestration**: manage agents, models, key, automation (service login) | http://localhost:5173/#/agents |
| Live data (live fleet + recorded runs) | http://localhost:5173/#/live |
| Monitoring (Python backend, ML models) | http://localhost:5173/#/monitor |
| Database browser | http://localhost:5173/#/database |
| Simulator | http://localhost:5173/#/simulator |
| Log in / Sign up | http://localhost:5173/#/login · http://localhost:5173/#/signup |
| Customer dashboard | http://localhost:5173/#/customer |
| Service dashboard | http://localhost:5173/#/service |

### Stop the servers

Press `Ctrl+C` in each terminal, or from anywhere:

```bash
pkill -f "server/index.ts"; pkill -f vite; pkill -f havells_monitor.backend
```

### Production mode (one process serves site + API on :8787)

```bash
cd website
npm run build
npm start               # http://localhost:8787 (also forwards /api/v1 to the Python backend)
```

---

## 3. Accounts

### Demo accounts

```bash
cd website
npm run seed
```

| Role | Email | Password |
|---|---|---|
| Customer | `customer@demo.local` | `demo-pass-123` |
| Service team | `service@demo.local` | `demo-pass-123` |

The demo customer has phone calls **off**.

### Service-team sign-up

Service accounts need an invite code. Set it in `website/server/.env`, then restart the server:

```bash
SERVICE_SIGNUP_CODE=your-secret-code
```

### Reset all accounts and alerts

```bash
pkill -f "server/index.ts"
rm -f website/server/data/havells.db*
cd website && npm run seed && npm run server
```

---

## 4. Agent Ops (LangGraph agents on Gemini)

Log in as `service@demo.local`, then open http://localhost:5173/#/ops.

**Agent Ops** (http://localhost:5173/#/ops) is where you *operate* runs:

| Tab | What you do there |
|---|---|
| Runs | Pick a run. You see the orchestrator's reasoning, then the **agent dependency graph** (click an agent for its reasoning and output), then the **causal dependency graph**. When a run needs review, a panel lets you approve, edit or reject the ticket. |
| Start a workflow | **Fault investigation** on a live-fleet event or a **monitoring-backend event**, or a **Fleet review** for a time period. |

**Orchestration** (http://localhost:5173/#/agents) is where you *manage* the agents:

| Section | What you do there |
|---|---|
| Orchestration blueprint | The full agent graph for each workflow and the dependencies that always hold. Click an agent to manage it. |
| All agents | Switch optional agents on or off (trend, fleet similarity, ML model; the safety chain is locked), set each Gemini agent's model, and see per-agent runs, ok/fallback/error counts and average time. |
| Agent panel | What the agent does, when it runs, what it waits for, its guardrail, and its last 12 results with links to the runs. |
| Automation | Auto-investigate on/off, which events trigger it (reflex stop, critical, sensor fault), and the per-motor cooldown. |
| Gemini key & default models | Save and verify the key; set the fast and reasoning tier models. |

The same thing from the terminal (you need a logged-in cookie first):

```bash
curl -c /tmp/ck -H "Content-Type: application/json" \
  -d '{"email":"service@demo.local","password":"demo-pass-123"}' http://localhost:8787/api/auth/login

curl -b /tmp/ck http://localhost:8787/api/agents/overview            # agents, settings, run stats
curl -b /tmp/ck http://localhost:8787/api/agents/events              # live-fleet events to investigate
curl -b /tmp/ck http://localhost:8787/api/agents/monitor/events      # monitoring-backend events

# investigate a live-fleet event / a monitoring-backend event / review the fleet
curl -b /tmp/ck -H "Content-Type: application/json" -d '{"workflow":"fault_investigation","eventId":561}' http://localhost:8787/api/agents/runs
curl -b /tmp/ck -H "Content-Type: application/json" -d '{"workflow":"fault_investigation","source":"monitor","motorId":"MOTOR_001","monitorEventId":28}' http://localhost:8787/api/agents/runs
curl -b /tmp/ck -H "Content-Type: application/json" -d '{"workflow":"fleet_review","hours":24}' http://localhost:8787/api/agents/runs

curl -b /tmp/ck http://localhost:8787/api/agents/runs/1             # run + every agent step
curl -b /tmp/ck http://localhost:8787/api/agents/orchestration       # blueprint, per-agent stats, settings
curl -b /tmp/ck -X PUT -H "Content-Type: application/json" \
  -d '{"agentEnabled":{"trend":false},"autoTriggers":["reflex_stop","critical"],"autoCooldownS":120}' \
  http://localhost:8787/api/agents/settings                          # switch agents / automation rules
curl -b /tmp/ck -H "Content-Type: application/json" \
  -d '{"decision":"approve","confirmedFault":"jar_jam","notes":"jar overfilled"}' http://localhost:8787/api/agents/runs/1/review
curl -b /tmp/ck -X POST http://localhost:8787/api/agents/runs/1/cancel
```

`decision` is `approve`, `edit` (with `urgency` and/or `notes`) or `reject`. Approving writes the ticket status, a
review and a `service_confirmed` training label into `data/mixer/live.db`. Agent state lives in memory: a run that is
running or waiting for review when the server restarts is marked *interrupted* and must be started again.

---

## 5. Monitoring backend (ML models on live signals)

Needs terminal 1 from step 2. Watch it at http://localhost:5173/#/monitor.

Scenarios: `healthy`, `variable_load`, `overload`, `imbalance`, `overheating`, `jar_jam`,
`bearing_degradation`, `sensor_fault`, `heavy_load_restricted_cooling`, `imbalance_with_noise_burst`.

```bash
curl http://127.0.0.1:8020/api/v1/health                                   # ready = both models loaded
curl http://127.0.0.1:8020/api/v1/models/status                            # model versions in use

curl -X POST "http://127.0.0.1:8020/api/v1/simulator/scenario?motor_id=MOTOR_001" \
  -H "Content-Type: application/json" -d '{"scenario":"jar_jam"}'           # drive a fault
curl -X POST "http://127.0.0.1:8020/api/v1/simulator/reset?motor_id=MOTOR_001"   # after a protective stop

curl "http://127.0.0.1:8020/api/v1/motors/MOTOR_001/latest"                # reading + model result now
curl "http://127.0.0.1:8020/api/v1/motors/MOTOR_001/events?limit=10"       # trips, alerts, quality faults
curl "http://127.0.0.1:8020/api/v1/motors/MOTOR_001/history?limit=5"       # stored predictions
```

To investigate it: Agent Ops → Start a workflow → **Monitoring backend events** → Investigate.

Other modes:

```bash
.venv/bin/python -m havells_monitor.backend --no-simulator                 # backend only
.venv/bin/python -m havells_monitor.synthetic_data.realtime_simulator      # simulator as a separate "device"
.venv/bin/python -m havells_monitor.ml.verify_live --minutes 15            # live accuracy check → reports/ml/live_verification.json
```

---

## 6. Live data generation (the live fleet)

The live fleet **starts automatically with the API server** (step 2). Four virtual motors
(`LIVE_001` … `LIVE_004`) produce a feature window every 0.25 s. Most runs are healthy; about one in
four develops a fault (bearing wear, blocked ventilation, imbalance, overload, jar jam, sensor fault).
Crashes (Loop 1 trips) stop the motor until a manual restart.

**Watch it:** http://localhost:5173/#/live → *Live fleet (generated now)*.

### Control it from the terminal

```bash
# inject a fault: jar_jam | blocked_ventilation | imbalance | overload | bearing_wear | sensor_fault
# severity: low | medium | high
curl -X POST http://localhost:8787/api/live/motors/LIVE_001/inject \
  -H "Content-Type: application/json" -d '{"fault":"jar_jam","severity":"high"}'

# manual restart after a crash
curl -X POST http://localhost:8787/api/live/motors/LIVE_001/restart

# random faults off / on
curl -X POST http://localhost:8787/api/live/auto -H "Content-Type: application/json" -d '{"on":false}'
curl -X POST http://localhost:8787/api/live/auto -H "Content-Type: application/json" -d '{"on":true}'

# watch the raw live stream (Server-Sent Events, Ctrl+C to stop)
curl -N http://localhost:8787/api/live/stream
```

### Turn the generator off

```bash
cd website
LIVE_FLEET=off npm run server
```

### Start the live database from zero

```bash
pkill -f "server/index.ts"
rm -f data/mixer/live.db data/mixer/live.db-wal data/mixer/live.db-shm
cd website && npm run server
```

---

## 7. Databases

| File | What | Written by |
|---|---|---|
| `data/mixer/live.db` | **Live fault database**: only fault events and the seconds around them (git-ignored) | Live fleet (step 6) |
| `data/mixer/mixer.db` | Recorded dataset: 15 simulated motors, 349 fault runs, 22,290 windows (tracked in git) | `database/import_synthetic.py` |
| `data/mixer/waveforms/` | Raw 3.2 kHz waveforms (`.npz`) for the recorded runs | `database/import_synthetic.py --raw` |
| `website/server/data/havells.db` | Website accounts, incidents, call log, Agent Ops runs + settings (git-ignored) | API server |
| `data/monitor.db` | Monitoring backend: readings, windows, predictions, events (git-ignored) | Python backend (step 2) |

Both mixer databases use the same schema: `database/schema.sql`.

### See it in the browser

http://localhost:5173/#/database: switch between *Live fault database* and *Recorded dataset*; click
a table to browse it, or an event to see the stored windows, diagnosis, notifications and audit log.

You can also open the files in **DB Browser for SQLite** (free app): *Open Database* →
`data/mixer/live.db`.

### sqlite3 commands

```bash
sqlite3 data/mixer/live.db                     # interactive; .tables  .schema events  .quit
```

```bash
# latest fault events
sqlite3 -header -column data/mixer/live.db \
  "SELECT event_id, device_id, kind, severity, rule, motor_stopped FROM events ORDER BY event_id DESC LIMIT 10;"

# how many windows were stored per event
sqlite3 -header -column data/mixer/live.db \
  "SELECT event_id, COUNT(*) AS windows FROM feature_windows GROUP BY event_id ORDER BY event_id DESC LIMIT 10;"

# the stored windows of one event (key features)
sqlite3 -header -column data/mixer/live.db "
SELECT w.ts, w.operating_phase, w.quality_label,
  MAX(CASE WHEN v.name='rpm_mean' THEN round(v.value) END) AS rpm,
  MAX(CASE WHEN v.name='i_rms_max_a' THEN round(v.value,2) END) AS i_peak,
  MAX(CASE WHEN v.name='winding_temp_c' THEN round(v.value,1) END) AS temp
FROM feature_windows w JOIN feature_values v USING (window_id)
WHERE w.event_id = 1 GROUP BY w.window_id ORDER BY w.ts;"

# true fault labels stored (healthy is never a label)
sqlite3 -header -column data/mixer/live.db "SELECT fault_code, COUNT(*) FROM labels GROUP BY fault_code;"

# proof that nothing healthy is stored on its own (must print 0)
sqlite3 data/mixer/live.db "SELECT COUNT(*) FROM feature_windows WHERE event_id IS NULL AND run_id IS NULL;"

# notifications and audit trail
sqlite3 -header -column data/mixer/live.db "SELECT * FROM notifications ORDER BY notification_id DESC LIMIT 10;"
sqlite3 -header -column data/mixer/live.db "SELECT actor, action, target FROM audit_log ORDER BY audit_id DESC LIMIT 15;"

# recorded dataset: runs per fault
sqlite3 -header -column data/mixer/mixer.db "SELECT fault_code, COUNT(DISTINCT run_id) AS runs FROM labels GROUP BY fault_code;"

# export events to CSV
sqlite3 -header -csv data/mixer/live.db "SELECT * FROM events;" > live_events.csv
```

### From Python (model branch tools)

```bash
.venv/bin/python -c "
from database import db
c = db.connect('data/mixer/live.db')
print('events:', c.execute('select count(*) from events').fetchone()[0])
print('training rows:', c.execute('select count(*) from labelled_windows').fetchone()[0])
"
```

### Database API (server must be running)

```bash
curl http://localhost:8787/api/db/live/info                     # path, size, row counts
curl "http://localhost:8787/api/db/live/events?limit=10"        # fault events
curl http://localhost:8787/api/db/live/events/1                 # one event + stored windows
curl "http://localhost:8787/api/db/live/tables/labels?limit=5"  # any table, paged
# replace "live" with "recorded" for data/mixer/mixer.db
```

### Python database demo (writes a separate file, never the tracked dataset)

```bash
.venv/bin/python -m database.demo --db /tmp/demo.db
```

Without `--db` this writes into `data/mixer/mixer.db`, the tracked dataset. Always pass `--db`.

### Rebuild the recorded dataset (only if you have the synthetic_v1 folder)

```bash
.venv/bin/python -m database.import_synthetic data/synthetic_v1 --db data/mixer/mixer.db --raw
```

---

## 8. Recorded runs (dataset replay)

http://localhost:5173/#/live?tab=recorded: pick a fault, press Play.

```bash
curl http://localhost:8787/api/fleet/summary                         # counts per fault
curl "http://localhost:8787/api/fleet/runs?fault=jar_jam&severity=high"
curl -N "http://localhost:8787/api/fleet/runs/155/stream?speed=4"    # live replay (SSE)
curl "http://localhost:8787/api/fleet/runs/155/waveform?kind=fast"   # raw waveform envelope
curl http://localhost:8787/api/fleet/evaluation                      # agreement with ground truth
```

---

## 9. Tests and checks

```bash
# website: alert-policy unit tests, type checks, production build
cd website
npm test
npx tsc -p tsconfig.server.json
npx tsc -b
npm run build
cd ..

# Python: everything (~12 min, 122 tests; needs step 1.3, plus step 1.4 for the raw-recording test)
.venv/bin/python -m pytest tests database/test_database.py -p no:cacheprovider

# Python: quick subsets
.venv/bin/python -m pytest tests/test_monitor_dashboard.py tests/test_ml_module2.py -p no:cacheprovider
.venv/bin/python -m unittest database.test_database tests.test_dataset_loaders

# database integrity
sqlite3 data/mixer/mixer.db "PRAGMA integrity_check;"
sqlite3 data/mixer/live.db  "PRAGMA integrity_check;"
```

---

## 10. Model pipeline (Python)

```bash
# end-to-end demo on synthetic signals
.venv/bin/python "py files/main.py"

# model comparison on official datasets (download them first, see docs/MODEL_PIPELINE.md)
.venv/bin/python "py files/main.py" --dataset estogu --data-dir data/estogu --setup without_driver
```

---

## 11. Phone calls (ElevenLabs + Twilio)

Credentials live only in `website/server/.env` (never committed):

```bash
ELEVENLABS_API_KEY=sk_...                       # key with ElevenAgents read+write permission
ELEVENLABS_AGENT_ID=agent_8301m4xkbb2geg28kmcab4dfgyjf
ELEVENLABS_AGENT_PHONE_NUMBER_ID=phnum_...      # Twilio number imported into ElevenLabs
```

```bash
curl http://localhost:8787/api/health           # "callsConfigured": true means live calls
```

To receive a test call:

1. Twilio Console → Phone Numbers → **Verified Caller IDs**: add your mobile (trial accounts can only call verified numbers).
2. For an Indian number: Twilio Console → Voice → Settings → **Geo Permissions** → enable India.
3. Sign up as a customer with that mobile, keep "Call me" ticked, then press **Stop: jar jam** on the customer dashboard.

Run without calls (dry-run, calls only logged):

```bash
cd website
node server/index.ts            # starts without reading server/.env
```

The live fleet (step 6) is not linked to customer accounts and never places calls.

---

## 12. Connect a real device

1. Log in as a customer → dashboard → **Connect a real device** → *Generate device key* (shown once).
2. The device (or its Wi-Fi bridge) posts events:

```bash
curl -X POST http://localhost:8787/api/device/events \
  -H "Content-Type: application/json" -H "X-Device-Key: dk_..." \
  -d '{"kind":"stop","cause":"Stall / jam","evidence":"RPM < 30% and current > 1.5x for 150 ms"}'
# kind: info | warning | critical | stop
```

---

## 13. Git

Work happens on **`integrate-model`**; `main` only moves when that branch is finished (a PR on GitHub, or a
fast-forward).

```bash
git fetch origin
git switch integrate-model
git pull --rebase origin integrate-model    # bring in teammates' changes first
git add -A
git commit -m "Describe the change"
git push origin integrate-model             # then open a PR integrate-model → main on GitHub
```

Make `main` equal to `integrate-model` without a PR (only when `integrate-model` already contains `main`):

```bash
git fetch origin
git merge-base --is-ancestor origin/main origin/integrate-model && echo "fast-forward OK"
git switch main
git merge --ff-only origin/integrate-model
git push origin main
```

Bring a teammate's branch (e.g. `v2`) into `integrate-model`:

```bash
git switch integrate-model
git merge --no-ff origin/v2        # fix conflicts, run the tests (step 9), then commit and push
```

If `git push` is rejected with "fetch first" / "non-fast-forward", someone pushed before you:
run `git pull --rebase origin main`, then push again. Never `git push --force` to `main`.

---

## 14. Troubleshooting

| Problem | Fix |
|---|---|
| `[vite] http proxy error: /api/me … ECONNREFUSED` | The API server is not running: `cd website && npm run dev:all` (or `npm run server` in a second terminal) |
| `EADDRINUSE` / port busy | `pkill -f "server/index.ts"; pkill -f vite`, or `lsof -i :8787` / `lsof -i :5173` |
| "Cannot reach the server" on the website | Terminal 1 is not running: `cd website && npm run server` |
| `no such table` in sqlite3 | Wrong file or path; run from the repo root and quote paths with spaces |
| Live database looks empty | No fault happened yet: inject one (step 6); healthy data is never stored |
| XGBoost / LightGBM `libomp.dylib` error | `brew install libomp` |
| Monitoring page "connection lost" / ML-model agent says backend not reachable | Terminal 1 is not running: `.venv/bin/python -m havells_monitor.backend` |
| Backend health says models not loaded | Train them once (step 1.4); `artifacts/models/registry.json` must exist |
| Agent Ops says "Service team only" | Log in as `service@demo.local` (run `npm run seed` first) |
| Gemini `404 … no longer available` | The model was retired: set another one on Agent Ops → API key & models (`gemini-3.5-flash`) |
| Gemini `429 quota` on Pro models | Free-tier key: set the reasoning tier to `gemini-3.5-flash`, or enable billing |
| Gemini `503 high demand` | Temporary; the agent already falls back to the next model in `GEMINI_FALLBACK_MODELS` |
| Agent run shows *interrupted* | The API server restarted mid-run; start the investigation again |
| ElevenLabs `missing_permissions` | Create a key with ElevenAgents read+write, put it in `website/server/.env`, restart |
| Call not received | Number not verified in Twilio (trial) or India geo-permission off |
| `node:sqlite` / TypeScript errors on start | Node is older than 23.6: `node --version`, upgrade Node |
