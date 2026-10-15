# Project website: Agentic Predictive-Safety System

Multi-page site for the Havells BLDC mixer-grinder safety concept. The landing page opens with a scroll-driven 3D teardown
(`src/components/hero/MixerReveal.tsx`): the mixer opens up as you scroll and the BLDC motor comes apart in an exploded
view. React + TypeScript + Vite + Tailwind CSS 3 + `lucide-react`, plus `three` for that hero only (lazy-loaded). No
animation libraries: the pinned timeline is native scroll + CSS `sticky`.

## Run it

Needs **Node 23.6+** (the API runs TypeScript directly and uses the built-in `node:sqlite`).

```bash
cd website
npm install
cp server/.env.example server/.env   # fill in later; works without it in dry-run mode
npm run seed                         # optional: demo service centre + demo accounts
npm run server                       # API on http://localhost:8787 (terminal 1)
npm run dev                          # site on http://localhost:5173 (terminal 2, proxies /api)
```

Production: `npm run build && npm start` serves the site and the API together on port 8787.
`npm test` runs the alert-policy unit tests.

Demo logins after `npm run seed`: `customer@demo.local` / `service@demo.local`, password `demo-pass-123`.

## Agent Ops: LangGraph agents on Gemini (`#/ops`, service-team login)

The agents live in `server/agents/` (LangGraph.js + `@langchain/google-genai`).

- **Fault investigation.** A planner (Gemini) reasons about a fault event and builds a dependency graph of agents.
  Code enforces the required agents and the safety ordering. The agents are:
  sensor-health, trend, ML-model, diagnostic, root-cause, fleet-similarity, safety gate, recommendation, ticket, the human
  review gate (a LangGraph interrupt) and learning. The run produces a ticket, a review and a service-confirmed label in
  `data/mixer/live.db`.
- **Fleet review.** Statistics → a Gemini analyst report.
- **Gemini key.** Set `GEMINI_API_KEY` in `server/.env`, or paste a key on the dashboard. Defaults:
  `GEMINI_MODEL=gemini-3.5-flash` and `GEMINI_REASONING_MODEL=gemini-3.1-pro-preview`. If a model is retired, out of quota or
  overloaded, the agent falls back through `GEMINI_FALLBACK_MODELS`. Without a key, every LLM agent uses its rule-based
  answer.
- **Trained models (`havells_monitor`).** The **ML-model agent** reads the Isolation Forest + XGBoost results for the
  windows around an event: class votes, confidence, anomaly scores, TreeSHAP features, and test F1 from
  `reports/ml/training_report.json`. It feeds them to the diagnostic agent.
  - Only motors of the Python monitoring backend (`MOTOR_001`, `MOTOR_002`) have model scores. The Node live fleet
    (`LIVE_00x`) streams edge summaries, not the raw 3.2 kHz signals the models need.
  - To investigate a backend event, use **Start a workflow → Monitoring backend events**. The event and its model windows
    are first copied into `live.db`. This needs `python -m havells_monitor.backend` running (`PY_API_URL`, default
    `http://127.0.0.1:8020`).

## Accounts, location and alerts

| | Customer | Havells service team |
|---|---|---|
| Sign up | `#/signup` with address, city, state, **PIN code**, optional GPS, call consent | `#/signup?role=service` with invite code (`SERVICE_SIGNUP_CODE`), centre name, city, **PIN codes served** |
| Dashboard | `#/customer`: alert popups, location, assigned centre, call settings, voice assistant, history | `#/service`: incidents for the centre's PIN codes, customer address and map link, acknowledge / schedule visit / call / resolve |

**Locality routing** (`server/locality.ts`): a customer is assigned to the centre that lists their exact PIN code,
otherwise the nearest PIN in the same postal district (first 3 digits), otherwise the same city, otherwise the
central Havells queue. When a new centre signs up, customers in the central queue are re-assigned automatically.

**Alert policy** (`server/policy.ts`, tested in `server/policy.test.ts`):

| Event | Customer | Phone call (voice agent) | Havells service centre |
|---|---|---|---|
| **Stop**: hard safety limit, motor already cut **locally by the MCU** (no internet, no AI) | Popup | Immediately | Notified, always |
| **Warning**: fault developing | Popup first | Only if it keeps getting worse: severity rises, 3 warnings on the same issue, or popup ignored 30 min while the fault persists | Notified once a pattern builds |
| **Critical** | Popup | Yes | Notified |
| **Info** | – | – | Log only |

Calls respect consent, have a cooldown (10 min for stops, 6 h otherwise), and escalation always gets through.
The server never stops or restarts a motor; it only learns about stops afterwards.

## Live fleet and the live fault database

