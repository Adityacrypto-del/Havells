/**
 * Procedural 3D mixer grinder + BLDC motor for the landing-page teardown (Three.js, no model files).
 *
 * Camera story (scroll timeline, stage values come from REVEAL_CONFIG in MixerReveal.tsx):
 *   1. intro        3/4 product shot, idle float
 *   2. rise         camera rises above the jar and looks down; the lid lifts off
 *   3. dive         camera dives into the jar, past the spinning blades, through the coupling;
 *                   the top cover is cut away so you look straight down on the motor
 *   4. cutaway      camera pulls back to the front while the shell is sectioned and the motor explodes
 *   5. focus        spotlight, glow, rotor spins, labels (MixerReveal draws them from `anchors()`)
 *
 * Every part is a named group so a real model can replace it (see SWAPPING in MixerReveal.tsx).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface Stages {
  introEnd: number;
  riseEnd: number;
  diveEnd: number;
  cutawayEnd: number;
  explodeEnd: number;
  focusStart: number;
  focusEnd: number;
}

export interface Palette {
  body: string;
  base: string;
  accent: string;
  copper: string;
  steel: string;
}

export interface Anchor {
  id: string;
  x: number;
  y: number;
  visible: boolean;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const seg = (p: number, a: number, b: number) => clamp01((p - a) / (b - a));
const inOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const expoOut = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const v2 = (pts: [number, number][]) => pts.map(([x, y]) => new THREE.Vector2(x, y));

/** Fade a material; it is only flagged transparent while fading, so the glass jar still refracts it. */
function fade(mat: THREE.Material, opacity: number) {
  const t = opacity < 0.999;
  if (mat.transparent !== t) {
    mat.transparent = t;
    mat.needsUpdate = true;
  }
  mat.opacity = opacity;
}

function canvasTexture(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void, srgb = true) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d')!);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

const radial = (inner: string, outer: string) =>
  canvasTexture(256, 256, ctx => {
    const g = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
    g.addColorStop(0, inner);
    g.addColorStop(1, outer);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
  });

/** fine noise: breaks the perfect-CG look of plastic and metal */
const noise = (repeat: number) => {
  const t = canvasTexture(
    256,
    256,
    ctx => {
      const img = ctx.createImageData(256, 256);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = 200 + Math.random() * 55;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    },
    false,
  );
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  return t;
};

/** copper wire striations along a tube (bump map) */
const wireBump = () => {
  const t = canvasTexture(
    8,
    64,
    ctx => {
      for (let y = 0; y < 64; y++) {
        const v = 128 + 110 * Math.sin((y / 64) * Math.PI * 2 * 4);
        ctx.fillStyle = `rgb(${v},${v},${v})`;
        ctx.fillRect(0, y, 8, 1);
      }
    },
    false,
  );
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1, 6);
  return t;
};

// ---------------------------------------------------------------------------
// studio environment: dark room with softboxes → crisp product reflections
// ---------------------------------------------------------------------------

function studioEnvironment(renderer: THREE.WebGLRenderer) {
  const env = new THREE.Scene();
  env.background = new THREE.Color('#060607');
  const box = (w: number, h: number, intensity: number, pos: [number, number, number], color = '#ffffff') => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide }));
    m.position.set(...pos);
    m.lookAt(0, 0, 0);
    env.add(m);
  };
  box(14, 10, 2.6, [0, 14, 2]); // overhead softbox
  box(4, 16, 3.2, [-12, 3, 5]); // left strip
  box(4, 16, 2.4, [12, 4, -2], '#f0f4ff'); // right strip (cool)
  box(10, 4, 0.9, [0, 2, 14], '#fff6ea'); // front fill
  box(30, 1.2, 0.5, [0, -6, -10]); // floor bounce
  const pmrem = new THREE.PMREMGenerator(renderer);
  const tex = pmrem.fromScene(env, 0.02).texture;
  pmrem.dispose();
  return tex;
}

// ---------------------------------------------------------------------------
// materials
// ---------------------------------------------------------------------------

