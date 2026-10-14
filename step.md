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
| Python 3.11 | `python3 --version` | Model pipeline, database scripts |
| sqlite3 CLI | `sqlite3 --version` | Looking inside the databases (preinstalled on macOS) |
| Homebrew `libomp` (macOS) | `brew list libomp` | LightGBM model tests only: `brew install libomp` |

### 1.2 Website dependencies

```bash
cd website
npm install
cp server/.env.example server/.env     # only if server/.env does not exist yet
cd ..
```

### 1.3 Python environment

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

---

## 2. Run the website (two terminals)

**Terminal 1: API server** (accounts, alerts, live fleet, databases, call agent)

```bash
cd website
npm run server          # http://localhost:8787 (auto-restarts when server files change)
```

The first log line tells you the call mode: `calls: LIVE (ElevenLabs + Twilio)` or `calls: DRY-RUN`.
The second says `Live fleet generating data · fault-only storage in …/data/mixer/live.db`.

**Terminal 2: website**

```bash
cd website
npm run dev             # http://localhost:5173
```

Open http://localhost:5173.

| Page | URL |
|---|---|
| Home | http://localhost:5173/#/ |
| Live data (live fleet + recorded runs) | http://localhost:5173/#/live |
| Database browser | http://localhost:5173/#/database |
| Simulator | http://localhost:5173/#/simulator |
| Log in / Sign up | http://localhost:5173/#/login · http://localhost:5173/#/signup |
| Customer dashboard | http://localhost:5173/#/customer |
| Service dashboard | http://localhost:5173/#/service |

### Stop the servers

Press `Ctrl+C` in each terminal, or from anywhere:

```bash
pkill -f "server/index.ts"; pkill -f vite
```

### Production mode (one process serves site + API on :8787)

```bash
cd website
npm run build
npm start               # http://localhost:8787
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

## 4. Live data generation (the live fleet)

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

## 5. Databases

| File | What | Written by |
|---|---|---|
| `data/mixer/live.db` | **Live fault database**: only fault events and the seconds around them (git-ignored) | Live fleet (step 4) |
| `data/mixer/mixer.db` | Recorded dataset: 15 simulated motors, 349 fault runs, 22,290 windows (tracked in git) | `database/import_synthetic.py` |
| `data/mixer/waveforms/` | Raw 3.2 kHz waveforms (`.npz`) for the recorded runs | `database/import_synthetic.py --raw` |
| `website/server/data/havells.db` | Website accounts, incidents, call log (git-ignored) | API server |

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

## 6. Recorded runs (dataset replay)

http://localhost:5173/#/live?tab=recorded: pick a fault, press Play.

```bash
curl http://localhost:8787/api/fleet/summary                         # counts per fault
curl "http://localhost:8787/api/fleet/runs?fault=jar_jam&severity=high"
curl -N "http://localhost:8787/api/fleet/runs/155/stream?speed=4"    # live replay (SSE)
curl "http://localhost:8787/api/fleet/runs/155/waveform?kind=fast"   # raw waveform envelope
curl http://localhost:8787/api/fleet/evaluation                      # agreement with ground truth
```

---

## 7. Tests and checks

```bash
# website: alert-policy unit tests, type checks, production build
cd website
npm test
npx tsc -p tsconfig.server.json
npx tsc -b
npm run build
cd ..

# Python (model branch)
.venv/bin/python -m unittest database.test_database tests.test_dataset_loaders
.venv/bin/python -m unittest tests.test_model_comparison      # needs: brew install libomp

# database integrity
sqlite3 data/mixer/mixer.db "PRAGMA integrity_check;"
sqlite3 data/mixer/live.db  "PRAGMA integrity_check;"
```

---

## 8. Model pipeline (Python)

```bash
# end-to-end demo on synthetic signals
.venv/bin/python "py files/main.py"

# model comparison on official datasets (download them first, see docs/MODEL_PIPELINE.md)
.venv/bin/python "py files/main.py" --dataset estogu --data-dir data/estogu --setup without_driver
```

---

## 9. Phone calls (ElevenLabs + Twilio)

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

The live fleet (step 4) is not linked to customer accounts and never places calls.

---

## 10. Connect a real device

1. Log in as a customer → dashboard → **Connect a real device** → *Generate device key* (shown once).
2. The device (or its Wi-Fi bridge) posts events:

```bash
curl -X POST http://localhost:8787/api/device/events \
  -H "Content-Type: application/json" -H "X-Device-Key: dk_..." \
  -d '{"kind":"stop","cause":"Stall / jam","evidence":"RPM < 30% and current > 1.5x for 150 ms"}'
# kind: info | warning | critical | stop
```

---

## 11. Git

```bash
git status
git pull --rebase origin main      # bring in teammates' changes first
git add -A
git commit -m "Describe the change"
git push origin main
```

Pull-request flow instead of pushing to main:

```bash
git switch -c my-feature
git push -u origin my-feature      # then open the PR on GitHub
```

If `git push` is rejected with "fetch first" / "non-fast-forward", someone pushed before you:
run `git pull --rebase origin main`, then push again. Never `git push --force` to `main`.

---

## 12. Troubleshooting

| Problem | Fix |
|---|---|
| `EADDRINUSE` / port busy | `pkill -f "server/index.ts"; pkill -f vite`, or `lsof -i :8787` / `lsof -i :5173` |
| "Cannot reach the server" on the website | Terminal 1 is not running: `cd website && npm run server` |
| `no such table` in sqlite3 | Wrong file or path; run from the repo root and quote paths with spaces |
| Live database looks empty | No fault happened yet: inject one (step 4); healthy data is never stored |
| LightGBM `libomp.dylib` error | `brew install libomp` |
| ElevenLabs `missing_permissions` | Create a key with ElevenAgents read+write, put it in `website/server/.env`, restart |
| Call not received | Number not verified in Twilio (trial) or India geo-permission off |
| `node:sqlite` / TypeScript errors on start | Node is older than 23.6: `node --version`, upgrade Node |
