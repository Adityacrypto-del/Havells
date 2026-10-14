# Project website: Agentic Predictive-Safety System

Multi-page site with a left/right hero carousel for the Havells BLDC mixer-grinder safety concept.
React + TypeScript + Vite + Tailwind CSS 3 + `lucide-react`. No other animation or chart libraries.

## Run it

```bash
cd website
npm install
npm run dev        # http://localhost:5173
npm run build      # type-check + production build into dist/
npm run preview    # serve dist/ locally
```

Equivalent from-scratch setup (already done in this folder):

```bash
npm create vite@latest website -- --template react-ts
cd website
npm i lucide-react
npm i -D tailwindcss@3 postcss autoprefixer
npx tailwindcss init -p
```

## Where things live

| Path | What |
|---|---|
| `src/data/project.ts` | All page content. Taken from the project README. Edit text here, not in components. |
| `src/sim/engine.ts` | Simulator physics, Loop 1 reflex rules, root-cause scoring. No React. |
| `src/App.tsx` | Page map. Hash routes: `#/`, `#/architecture`, `#/sensors`, `#/simulator`, `#/safety`, `#/agents`, `#/roadmap`. |
| `src/hooks/useRoute.ts` | Tiny hash router + the route list the navbar, footer and prev/next links use. |
| `src/components/` | One file per section (Hero, ArchitectureFlow, Simulator, …). |
| `src/hooks/` | Router, count-up, reveal-on-scroll, rAF loop, mobile/reduced-motion. |
| `public/stages/` | Hero carousel images (background removed). Swap a file to change a stage's picture. |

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