function pcbTexture() {
  return canvasTexture(512, 384, ctx => {
    ctx.fillStyle = '#0e4b33';
    ctx.fillRect(0, 0, 512, 384);
    ctx.strokeStyle = '#1f7a52';
    ctx.lineWidth = 4;
    const rnd = (n: number) => Math.random() * n;
    for (let i = 0; i < 46; i++) {
      ctx.beginPath();
      let x = rnd(512);
      let y = rnd(384);
      ctx.moveTo(x, y);
      for (let k = 0; k < 3; k++) {
        if (k % 2) x += rnd(180) - 90;
        else y += rnd(140) - 70;
        ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.fillStyle = '#c9a94a';
    for (let i = 0; i < 90; i++) ctx.fillRect(rnd(512), rnd(384), 6, 6);
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = '600 18px monospace';
    ctx.fillText('KYRO BLDC-800', 24, 360);
    ctx.fillText('U V W   HALL', 330, 30);
  });
}

const GLASS_OPACITY = 0.2;
const SMOKE_OPACITY = 0.62;

function materials(c: Palette, clip: THREE.Plane[]) {
  const micro = noise(6);
  const shell = (color: string, rough: number) =>
    new THREE.MeshPhysicalMaterial({ color, roughness: rough, roughnessMap: micro, clearcoat: 0.9, clearcoatRoughness: 0.14, clippingPlanes: clip, clipShadows: true, side: THREE.DoubleSide });
  return {
    body: shell(c.body, 0.5),
    base: shell(c.base, 0.6),
    bodyInner: new THREE.MeshStandardMaterial({ color: '#1b1b1e', roughness: 0.85, side: THREE.DoubleSide, clippingPlanes: clip }),
    accent: new THREE.MeshPhysicalMaterial({ color: c.accent, roughness: 0.32, clearcoat: 1, clippingPlanes: clip, side: THREE.DoubleSide }),
    chrome: new THREE.MeshStandardMaterial({ color: '#f4f4f6', metalness: 1, roughness: 0.08, clippingPlanes: clip }),
    brushed: new THREE.MeshStandardMaterial({ color: '#d9dbe0', metalness: 1, roughness: 0.32, roughnessMap: micro, clippingPlanes: clip }),
    knob: new THREE.MeshPhysicalMaterial({ color: '#16161a', roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.08, clippingPlanes: clip }),
    rubber: new THREE.MeshStandardMaterial({ color: '#0d0d0f', roughness: 0.92, clippingPlanes: clip }),
    // Reflective glass without transmission: transmission re-renders the whole scene every frame, which made
    // the dive (jar filling the screen) lag on high-density displays. Env reflections + clearcoat carry the look.
    glass: new THREE.MeshPhysicalMaterial({ color: '#eef6f8', metalness: 0, roughness: 0.04, clearcoat: 1, clearcoatRoughness: 0.04, envMapIntensity: 2.2, transparent: true, opacity: GLASS_OPACITY, depthWrite: false }),
    smoke: new THREE.MeshPhysicalMaterial({ color: '#3b3f45', roughness: 0.12, clearcoat: 1, envMapIntensity: 1.8, transparent: true, opacity: SMOKE_OPACITY, side: THREE.DoubleSide, depthWrite: false }),
    jarBlack: new THREE.MeshPhysicalMaterial({ color: '#121214', roughness: 0.42, clearcoat: 0.5 }),
    blade: new THREE.MeshStandardMaterial({ color: '#e6e8ec', metalness: 0.9, roughness: 0.3, roughnessMap: micro, side: THREE.DoubleSide }),
    lamination: new THREE.MeshStandardMaterial({ color: c.steel, metalness: 0.75, roughness: 0.42, roughnessMap: micro }),
    copper: new THREE.MeshStandardMaterial({ color: c.copper, metalness: 1, roughness: 0.3, bumpMap: wireBump(), bumpScale: 1.6 }),
    copperPlain: new THREE.MeshStandardMaterial({ color: c.copper, metalness: 1, roughness: 0.28 }),
    nickel: new THREE.MeshStandardMaterial({ color: '#c3c6cc', metalness: 1, roughness: 0.26 }),
    nickelDark: new THREE.MeshStandardMaterial({ color: '#8a8e95', metalness: 1, roughness: 0.3 }),
    rotorCore: new THREE.MeshStandardMaterial({ color: '#7d828a', metalness: 0.95, roughness: 0.3, roughnessMap: micro }),
    shaft: new THREE.MeshStandardMaterial({ color: '#e9ebee', metalness: 0.95, roughness: 0.3, roughnessMap: micro }),
    bearing: new THREE.MeshStandardMaterial({ color: '#d4d7dc', metalness: 1, roughness: 0.24 }),
    shield: new THREE.MeshStandardMaterial({ color: '#8d9198', metalness: 1, roughness: 0.32 }),
    fan: new THREE.MeshPhysicalMaterial({ color: '#232428', roughness: 0.5, clearcoat: 0.3 }),
    pcb: new THREE.MeshStandardMaterial({ map: pcbTexture(), roughness: 0.5, metalness: 0.1 }),
    ic: new THREE.MeshStandardMaterial({ color: '#0c0c0d', roughness: 0.55 }),
    pin: new THREE.MeshStandardMaterial({ color: '#cfd2d8', metalness: 1, roughness: 0.25 }),
    alu: new THREE.MeshStandardMaterial({ color: '#b9bcc2', metalness: 1, roughness: 0.38, roughnessMap: micro }),
    capSleeve: new THREE.MeshPhysicalMaterial({ color: '#23356e', roughness: 0.35, clearcoat: 0.6 }),
    ferrite: new THREE.MeshStandardMaterial({ color: '#2a2a2c', roughness: 0.7 }),
    hallPcb: new THREE.MeshStandardMaterial({ color: '#0f3a2a', roughness: 0.5, side: THREE.DoubleSide }),
    connector: new THREE.MeshStandardMaterial({ color: '#e9e6dc', roughness: 0.6 }),
  };
}
type Mats = ReturnType<typeof materials>;

// ---------------------------------------------------------------------------
// body (rounded rectangle, tapered, two-tone) + top deck
// ---------------------------------------------------------------------------

const BODY = { w: 3.3, d: 2.7, h: 2.75, y0: 0.14, corner: 0.62, bevel: 0.2, taper: 0.88 };
const bodyTop = BODY.y0 + BODY.h + BODY.bevel * 2;
const taperAt = (y: number) => lerp(1, BODY.taper, clamp01((y - BODY.y0) / (BODY.h + 2 * BODY.bevel)));

function roundedRect(w: number, d: number, r: number) {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -d / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + d - r);
  s.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
  s.lineTo(x + r, y + d);
  s.quadraticCurveTo(x, y + d, x, y + d - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

/** extrude a footprint upward (+y) with soft bevels, tapering toward the top */
function standingExtrude(shape: THREE.Shape, height: number, bevel: number, taper: number) {
  const g = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 10, curveSegments: 48, steps: 6 });
  g.rotateX(-Math.PI / 2);
  g.translate(0, bevel, 0);
  const pos = g.attributes.position as THREE.BufferAttribute;
  const top = height + bevel * 2;
  for (let i = 0; i < pos.count; i++) {
    const k = lerp(1, taper, clamp01(pos.getY(i) / top));
    pos.setX(i, pos.getX(i) * k);
    pos.setZ(i, pos.getZ(i) * k);
  }
  g.computeVertexNormals();
  return g;
}

function dialTexture() {
  return canvasTexture(512, 512, ctx => {
    ctx.clearRect(0, 0, 512, 512);
    ctx.translate(256, 256);
    ctx.fillStyle = 'rgba(30,30,34,0.9)';
    ctx.font = '700 30px Inter, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ['OFF', '1', '2', '3', 'P'].forEach((label, i) => {
      const a = (-130 + i * 65) * (Math.PI / 180);
      ctx.fillText(label, Math.sin(a) * 214, -Math.cos(a) * 214);
      ctx.fillRect(Math.sin(a) * 165 - 3, -Math.cos(a) * 165 - 3, 6, 6);
    });
    ctx.fillStyle = '#E31E24';
    ctx.font = '700 24px Inter, Arial, sans-serif';
    ctx.fillText('800W  BLDC', 0, 236);
  });
}

