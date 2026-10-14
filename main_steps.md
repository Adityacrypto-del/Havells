# Main Steps to Run (setup already done)

Run from the repository root. The folder name has a space, so always quote the path:

```bash
cd "/Users/ayushbhandari/Havells /Havells"
```

---

## 1. Start the project (two terminals)

**Terminal 1: API server** (accounts, alerts, live fleet, databases, call agent)

```bash
cd website
npm run server          # http://localhost:8787
```

**Terminal 2: website**

```bash
cd website
npm run dev             # http://localhost:5173
```

Open http://localhost:5173

| Page | URL |
|---|---|
| Home | http://localhost:5173/#/ |
| Live data | http://localhost:5173/#/live |
| Database browser | http://localhost:5173/#/database |
| Simulator | http://localhost:5173/#/simulator |
| Customer dashboard | http://localhost:5173/#/customer |
| Service dashboard | http://localhost:5173/#/service |

---

## 2. Log in (demo accounts)

Create them once if they don't exist:

```bash
cd website
npm run seed
```

| Role | Email | Password |
|---|---|---|
| Customer | `customer@demo.local` | `demo-pass-123` |
| Service team | `service@demo.local` | `demo-pass-123` |

---

## 3. Make faults happen (live fleet)

The live fleet starts automatically with the server. Inject a fault on demand:

```bash
# fault: jar_jam | blocked_ventilation | imbalance | overload | bearing_wear | sensor_fault
# severity: low | medium | high
curl -X POST http://localhost:8787/api/live/motors/LIVE_001/inject \
  -H "Content-Type: application/json" -d '{"fault":"jar_jam","severity":"high"}'
```

Restart a motor after a crash:

```bash
curl -X POST http://localhost:8787/api/live/motors/LIVE_001/restart
```

Random faults off / on:

```bash
curl -X POST http://localhost:8787/api/live/auto -H "Content-Type: application/json" -d '{"on":false}'
curl -X POST http://localhost:8787/api/live/auto -H "Content-Type: application/json" -d '{"on":true}'
```

Watch it: http://localhost:5173/#/live

---

## 4. Check the database

```bash
# latest fault events
sqlite3 -header -column data/mixer/live.db \
  "SELECT event_id, device_id, kind, severity, rule, motor_stopped FROM events ORDER BY event_id DESC LIMIT 10;"

# notifications sent
sqlite3 -header -column data/mixer/live.db \
  "SELECT * FROM notifications ORDER BY notification_id DESC LIMIT 10;"
```

Or browse it at http://localhost:5173/#/database

---

## 5. Test the phone call (ElevenLabs + Twilio)

Check calls are live:

```bash
curl http://localhost:8787/api/health      # "callsConfigured": true = live calls
```

Then:

1. Twilio Console, **Verified Caller IDs**: add your mobile number.
2. Indian number: Twilio Console, Voice, Settings, **Geo Permissions**, enable India.
3. Sign up as a customer with that mobile, keep **"Call me"** ticked.
4. On the customer dashboard press **Stop: jar jam**. Your phone should ring.

---

## 6. Stop everything

Press `Ctrl+C` in each terminal, or:

```bash
pkill -f "server/index.ts"; pkill -f vite
```

---

## 7. Quick fixes

| Problem | Fix |
|---|---|
| Port busy (`EADDRINUSE`) | `pkill -f "server/index.ts"; pkill -f vite` |
| "Cannot reach the server" | Terminal 1 is not running: `cd website && npm run server` |
| Live database empty | Inject a fault (step 3); healthy data is never stored |
| Call not received | Number not verified in Twilio, or India geo-permission is off |

---

## 8. Save your work (Git)

```bash
git pull --rebase origin main
git add -A
git commit -m "Describe the change"
git push origin main
```