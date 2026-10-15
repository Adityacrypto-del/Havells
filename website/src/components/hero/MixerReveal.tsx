/**
 * <MixerReveal />: the landing-page hero. A mixer grinder sits in a pinned section; scrolling opens it up
 * and reveals the BLDC motor in an exploded view. Scroll position IS the timeline (down plays it, up
 * reverses it), smoothed a little for a "scrub" feel. Native scroll + CSS sticky: no scroll-jacking, and
 * no jump at pin / unpin.
 *
 * SWAPPING IN REAL ASSETS
 *   3D model: export a GLB whose nodes are named like the part keys in mixerScene.ts (shell halves, deck,
 *   jar, lid, stator, rotor, topBearing, bottomBearing, fan, controller), load it with GLTFLoader in
 *   createMixerScene, and assign those nodes instead of the procedural builders. `update()` only moves
 *   groups, so the timeline keeps working.
 *   Photos / renders: replace the <canvas> with stacked <img> layers and drive their transforms from the
 *   same `seg()` values (see the stage comments in mixerScene.ts).
 */
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronDown } from 'lucide-react';
import { href } from '../../hooks/useRoute';
import { useReducedMotion } from '../../hooks/useReducedMotion';
import { useIsMobile } from '../../hooks/useIsMobile';
import type { MixerScene, Stages } from './mixerScene';

// ---------------------------------------------------------------------------
// CONFIG: tweak timing, scroll length, smoothing and colours here
// ---------------------------------------------------------------------------
export const REVEAL_CONFIG = {
  scrollVh: { desktop: 380, mobile: 270 }, // pinned scroll distance (viewport heights)
  maxPixelRatio: { desktop: 1.5, mobile: 1.25 }, // 3D resolution cap; 2× costs ~78% more pixels for no visible gain
  spring: 6.5, // scrub follow: critically damped spring stiffness (higher = snappier, lower = floatier)
  stages: {
    introEnd: 0.12, // 1 · 3/4 product shot, headline
    riseEnd: 0.27, // 2 · camera rises above the jar, lid lifts off
    diveEnd: 0.5, // 3 · dive through the jar and blades, top cover cut away, motor from above
    cutawayEnd: 0.66, // 4 · pull back to the front, shell sectioned
    explodeEnd: 0.76, //     motor explodes along its axis
    focusStart: 0.74, // 5 · spotlight, glow, labels, rotor spins
    focusEnd: 0.9, //     0.9 → 1 hold, then unpin
  } satisfies Stages,
  palette: { body: '#F2F1ED', base: '#2A2A2E', accent: '#E31E24', copper: '#C8733A', steel: '#9AA0A8' },
  reducedMotionProgress: 0.92, // static opened state
  desktopShift: 0.12, // product offset to the right of the copy, as a fraction of the width
};

const LABELS: { id: string; title: string; note: string }[] = [
  { id: 'windings', title: 'Copper windings', note: 'Winding temperature · NTC' },
  { id: 'rotor', title: 'Magnet rotor', note: 'Speed · Hall sensors' },
  { id: 'bearing', title: 'Ball bearings', note: 'Vibration · 3.2 kHz' },
  { id: 'fan', title: 'Cooling fan', note: 'Airflow · overheating risk' },
  { id: 'controller', title: 'BLDC controller', note: 'Phase current · 10 kHz' },
];

const NAV_PX = 57; // sticky navbar: 56 px + 1 px border
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const seg = (p: number, a: number, b: number) => clamp01((p - a) / (b - a));
/** fade in over [a, b], out over [c, d] */
const band = (p: number, a: number, b: number, c = 2, d = 3) => Math.min(seg(p, a, b), 1 - seg(p, c, d));