function buildBody(m: Mats) {
  const g = new THREE.Group();
  const outer = new THREE.Mesh(standingExtrude(roundedRect(BODY.w, BODY.d, BODY.corner), BODY.h, BODY.bevel, BODY.taper), m.body);
  outer.position.y = BODY.y0 - BODY.bevel;
  const inner = new THREE.Mesh(standingExtrude(roundedRect(BODY.w - 0.24, BODY.d - 0.24, BODY.corner - 0.1), BODY.h - 0.1, BODY.bevel, BODY.taper), m.bodyInner);
  inner.position.y = BODY.y0 - BODY.bevel + 0.08;
  const ringShape = (w: number, d: number, wall: number) => {
    const sh = roundedRect(w, d, BODY.corner);
    sh.holes.push(roundedRect(w - wall * 2, d - wall * 2, BODY.corner - wall));
    return sh;
  };
  const skirt = new THREE.Mesh(standingExtrude(ringShape(BODY.w + 0.03, BODY.d + 0.03, 0.1), 0.38, 0.12, 0.995), m.base);
  skirt.position.y = BODY.y0 - 0.12;
  const stripe = new THREE.Mesh(standingExtrude(ringShape(BODY.w + 0.05, BODY.d + 0.05, 0.05), 0.03, 0.01, 1), m.accent);
  stripe.position.y = BODY.y0 + 0.62;
  outer.castShadow = skirt.castShadow = true;
  g.add(outer, inner, skirt, stripe);

  // the +z face is the front; find it at a given height (body tapers toward the top)
  const frontZ = (y: number) => (BODY.d / 2 + BODY.bevel) * taperAt(y);
  const tilt = Math.atan(((BODY.d / 2 + BODY.bevel) * (1 - BODY.taper)) / (BODY.h + 2 * BODY.bevel));

  // speed knob: knurled chrome skirt, glossy cap, red index, printed dial
  const knob = new THREE.Group();
  const kY = 1.45;
  const skirtK = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.38, 0.2, 96), m.brushed);
  skirtK.rotation.x = Math.PI / 2;
  const bezel = new THREE.Mesh(new THREE.TorusGeometry(0.33, 0.018, 12, 96), m.chrome);
  bezel.position.z = 0.17;
  knob.add(bezel);
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.32, 0.26, 64), m.knob);
  cap.rotation.x = Math.PI / 2;
  cap.position.z = 0.04;
  const index = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.2, 0.01), m.accent);
  index.position.set(0, 0.13, 0.175);
  knob.add(skirtK, cap, index);
  knob.position.set(0, kY, frontZ(kY) + 0.08);
  knob.rotation.set(-tilt, 0, 0.35);
  const dial = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 1.3), new THREE.MeshBasicMaterial({ map: dialTexture(), transparent: true, depthWrite: false, clippingPlanes: m.body.clippingPlanes }));
  dial.position.set(0, kY, frontZ(kY) + 0.006);
  dial.rotation.x = -tilt;
  g.add(knob, dial);

  // side vents
  const vent = new THREE.BoxGeometry(0.06, 0.07, 0.75);
  for (const side of [-1, 1])
    for (let i = 0; i < 6; i++) {
      const y = 1.0 + i * 0.16;
      const v = new THREE.Mesh(vent, m.bodyInner);
      v.position.set(side * ((BODY.w / 2 + BODY.bevel) * taperAt(y) - 0.012), y, -0.3);
      g.add(v);
    }

  for (const [x, z] of [[-1.25, -0.95], [1.25, -0.95], [-1.25, 0.95], [1.25, 0.95]]) {
    const f = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.22, 0.12, 24), m.rubber);
    f.position.set(x, 0.06, z);
    g.add(f);
  }
  return { body: g, dial };
}

function buildDeck(m: Mats) {
  const g = new THREE.Group();
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(1.02, 1.08, 0.16, 72), m.base);
  socket.position.y = bodyTop + 0.06;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.035, 12, 96), m.chrome);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = bodyTop + 0.15;
  const star = new THREE.Shape();
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const r = i % 2 ? 0.16 : 0.3;
    if (i) star.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    else star.moveTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  const dog = new THREE.Mesh(new THREE.ExtrudeGeometry(star, { depth: 0.14, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 3 }), m.rubber);
  dog.rotation.x = -Math.PI / 2;
  dog.position.y = bodyTop + 0.12;
  g.add(socket, ring, dog);
  return g;
}

// ---------------------------------------------------------------------------
// jar (refractive glass), blades, lid
// ---------------------------------------------------------------------------

const JAR_Y = bodyTop + 0.18;
const jarProfile: [number, number][] = [[0.0, 0.0], [0.82, 0.0], [0.9, 0.06], [0.98, 0.35], [1.08, 2.45], [1.12, 2.62], [1.06, 2.64], [1.02, 2.47], [0.92, 0.38], [0.84, 0.1], [0.0, 0.1]];