When the server starts, four virtual motors (`LIVE_001`–`LIVE_004`, `server/liveFleet.ts`) begin generating a
feature window every 0.25 s: healthy run cycles most of the time, with random faults (about one run in four) or
faults you inject from the **Live data → Live fleet** tab. Each motor acts as its own MCU: Loop 1 rules
(over-temperature, stall/jam, severe vibration, sustained overload, critical sensor failure) trip it and it stays
stopped until **Manual restart** (in random-fault mode a simulated customer restarts it after 20 s).

Storage follows `database/fault_capture.py`: healthy windows live only in a 10-second memory buffer and are
dropped. When a fault event fires (trip, confident diagnosis, temperature warning or sensor fault), that buffer and
the following seconds are written to **`data/mixer/live.db`**, linked to the event, with simulator-truth labels,
diagnosis, ranked root causes, notifications and the append-only audit log. Same schema and reference data as
`mixer.db`, so the Python tools work on it (`db.connect("data/mixer/live.db")`). The file is git-ignored; delete it
to start fresh. `LIVE_FLEET=off` disables the generator; `LIVE_DB` changes the path. The live fleet is not linked to
customer accounts, so it never places phone calls.

The **Database** page (`#/database`) browses both SQLite files: location and commands to open them, every table
with row counts, fault events with the stored windows around each one, and a paged table browser.

## Live data: the recorded fleet (from the `model` branch)

`#/live` streams real recordings from `data/mixer/mixer.db` (repo root), the fault-only SQLite database built by
`database/import_synthetic.py` from the `synthetic_v1` dataset: 15 simulated BLDC mixer motors, 349 fault runs,
22,290 feature windows (54 features, every 0.25 s) and 698 raw waveform files (`data/mixer/waveforms/*.npz`).

| Endpoint | What |
|---|---|
| `GET /api/fleet/summary` | Counts, faults, thresholds |
| `GET /api/fleet/runs?fault=&severity=` | Recorded runs |
| `GET /api/fleet/runs/:id/stream?speed=1&from=0` | **Server-Sent Events**: one feature window per message at the recorded pace, with edge symptoms and Loop 1 trips |
| `GET /api/fleet/runs/:id/waveform?kind=fast` | Raw 3.2 kHz vibration + phase current, min/max decimated (`server/npz.ts` reads `.npz` without Python) |
| `GET /api/fleet/evaluation` | Agreement of the edge rules + root-cause agent with the simulator's ground truth, per fault |

The database is opened **read-only**. Edge thresholds in `server/fleet.ts` were chosen from this dataset's
per-fault feature distributions (🔧 recalibrate on real hardware). Loop 1 stops come from the recorded
controller trips (`operating_phase = 'tripped'`), explained by the README §5.2 rules. Windows whose
data-quality label is not `valid` never feed the diagnosis. Logged-in customers can tick
**Report to my account** to send the replay through the same alert policy (popup, Havells notification,
call), labelled "recorded replay". Override paths with `MIXER_DB` and `MIXER_WAVEFORMS`.

## Voice agent: ElevenLabs + Twilio

Calls use ElevenLabs' native Twilio integration (`POST /v1/convai/twilio/outbound-call`), with the
**Havells** agent (`agent_8301m4xkbb2geg28kmcab4dfgyjf`).

1. **Twilio**: buy or verify a voice-capable number. For calls to Indian numbers, check Twilio's
   India calling rules (DLT/registration) for your account.
2. **ElevenLabs → Agents → Phone numbers → Import number → Twilio**: enter the number, Account SID
   and Auth Token, then assign it to the Havells agent. Copy the phone number **ID**.