export default function MixerReveal() {
  const reduced = useReducedMotion();
  const mobile = useIsMobile();
  const section = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const glow = useRef<HTMLDivElement>(null);
  const cue = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLElement>(null);
  const labelEls = useRef<Record<string, HTMLDivElement | null>>({});
  const textEls = useRef<(HTMLDivElement | null)[]>([]);
  const [failed, setFailed] = useState(false);
  const S = REVEAL_CONFIG.stages;

  useEffect(() => {
    const el = canvas.current;
    if (!el || !stage.current || !section.current) return;
    let scene: MixerScene | null = null;
    let raf = 0;
    let visible = true;
    let shown = reduced ? REVEAL_CONFIG.reducedMotionProgress : 0;
    let target = shown;
    let last = performance.now();
    let vel = 0; // spring velocity of the timeline
    let slowFrames = 0;
    let cancelled = false;
    const lastText = [-1, -1, -1];
    let labelsShown = false;
    const sizes: Record<string, { w: number; h: number }> = {};
    const measureLabels = () => {
      for (const [id, n] of Object.entries(labelEls.current)) if (n) sizes[id] = { w: n.offsetWidth, h: n.offsetHeight };
    };
    measureLabels();
    void document.fonts?.ready.then(measureLabels);

    const readScroll = () => {
      if (reduced || !section.current || !stage.current) return;
      const r = section.current.getBoundingClientRect();
      const travel = section.current.offsetHeight - stage.current.offsetHeight;
      target = clamp01((NAV_PX - r.top) / Math.max(1, travel));
    };

    const paintOverlay = (p: number) => {
      // text stages (opacity + small rise; transform/opacity only)
      const t = textEls.current;
      const smooth = (x: number) => x * x * (3 - 2 * x);
      const fades = [1 - seg(p, S.introEnd - 0.03, S.introEnd + 0.06), band(p, S.riseEnd - 0.04, S.riseEnd + 0.04, S.diveEnd - 0.06, S.diveEnd), seg(p, S.focusStart + 0.02, S.focusEnd)].map(smooth);
      fades.forEach((o, i) => {
        const node = t[i];
        if (!node || Math.abs(o - lastText[i]) < 0.002) return;
        lastText[i] = o;
        node.style.opacity = String(reduced ? (i === 2 ? 1 : 0) : o);
        node.style.transform = `translate3d(0, ${(1 - o) * 18}px, 0)`;
        node.style.visibility = o < 0.01 && !reduced ? 'hidden' : 'visible';
      });
      // leader lines + labels
      if (!scene || !svg.current) return;
      const lo = seg(p, S.focusStart + 0.02, S.focusStart + 0.14);
      const labelOpacity = reduced ? 1 : lo * lo * (3 - 2 * lo);
      if (labelOpacity < 0.001) {
        // labels hidden: clear once, then skip the projection and DOM work entirely
        if (labelsShown) {
          for (const n of Object.values(labelEls.current)) if (n) n.style.opacity = '0';
          svg.current.innerHTML = '';
          labelsShown = false;
        }
        return;
      }
      labelsShown = true;
      const w = stage.current!.clientWidth;
      const lines: string[] = [];
      const anchors = scene.anchors();
      const widest = Math.max(0, ...Object.values(sizes).map(z => z.w));
      // teardown style: one column right of the motor; labels pushed apart so they never overlap
      const col = Math.min(w - widest - 12, Math.max(...anchors.map(a => a.x)) + (mobile ? 18 : 56));
      const gap = mobile ? 30 : 50;
      let lastY = -Infinity;
      for (const a of [...anchors].sort((x, y) => x.y - y.y)) {
        const node = labelEls.current[a.id];
        if (!node) continue;
        const ly = Math.max(a.y, lastY + gap);
        lastY = ly;
        const lx = Math.max(a.x + 10, col);
        node.style.opacity = String(a.visible ? labelOpacity : 0);
        node.style.transform = `translate3d(${lx + 8}px, ${ly - (sizes[a.id]?.h ?? 40) / 2}px, 0)`;
        if (labelOpacity > 0.01)
          lines.push(
            `<g opacity="${labelOpacity}"><polyline points="${a.x},${a.y} ${lx - 18},${ly} ${lx},${ly}" fill="none" stroke="rgba(246,244,239,0.55)" stroke-width="1"/><circle cx="${a.x}" cy="${a.y}" r="3.5" fill="#E31E24" stroke="#fff" stroke-width="1.2"/></g>`,
          );
      }
      svg.current.innerHTML = lines.join('');
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (!visible || !scene) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      // critically damped spring: eases into and out of every scroll move (no velocity jumps)
      const w0 = REVEAL_CONFIG.spring;
      for (let left = dt; left > 1e-6; left -= 1 / 240) {
        const h = Math.min(left, 1 / 240);
        vel += (w0 * w0 * (target - shown) - 2 * w0 * vel) * h;
        shown += vel * h;
      }
      if (Math.abs(target - shown) < 1e-5 && Math.abs(vel) < 1e-4) {
        shown = target;
        vel = 0;
      }
      shown = clamp01(shown);
      // keep 60 fps on heavy screens: step the resolution down if frames run long (never back up)
      slowFrames = dt > 1 / 48 ? slowFrames + 1 : Math.max(0, slowFrames - 2);
      if (slowFrames > 18 && scene.pixelRatio() > 1) {
        scene.setPixelRatio(Math.max(1, scene.pixelRatio() - 0.25));
        slowFrames = 0;
      }
      // desktop: the product sits right of the copy in stages 1 and 4, centred while it opens
      const w = stage.current?.clientWidth ?? 0;
      const h = stage.current?.clientHeight ?? 0;
      const intro = 1 - easeInOut(seg(shown, S.introEnd - 0.02, S.riseEnd - 0.04)); // copy beside / above the product; centred for the dive
      const outro = easeInOut(seg(shown, S.cutawayEnd - 0.04, S.focusStart + 0.08)); // reveal copy + labels
      if (w >= 900) scene.setShift(Math.max(intro, outro) * w * REVEAL_CONFIG.desktopShift);
      // phones: product below the headline at first, then left + up so labels and copy fit
      else scene.setShift(-outro * w * 0.14, intro * h * 0.09 - outro * h * 0.07);
      scene.update(shown, reduced ? 0 : now / 1000);
      scene.render();
      paintOverlay(shown);
      if (glow.current) glow.current.style.opacity = String(Math.min(1, shown * 1.4));
      if (cue.current) cue.current.style.opacity = String(Math.max(0, 1 - shown * 8));
      probe.current?.style.setProperty('--reveal', shown.toFixed(4)); // for tests / debugging only
    };

    const resize = () => {
      if (!scene || !stage.current) return;
      scene.resize(stage.current.clientWidth, stage.current.clientHeight);
      measureLabels();
      readScroll();
    };

    import('./mixerScene')
      .then(({ createMixerScene }) => {
        if (cancelled) return;
        try {
          scene = createMixerScene(el, { stages: S, palette: REVEAL_CONFIG.palette, mobile, pixelRatio: Math.min(window.devicePixelRatio || 1, mobile ? REVEAL_CONFIG.maxPixelRatio.mobile : REVEAL_CONFIG.maxPixelRatio.desktop) });
        } catch {
          setFailed(true);
          return;
        }
        resize();
        scene.warmUp();
        readScroll();
        if (reduced) shown = target = REVEAL_CONFIG.reducedMotionProgress;
        raf = requestAnimationFrame(frame);
      })
      .catch(() => setFailed(true));

    const io = new IntersectionObserver(([e]) => (visible = e.isIntersecting), { rootMargin: '100px' });
    io.observe(section.current);
    const ro = new ResizeObserver(resize);
    ro.observe(stage.current);
    window.addEventListener('scroll', readScroll, { passive: true });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      window.removeEventListener('scroll', readScroll);
      scene?.dispose();
    };
  }, [reduced, mobile, S]);

  const scrollVh = reduced ? 100 : mobile ? REVEAL_CONFIG.scrollVh.mobile : REVEAL_CONFIG.scrollVh.desktop;

  return (
    <section ref={section} aria-label="Inside the Havells BLDC mixer grinder" className="relative bg-[#0E0E10] text-[#F6F4EF]" style={{ height: `${scrollVh}vh` }}>
      <div ref={stage} className="sticky top-[57px] h-[calc(100svh-57px)] w-full overflow-hidden">
        {/* soft radial light behind the product */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(60% 55% at 50% 58%, rgba(255,255,255,0.07) 0%, rgba(255,255,255,0) 60%), linear-gradient(#0A0A0C, #0E0E10)',
          }}
        />
        {/* brand glow: its own layer, faded with opacity only (no full-screen repaint per frame) */}
        <div
          ref={glow}
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-0 will-change-[opacity]"
          style={{ background: 'radial-gradient(40% 40% at 50% 55%, rgba(227,30,36,0.16) 0%, rgba(227,30,36,0) 70%)' }}
        />
        <i ref={probe} data-reveal-probe hidden />
        {failed ? (
          <img src="/stages/device.png" alt="Havells BLDC mixer grinder" className="absolute left-1/2 top-1/2 w-[min(70vw,460px)] -translate-x-1/2 -translate-y-1/2" />
        ) : (
          <canvas ref={canvas} aria-hidden className="absolute inset-0 h-full w-full" />
        )}
        <svg ref={svg} aria-hidden className="pointer-events-none absolute inset-0 h-full w-full" />

        {/* part labels (positioned every frame from the 3D anchors) */}
        <p className="sr-only">Inside: copper windings (temperature), magnet rotor (speed), ball bearings (vibration), cooling fan (airflow) and the BLDC controller (phase current).</p>
        <div aria-hidden>
          {LABELS.map(l => (
            <div
              key={l.id}
              ref={n => {
                labelEls.current[l.id] = n;
              }}
              className="pointer-events-none absolute left-0 top-0 whitespace-nowrap opacity-0 will-change-transform"
            >
              <p className="hidden font-mono text-[11px] uppercase tracking-[0.18em] text-white/55 sm:block">{l.note}</p>
              <p className="text-sm font-semibold sm:text-base">{l.title}</p>
            </div>
          ))}
        </div>

        {/* stage 1: headline */}
        <div
          ref={n => {
            textEls.current[0] = n;
          }}
          className="pointer-events-none absolute inset-x-4 top-[6%] will-change-transform sm:inset-x-auto sm:left-[6%] sm:top-1/2 sm:max-w-[min(34rem,40vw)]"
        >
          <div className="sm:-translate-y-1/2">
            <p className="font-mono text-[11px] uppercase tracking-[0.24em] text-[#FF6B70]">Kyro · predictive safety</p>
            <h1 className="mt-4 font-display text-[clamp(2.6rem,6.2vw,5.6rem)] uppercase leading-[0.92] tracking-[-0.01em]">
              A mixer that
              <br />
              knows its motor.
            </h1>
            <p className="mt-5 max-w-md text-[15px] leading-relaxed text-white/70 sm:text-base">
              Havells 800 W BLDC mixer grinder, made self-aware: it senses, diagnoses and protects itself in under 50 ms.
            </p>
          </div>
        </div>

        {/* stage 2–3: caption */}
        <div
          ref={n => {
            textEls.current[1] = n;
          }}
          className="pointer-events-none invisible absolute inset-x-4 top-[5%] text-center opacity-0 will-change-transform"
        >
          <p className="font-mono text-[11px] uppercase tracking-[0.24em] text-white/50">Diving in</p>
          <p className="mt-2 font-display text-[clamp(1.6rem,3.2vw,2.6rem)] uppercase leading-none">Past the blades, into the motor</p>
        </div>

        {/* stage 4–5: reveal copy + actions */}
        <div
          ref={n => {
            textEls.current[2] = n;
          }}
          className="invisible absolute inset-x-4 bottom-[4%] opacity-0 will-change-transform min-[900px]:inset-x-auto min-[900px]:bottom-auto min-[900px]:left-[6%] min-[900px]:top-[30%] min-[900px]:max-w-sm"
        >
          <p className="font-mono text-[11px] uppercase tracking-[0.24em] text-[#FF6B70]">Every part, watched</p>
          <p className="mt-3 font-display text-[clamp(1.9rem,3.4vw,3rem)] uppercase leading-[0.95]">A sensor on everything that can fail.</p>
          <p className="mt-3 hidden text-sm leading-relaxed text-white/65 sm:block">
            Temperature, current, speed and vibration, thousands of times a second. Rules stop the motor; agents explain why and book the fix.
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            <a href={href('/ops')} className="inline-flex items-center gap-2 rounded-full bg-[#E31E24] px-5 py-2.5 text-sm font-semibold text-white transition-transform duration-150 hover:scale-[1.03]">
              Open Agent Ops <ArrowRight aria-hidden className="h-4 w-4" />
            </a>
            <a href={href('/live')} className="inline-flex items-center gap-2 rounded-full border border-white/25 px-5 py-2.5 text-sm font-semibold hover:bg-white/10">
              Watch the live fleet
            </a>
          </div>
        </div>

        {/* scroll cue */}
        {!reduced && (
          <div ref={cue} aria-hidden className="pointer-events-none absolute bottom-5 left-1/2 flex -translate-x-1/2 flex-col items-center gap-1 text-white/55 will-change-[opacity]">
            <span className="font-mono text-[10px] uppercase tracking-[0.3em]">Scroll to open</span>
            <ChevronDown className="h-4 w-4 animate-bounce" />
          </div>
        )}
      </div>
    </section>
  );
}