function gradTexture() {
  return canvasTexture(256, 512, ctx => {
    ctx.clearRect(0, 0, 256, 512);
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = '600 22px Inter, Arial, sans-serif';
    ([['1500', 70], ['1000', 200], ['500', 330]] as const).forEach(([t, y]) => {
      ctx.fillRect(150, y - 2, 80, 3);
      ctx.fillText(t, 80, y + 8);
      for (let k = 1; k < 4; k++) ctx.fillRect(190, y + k * 32 - 1, 40, 2);
    });
    ctx.fillText('ml', 200, 470);
  });
}

function buildJar(m: Mats) {
  const jar = new THREE.Group();
  const jarGeo = new THREE.LatheGeometry(v2(jarProfile), 96);
  const glassBack = m.glass.clone();
  glassBack.side = THREE.BackSide;
  const shellBack = new THREE.Mesh(jarGeo, glassBack);
  shellBack.renderOrder = 1;
  const shell = new THREE.Mesh(jarGeo, m.glass);
  shell.renderOrder = 2;
  const scaleMat = new THREE.MeshBasicMaterial({ map: gradTexture(), transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const scale = new THREE.Mesh(new THREE.LatheGeometry(v2([[1.0, 0.6], [1.085, 2.3]]), 16, Math.PI * 1.62, 0.55), scaleMat);
  scale.scale.setScalar(1.004);
  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.86, 0.92, 0.32, 64), m.jarBlack);
  base.position.y = -0.1;
  const handle = new THREE.Mesh(
    new THREE.TubeGeometry(new THREE.CatmullRomCurve3([new THREE.Vector3(1.0, 2.2, 0), new THREE.Vector3(1.65, 2.05, 0), new THREE.Vector3(1.75, 1.3, 0), new THREE.Vector3(1.55, 0.6, 0), new THREE.Vector3(0.95, 0.5, 0)]), 48, 0.11, 16),
    m.jarBlack,
  );
  handle.castShadow = true;
  const blades = new THREE.Group();
  const bladeShape = new THREE.Shape();
  bladeShape.moveTo(0.06, -0.05);
  bladeShape.quadraticCurveTo(0.45, -0.1, 0.62, 0.0);
  bladeShape.quadraticCurveTo(0.45, 0.07, 0.06, 0.05);
  bladeShape.closePath();
  const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, { depth: 0.012, bevelEnabled: false });
  ([[0, 0.32], [Math.PI / 2, -0.3], [Math.PI, 0.32], [(3 * Math.PI) / 2, -0.3]] as const).forEach(([a, up]) => {
    const pivot = new THREE.Group();
    const b = new THREE.Mesh(bladeGeo, m.blade);
    b.rotation.set(-Math.PI / 2, 0, 0);
    b.rotation.y = up;
    pivot.add(b);
    pivot.rotation.y = a;
    blades.add(pivot);
  });
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 0.14, 24), m.blade);
  const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.06, 6), m.blade);
  nut.position.y = 0.09;
  blades.add(hub, nut);
  blades.position.y = 0.32;
  jar.add(shellBack, shell, scale, base, handle, blades);

  const lid = new THREE.Group();
  const lidTop = new THREE.Mesh(new THREE.CylinderGeometry(1.06, 1.06, 0.06, 96), m.smoke);
  const gasket = new THREE.Mesh(new THREE.TorusGeometry(1.08, 0.06, 16, 96), m.jarBlack);
  gasket.rotation.x = Math.PI / 2;
  const filler = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.3, 0.16, 48), m.jarBlack);
  filler.position.y = 0.09;
  lid.add(lidTop, gasket, filler);
  lid.position.y = 2.66;
  jar.add(lid);
  jar.position.y = JAR_Y;
  return { jar, lid, blades, scaleMat, glassBack };
}

// ---------------------------------------------------------------------------
// BLDC motor
// ---------------------------------------------------------------------------

const TEETH = 9;
const STACK = { slices: 18, t: 0.042, gap: 0.008 };
const STATOR = { rOut: 0.98, rBack: 0.76, rTip: 0.5, rFace: 0.47, toothW: 0.17, tipHalf: 0.3 };

/** one lamination: outer ring + 9 teeth with flared tips (the hole is bore + slots) */
function statorShape() {
  const s = new THREE.Shape();
  s.absarc(0, 0, STATOR.rOut, 0, Math.PI * 2, false);
  const hole = new THREE.Path();
  const step = (Math.PI * 2) / TEETH;
  const backHalf = STATOR.toothW / 2 / STATOR.rBack;
  const neckHalf = STATOR.toothW / 2 / STATOR.rTip;
  let first = true;
  const go = (r: number, a: number) => {
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;
    if (first) {
      hole.moveTo(x, y);
      first = false;
    } else hole.lineTo(x, y);
  };
  for (let i = 0; i < TEETH; i++) {
    const a = i * step;
    go(STATOR.rBack, a - backHalf);
    go(STATOR.rTip, a - neckHalf);
    go(STATOR.rTip, a - STATOR.tipHalf * 0.5);
    for (let k = 0; k <= 6; k++) go(STATOR.rFace, a - STATOR.tipHalf * 0.5 + (k / 6) * STATOR.tipHalf);
    go(STATOR.rTip, a + STATOR.tipHalf * 0.5);
    go(STATOR.rTip, a + neckHalf);
    go(STATOR.rBack, a + backHalf);
    for (let k = 1; k < 8; k++) go(STATOR.rBack, a + backHalf + (k / 8) * (step - 2 * backHalf));
  }
  hole.closePath();
  s.holes.push(hole);
  return s;
}