3. Put the values in `server/.env`: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_PHONE_NUMBER_ID`
   (and `ELEVENLABS_AGENT_ID` if you use another agent). Restart the server; the log says `calls: LIVE`.
4. In the agent's settings, use these **dynamic variables**. The server fills them for every call and for the in-browser assistant:
   `{{customer_name}}`, `{{severity}}`, `{{issue_title}}`, `{{what_to_do}}`, `{{motor_stopped}}`,
   `{{service_center_name}}`, `{{service_center_phone}}`, `{{ticket_id}}`, `{{call_reason}}`.

Suggested first message:

> Hello {{customer_name}}, this is the Havells safety assistant calling about your mixer grinder, ticket {{ticket_id}}.

Suggested system prompt:

> You are the Havells mixer-grinder safety assistant calling a customer. Facts for this call:
> severity {{severity}}; issue: {{issue_title}}; motor already stopped by its own safety system: {{motor_stopped}};
> reason for the call: {{call_reason}}. Tell the customer, in simple language and in their preferred language,
> what happened and what to do: {{what_to_do}}. Their local service centre is {{service_center_name}}
> ({{service_center_phone}}), which has already been informed when the motor stopped or a fault pattern is building.
> Offer to arrange a technician visit. Never tell the customer to bypass, reset or override a safety stop, never
> diagnose beyond the facts given, and never promise repair times or costs. If unsure, say a technician will inspect it.

Without the key and phone-number ID the server runs in **dry-run** mode: every call the policy would place is logged
on the incident timeline with the exact variables, but nothing is dialled. If the agent is private, the in-browser
assistant gets a WebRTC conversation token from `GET /api/agent/session` using the same API key.

## Where things live

| Path | What |
|---|---|
| `src/data/project.ts` | All page content. Taken from the project README. Edit text here, not in components. |
| `src/sim/engine.ts` | Simulator physics, Loop 1 reflex rules, root-cause scoring. No React. |
| `server/agents/` | Agent Ops: `investigation.ts` + `fleetReview.ts` (LangGraph graphs), `runs.ts` execution, `llm.ts` Gemini, `settings.ts` key/models, `monitor.ts` bridge to the Python models, `store.ts` run records. |
| `server/` | API: `index.ts` routes, `liveFleet.ts` + `liveDb.ts` live generator and fault capture, `fleet.ts` + `npz.ts` + `evaluate.ts` recorded-fleet streaming, `policy.ts` alert rules, `callAgent.ts` ElevenLabs/Twilio, `locality.ts` centre assignment, `db.ts` schema. Data in `server/data/` (git-ignored). |
| `src/App.tsx` | Page map. Hash routes: `#/`, `#/ops`, `#/agents` (Orchestration), `#/live`, `#/monitor`, `#/simulator`, `#/database`, plus `#/login`, `#/signup`, `#/customer`, `#/service`. |
| `src/hooks/useRoute.ts` | Tiny hash router + the route list the navbar, footer and prev/next links use. |
| `src/components/` | One file per section (Hero, Simulator, MonitorPage, …); `ops/` is the Agent Ops dashboard. |
| `src/hooks/` | Router, count-up, reveal-on-scroll, rAF loop, mobile/reduced-motion. |
| `src/components/hero/` | Landing hero: `MixerReveal.tsx` (pin, scroll timeline, copy, labels; `REVEAL_CONFIG` at the top for timing, scroll length and colours) and `mixerScene.ts` (procedural 3D mixer + motor, materials, lights). The header comment explains how to swap in a real GLB model. |
| `public/stages/device.png` | Fallback picture when WebGL is unavailable. |

## Calibrating the simulator / using real device data

Everything the simulator shows is **illustrative**. Do these steps before you present any number as measured.

1. **Replace the 🔧 constants** at the top of `src/sim/engine.ts` with values measured on a healthy motor:
   `RATED_A`, `CMD_RPM`, `TEMP_WARN`, `TEMP_STOP`, `JAM_RPM_FRAC`, `JAM_CURRENT`, `JAM_DEBOUNCE_S`, `VIB_SEVERE`.
   Keep them in sync with the firmware's Loop 1 limits. The website must never show limits the device does not use.
2. **Remove `SIM_CUT_MS`** (the fixed 38 ms readout) and show the measured detection → gate-off time instead.
   Measure it on the bench, for example by putting a scope on the jam-detect GPIO and on the gate-driver enable pin.
3. **Feed real samples** instead of the synthetic ones. `step()` only has to fill `current`, `rpm`, `temp`, `vib`, `kurt`, `hf`
   in `SimState`. Replace the `switch (s.scenario)` block with values from the feature stream
   (e.g. MQTT over WebSocket to the broker in README §10), or replay recorded seeded-fault runs from a JSON file.
   Keep `checkReflex()` for display only. On the real device the stop decision is made by the MCU, never by this page.
4. **Symptom thresholds** in `evidenceOf()` (temp > 75 °C, current > 1.1× rated, kurtosis > 4) should come from the
   per-operating-mode baselines of the anomaly model, not fixed numbers.
5. **Root-cause scoring** in `diagnose()` is a simple explained/missing-symptom score. Swap it for the
   Bayesian network or FMEA-weighted graph from Loop 3 once it exists. Keep the 60% "uncertain" floor
   (`CONFIDENCE_FLOOR`), or set it from that model's calibration.
6. Once real data flows in, remove or reword the "Simulation, not real device data" badges only for the parts that are now real.

## Notes

- Honors `prefers-reduced-motion`. Motion is mostly switched off, transitions are capped at 150 ms, and the simulator becomes step-based ("Step +1 s").
- The simulator's animation loop pauses when the panel is off-screen.
- Concept project. Havells product details are taken from public listings; not affiliated with or endorsed by Havells.