function buildStator(m: Mats) {
  const g = new THREE.Group();
  const geo = new THREE.ExtrudeGeometry(statorShape(), { depth: STACK.t, bevelEnabled: false, curveSegments: 48 });
  geo.rotateX(-Math.PI / 2);
  const total = STACK.slices * (STACK.t + STACK.gap);
  // one draw call for the whole lamination stack
  const stack = new THREE.Mesh(
    mergeGeometries(Array.from({ length: STACK.slices }, (_, i) => geo.clone().translate(0, -total / 2 + i * (STACK.t + STACK.gap), 0))),
    m.lamination,
  );
  stack.castShadow = true;
  g.add(stack);
  // concentrated coils around each tooth: 3 layered bundles, end-turns proud of the stack.
  // Teeth sit at angles a (x = cos a, z = −sin a after rotateX), so coils are built on +x and rotated.
  const coilGeos: THREE.BufferGeometry[] = [];
  const halfW = STATOR.toothW / 2 + 0.05;
  const halfH = total / 2 + 0.075;
  const rc = 0.05;
  [0.57, 0.63, 0.69].forEach((r, li) => {
    const w = halfW + li * 0.012;
    const h = halfH + li * 0.012;
    const pts: THREE.Vector3[] = [];
    const corners: [number, number][] = [[w, h], [-w, h], [-w, -h], [w, -h]];
    corners.forEach(([cz, cy], ci) => {
      for (let k = 0; k <= 6; k++) {
        const a = (ci * Math.PI) / 2 + (k / 6) * (Math.PI / 2);
        pts.push(new THREE.Vector3(r, cy - Math.sign(cy) * rc + Math.sin(a) * rc, cz - Math.sign(cz) * rc + Math.cos(a) * rc));
      }
    });
    coilGeos.push(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, true, 'centripetal'), 72, 0.042, 10, true));
  });
  // all 27 bundles (3 layers × 9 teeth) in one draw call
  const coils = new THREE.Mesh(
    mergeGeometries(Array.from({ length: TEETH }, (_, i) => coilGeos.map(cg => cg.clone().rotateY((i * Math.PI * 2) / TEETH))).flat()),
    m.copper,
  );
  g.add(coils);
  // Hall-sensor board on top of the stack
  const hall = new THREE.Mesh(new THREE.RingGeometry(0.52, 0.66, 48, 1, 0.2, 1.2), m.hallPcb);
  hall.rotation.x = -Math.PI / 2;
  hall.position.y = halfH + 0.06;
  g.add(hall);
  for (let k = 0; k < 3; k++) {
    const a = 0.45 + k * 0.38;
    const chip = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.03, 0.05), m.ic);
    chip.position.set(Math.cos(a) * 0.59, halfH + 0.08, -Math.sin(a) * 0.59);
    g.add(chip);
  }
  return { stator: g, height: total };
}

function buildRotor(m: Mats) {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.43, 0.43, 0.84, 64), m.rotorCore));
  const poles = 8;
  const gapA = 0.06;
  for (let i = 0; i < poles; i++) {
    const a0 = (i / poles) * Math.PI * 2 + gapA / 2;
    const mag = new THREE.Mesh(
      new THREE.LatheGeometry(v2([[0.43, -0.4], [0.462, -0.4], [0.462, 0.4], [0.43, 0.4], [0.43, -0.4]]), 10, a0, (Math.PI * 2) / poles - gapA),
      i % 2 ? m.nickel : m.nickelDark,
    );
    g.add(mag);
  }
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.065, 2.6, 32), m.shaft);
  shaft.position.y = 0.2;
  const dog = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.1, 6), m.shaft);
  dog.position.y = 1.45;
  g.add(shaft, dog);
  return g;
}

function bearing(m: Mats) {
  const g = new THREE.Group();
  const ring = (rIn: number, rOut: number, h: number, mat: THREE.Material) =>
    new THREE.Mesh(new THREE.LatheGeometry(v2([[rIn, -h / 2], [rOut, -h / 2], [rOut, h / 2], [rIn, h / 2], [rIn, -h / 2]]), 64), mat);
  g.add(ring(0.24, 0.31, 0.12, m.bearing), ring(0.07, 0.11, 0.12, m.bearing));
  const shield = new THREE.Mesh(new THREE.RingGeometry(0.11, 0.24, 64), m.shield);
  shield.rotation.x = -Math.PI / 2;
  shield.position.y = 0.055;
  const shield2 = shield.clone();
  shield2.position.y = -0.055;
  shield2.rotation.x = Math.PI / 2;
  g.add(shield, shield2);
  return g;
}

function buildFan(m: Mats) {
  const g = new THREE.Group();
  const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.03, 64), m.fan);
  plate.position.y = -0.08;
  g.add(plate, new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.2, 0.18, 32), m.fan));
  const blade = new THREE.Shape();
  blade.moveTo(0.18, 0);
  blade.quadraticCurveTo(0.42, 0.06, 0.6, 0.2);
  blade.lineTo(0.6, 0.235);
  blade.quadraticCurveTo(0.42, 0.095, 0.18, 0.03);
  blade.closePath();
  const bg = new THREE.ExtrudeGeometry(blade, { depth: 0.15, bevelEnabled: false, curveSegments: 16 });
  bg.rotateX(Math.PI / 2);
  bg.translate(0, 0.075, 0);
  for (let i = 0; i < 11; i++) {
    const b = new THREE.Mesh(bg, m.fan);
    b.rotation.y = (i / 11) * Math.PI * 2;
    b.castShadow = true;
    g.add(b);
  }
  return g;
}

function buildController(m: Mats) {
  const g = new THREE.Group();
  const board = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.05, 1.55), [m.ic, m.ic, m.pcb, m.ic, m.ic, m.ic]);
  board.castShadow = true;
  g.add(board);
  const mcu = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.05, 0.34), m.ic);
  mcu.position.set(-0.55, 0.05, 0.25);
  g.add(mcu);
  const pinGeo = new THREE.BoxGeometry(0.02, 0.01, 0.05);
  for (let i = 0; i < 8; i++)
    for (const s of [-1, 1]) {
      const pin = new THREE.Mesh(pinGeo, m.pin);
      pin.position.set(-0.69 + i * 0.04, 0.03, 0.25 + s * 0.2);
      g.add(pin);
    }
  // power stage: 6 MOSFETs (TO-220) on a finned aluminium heatsink
  const sink = new THREE.Group();
  sink.add(new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.1, 0.22), m.alu));
  for (let i = 0; i < 9; i++) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.38, 0.016), m.alu);
    fin.position.set(0, 0.24, -0.1 + i * 0.025);
    sink.add(fin);
  }
  sink.position.set(0.45, 0.08, -0.45);
  g.add(sink);
  for (let i = 0; i < 6; i++) {
    const fet = new THREE.Group();
    const tab = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 0.012), m.pin);
    tab.position.set(0, 0.14, -0.02);
    fet.add(new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.2, 0.05), m.ic), tab);
    for (let k = 0; k < 3; k++) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.1, 0.012), m.pin);
      leg.position.set(-0.035 + k * 0.035, -0.14, 0);
      fet.add(leg);
    }
    fet.position.set(0.05 + i * 0.16, 0.2, -0.29);
    g.add(fet);
  }
  for (const [x, z, h] of [[-0.85, -0.45, 0.42], [-0.6, -0.5, 0.42], [0.85, 0.4, 0.3]]) {
    const cap = new THREE.Group();
    const top = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.01, 32), m.alu);
    top.position.y = h / 2 + 0.005;
    cap.add(new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, h, 32), m.capSleeve), top);
    cap.position.set(x, h / 2 + 0.03, z);
    g.add(cap);
  }
  const choke = new THREE.Group();
  const wind = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.062, 16, 48), m.copperPlain);
  wind.scale.set(1, 1, 0.9);
  choke.add(new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.05, 16, 48), m.ferrite), wind);
  choke.rotation.x = Math.PI / 2;
  choke.position.set(0.25, 0.09, 0.42);
  g.add(choke);
  const conn = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.14, 0.12), m.connector);
  conn.position.set(-0.85, 0.09, 0.6);
  g.add(conn);
  return g;
}

// ---------------------------------------------------------------------------
// camera path
// ---------------------------------------------------------------------------

/**
 * Monotone cubic interpolation (Fritsch–Carlson) through (xs, ys): passes every key, never overshoots,
 * and keeps the slope continuous, so the camera's speed never jumps at a keyframe.
 */
function monotoneCubic(xs: number[], ys: number[]) {
  const n = xs.length;
  const d = xs.slice(0, -1).map((x, i) => (ys[i + 1] - ys[i]) / (xs[i + 1] - x));
  const m = xs.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2));
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      m[i] = t * a * d[i];
      m[i + 1] = t * b * d[i];
    }
  }
  return (x: number) => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let i = 0;
    while (x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i];
    const t = (x - xs[i]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
  };
}

type Key = { p: number; pos: [number, number, number]; look: [number, number, number] };

function cameraKeys(S: Stages, mobile: boolean): Key[] {
  const far = mobile ? 1.22 : 1; // narrow screens need a little more distance
  return [
    { p: 0, pos: [6.0 * far, 4.6, 15.5 * far], look: [0, 3.05, 0] }, // hero 3/4
    { p: S.introEnd, pos: [5.6 * far, 5.0, 15.0 * far], look: [0, 3.15, 0] },
    { p: S.riseEnd, pos: [1.0, 13.2 * far, 4.4], look: [0, 5.9, 0] }, // high above, looking down at the jar
    { p: lerp(S.riseEnd, S.diveEnd, 0.38), pos: [0.0, 9.2, 0.8], look: [0, 4.6, 0] }, // over the jar mouth
    { p: lerp(S.riseEnd, S.diveEnd, 0.7), pos: [0.0, 6.2, 0.55], look: [0, 2.4, 0] }, // inside the jar, past the blades
    { p: S.diveEnd, pos: mobile ? [0.4, 7.4, 2.4] : [0.9, 5.3, 3.2], look: [0, 1.95, 0] }, // cover gone: high 3/4 down onto the motor
    { p: S.cutawayEnd, pos: [4.2 * far, 3.3, 12.6 * far], look: [0, 2.0, 0] }, // pull back to the front
    { p: S.focusEnd, pos: [3.0 * far, 2.9, 12.1 * far], look: [0, 2.05, 0] },
    { p: 1, pos: [2.4 * far, 2.8, 11.9 * far], look: [0, 2.05, 0] }, // slow drift while holding
  ];
}

// ---------------------------------------------------------------------------
// scene
// ---------------------------------------------------------------------------

export function createMixerScene(canvas: HTMLCanvasElement, opts: { stages: Stages; palette: Palette; mobile: boolean; pixelRatio: number }) {
  const { stages: S, palette, mobile } = opts;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(opts.pixelRatio);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.localClippingEnabled = true;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; // refreshed on demand in update()

  const scene = new THREE.Scene();
  scene.environment = studioEnvironment(renderer);
  const camera = new THREE.PerspectiveCamera(28, 1, 0.03, 120);

  // lights: soft key with shadows, cool rim, brand-red kicker, motor spotlight
  const key = new THREE.DirectionalLight('#fff3e6', 1.6);
  key.position.set(5, 11, 7);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  Object.assign(key.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 30 });
  key.shadow.radius = 4;
  key.shadow.bias = -0.0004;
  const rim = new THREE.DirectionalLight('#d6e4ff', 1.3);
  rim.position.set(-7, 5, -6);
  const kicker = new THREE.PointLight(palette.accent, 0, 14, 2);
  kicker.position.set(2.6, 2.2, -2.2);
  const spot = new THREE.SpotLight('#fff0d8', 0, 22, 0.38, 0.7, 1.1);
  spot.position.set(0.5, 9, 3);
  scene.add(new THREE.HemisphereLight('#ffffff', '#202024', 0.25), key, rim, kicker, spot, spot.target);

  // clipping: top cover cut (dive) and front-half section (cutaway)
  const topCut = new THREE.Plane(new THREE.Vector3(0, -1, 0), 100);
  const frontCut = new THREE.Plane(new THREE.Vector3(0, 0, -1), 100);
  const m = materials(palette, [topCut, frontCut]);

  const root = new THREE.Group();
  scene.add(root);
  const { body, dial } = buildBody(m);
  const deck = buildDeck(m);
  const { jar, lid, blades, scaleMat, glassBack } = buildJar(m);
  const { stator, height: statorH } = buildStator(m);
  const rotor = buildRotor(m);
  const topBearing = bearing(m);
  const bottomBearing = bearing(m);
  const fan = buildFan(m);
  const controller = buildController(m);

  const MOTOR_Y = 1.72;
  const motor = new THREE.Group();
  motor.position.y = MOTOR_Y;
  const rest = { topBearing: statorH / 2 + 0.24, rotor: 0, bottomBearing: -statorH / 2 - 0.24, fan: -statorH / 2 - 0.62, controller: -MOTOR_Y + 0.42 };
  const explode = { topBearing: 1.6, rotor: 1.0, bottomBearing: -0.55, fan: -0.85, controller: -1.3 };
  topBearing.position.y = rest.topBearing;
  bottomBearing.position.y = rest.bottomBearing;
  fan.position.y = rest.fan;
  controller.position.y = rest.controller;
  motor.add(stator, rotor, topBearing, bottomBearing, fan, controller);
  root.add(body, deck, jar, motor);

  // floor: real soft shadows + a contact shadow for weight; glow behind the motor
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: 0.42 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const contact = new THREE.Mesh(new THREE.PlaneGeometry(6.4, 5.2), new THREE.MeshBasicMaterial({ map: radial('rgba(0,0,0,0.7)', 'rgba(0,0,0,0)'), transparent: true, depthWrite: false }));
  contact.rotation.x = -Math.PI / 2;
  contact.position.y = 0.005;
  scene.add(contact);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: radial('rgba(255,150,90,0.95)', 'rgba(227,30,36,0)'), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  glow.position.set(0, MOTOR_Y, -2.4);
  glow.scale.set(7.5, 7.5, 1);
  scene.add(glow);

  const anchorDefs: { id: string; obj: THREE.Object3D; local: THREE.Vector3 }[] = [
    { id: 'bearing', obj: topBearing, local: new THREE.Vector3(0.31, 0, 0.05) },
    { id: 'rotor', obj: rotor, local: new THREE.Vector3(0.47, 0.15, 0.08) },
    { id: 'windings', obj: stator, local: new THREE.Vector3(0.75, -0.1, 0.32) },
    { id: 'fan', obj: fan, local: new THREE.Vector3(0.6, 0.05, 0.12) },
    { id: 'controller', obj: controller, local: new THREE.Vector3(0.98, 0.25, -0.4) },
  ];

  const keys = cameraKeys(S, mobile);
  const posCurve = new THREE.CatmullRomCurve3(keys.map(k => new THREE.Vector3(...k.pos)), false, 'centripetal');
  const lookCurve = new THREE.CatmullRomCurve3(keys.map(k => new THREE.Vector3(...k.look)), false, 'centripetal');
  const camU = monotoneCubic(keys.map(k => k.p), keys.map((_, i) => i / (keys.length - 1)));

  const shellMats: THREE.Material[] = [m.body, m.base, m.bodyInner, m.accent, m.chrome, m.brushed, m.knob];
  const dialMat = dial.material as THREE.Material;
  const jarMats: THREE.Material[] = [m.jarBlack, m.blade];
  const tmp = new THREE.Vector3();
  const look = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);
  const DOWN_UP = new THREE.Vector3(0, 0, -1);
  let width = 1;
  let height = 1;
  let shiftPx = 0;
  let shiftPy = 0;
  let spin = 0;
  let bladeSpin = 0;
  let lastT = 0;
  let shadowP = -1;
  let shadowT = 0;

  function update(p: number, t: number) {
    const dt = Math.min(0.05, Math.max(0, t - lastT));
    lastT = t;
    const rise = inOut(seg(p, S.introEnd, S.riseEnd));
    const dive = seg(p, S.riseEnd, S.diveEnd);
    const cut = inOut(seg(p, S.diveEnd, S.cutawayEnd));
    const exp = inOut(seg(p, S.diveEnd + (S.cutawayEnd - S.diveEnd) * 0.3, S.explodeEnd));
    const focus = expoOut(seg(p, S.focusStart, S.focusEnd));

    // ---- 1 · intro: idle float -------------------------------------------------------
    root.position.y = Math.sin(t * 1.2) * 0.03 * (1 - rise);
    root.rotation.y = Math.sin(t * 0.35) * 0.04 * (1 - rise);

    // ---- 2 · rise: lid lifts off ---------------------------------------------------
    const lidUp = inOut(seg(p, S.introEnd + 0.02, S.riseEnd));
    lid.position.y = 2.66 + lidUp * 2.6;
    lid.rotation.x = lidUp * 0.35;
    lid.visible = lidUp < 0.98;
    m.smoke.opacity = SMOKE_OPACITY * (1 - lidUp);

    // ---- 3 · dive: through the jar, blades spinning, top cover cut away ----------------
    bladeSpin += dt * (0.6 + 9 * Math.sin(Math.PI * clamp01(dive * 1.2)));
    blades.rotation.y = bladeSpin;
    const jarFade = inOut(seg(dive, 0.5, 0.8)); // once the camera is past the blades
    m.glass.opacity = glassBack.opacity = GLASS_OPACITY * (1 - jarFade);
    for (const mat of jarMats) fade(mat, 1 - jarFade);
    scaleMat.opacity = 1 - jarFade; // decal: always blended
    jar.visible = jarFade < 0.999;
    const coverCut = inOut(seg(dive, 0.5, 0.86)); // cover + coupling cut away before the camera reaches them
    topCut.constant = lerp(bodyTop + 2, MOTOR_Y + statorH / 2 + 0.55, coverCut); // keeps y ≤ constant

    // ---- 4 · cutaway: front half sectioned, shell ghosts, motor explodes -----------
    frontCut.constant = lerp(BODY.d, -0.05, cut);
    const ghost = 1 - 0.75 * inOut(seg(p, S.cutawayEnd - 0.04, S.explodeEnd));
    for (const mat of shellMats) fade(mat, ghost);
    dialMat.opacity = ghost;
    topBearing.position.y = rest.topBearing + explode.topBearing * exp;
    rotor.position.y = rest.rotor + explode.rotor * exp;
    bottomBearing.position.y = rest.bottomBearing + explode.bottomBearing * exp;
    fan.position.y = rest.fan + explode.fan * exp;
    controller.position.y = rest.controller + explode.controller * exp;
    motor.position.y = MOTOR_Y + exp * 0.32;

    // ---- camera along the path; "up" swings to −z when looking straight down ---------
    const u = camU(p);
    posCurve.getPoint(u, camera.position);
    lookCurve.getPoint(u, look);
    dir.subVectors(look, camera.position).normalize();
    const dn = clamp01((-dir.y - 0.7) / 0.27);
    const downness = dn * dn * (3 - 2 * dn);
    camera.up.copy(UP).lerp(DOWN_UP, downness).normalize();
    camera.lookAt(look);
    if (shiftPx || shiftPy) camera.setViewOffset(width, height, -shiftPx, -shiftPy, width, height);
    else camera.clearViewOffset();

    // ---- 5 · focus: light the motor, spin the rotor ---------------------------------
    const arrive = Math.sin(Math.PI * seg(p, S.diveEnd - 0.08, S.cutawayEnd)); // light the motor top as we reach it
    spot.intensity = 70 * Math.max(focus, arrive * 0.8);
    spot.target.position.set(0, motor.position.y, 0);
    kicker.intensity = 10 * focus;
    (glow.material as THREE.SpriteMaterial).opacity = 0.1 + 0.6 * Math.max(focus, arrive * 0.5);
    glow.position.y = motor.position.y;
    spin += dt * (0.3 + 5 * focus);
    rotor.rotation.y = spin;
    fan.rotation.y = spin;
    topBearing.rotation.y = bottomBearing.rotation.y = spin * 0.6;
    (contact.material as THREE.MeshBasicMaterial).opacity = 1 - exp * 0.5;

    // floor shadows: re-render only when the casters moved noticeably; the floor is out of view mid-dive
    const floorHidden = p > S.riseEnd + 0.02 && p < S.diveEnd;
    if (!floorHidden && (shadowP < 0 || Math.abs(p - shadowP) > 0.0015 || (p < S.introEnd && t - shadowT > 0.1))) {
      renderer.shadowMap.needsUpdate = true; // idle float: ~10 shadow updates a second is plenty
      shadowP = p;
      shadowT = t;
    }
  }

  function anchors(): Anchor[] {
    return anchorDefs.map(a => {
      a.obj.updateWorldMatrix(true, false);
      tmp.copy(a.local).applyMatrix4(a.obj.matrixWorld).project(camera);
      return { id: a.id, x: ((tmp.x + 1) / 2) * width, y: ((1 - tmp.y) / 2) * height, visible: tmp.z < 1 };
    });
  }

  function setShift(px: number, py = 0) {
    shiftPx = px;
    shiftPy = py;
  }

  function resize(w: number, h: number) {
    width = w;
    height = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.fov = w / h < 0.8 ? 40 : mobile ? 34 : 28;
    camera.updateProjectionMatrix();
  }

  function render() {
    renderer.render(scene, camera);
  }

  /** Compile opaque and transparent variants up front so the first fade never stalls a frame. */
  function warmUp() {
    const fading: THREE.Material[] = [...shellMats, ...jarMats];
    update(0, 0);
    for (const v of [true, false]) {
      for (const mat of fading) {
        mat.transparent = v;
        mat.needsUpdate = true;
      }
      renderer.compile(scene, camera);
    }
    // The GPU driver builds pipeline state lazily on the first draw of each new state combination (clipped
    // interior, exploding parts, fading shell…). Draw every phase of the timeline once now, inside this task,
    // so those costs land in page load instead of mid-scroll. Only the last frame (the start) is ever shown.
    for (const p of [0.18, 0.3, 0.38, 0.44, 0.5, 0.56, 0.6, 0.64, 0.7, 0.8, 0.9, 1]) {
      update(p, 0);
      renderer.shadowMap.needsUpdate = true;
      renderer.render(scene, camera);
    }
    shadowP = -1;
    update(0, 0);
  }

  const setPixelRatio = (r: number) => {
    renderer.setPixelRatio(r);
    renderer.setSize(width, height, false);
  };
  const pixelRatio = () => renderer.getPixelRatio();

  function dispose() {
    scene.traverse(o => (o as THREE.Mesh).geometry?.dispose());
    Object.values(m).forEach(x => x.dispose());
    scene.environment?.dispose();
    renderer.dispose();
  }

  return { update, anchors, resize, render, dispose, setShift, warmUp, setPixelRatio, pixelRatio };
}

export type MixerScene = ReturnType<typeof createMixerScene>;
