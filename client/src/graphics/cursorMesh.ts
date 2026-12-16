import * as THREE from 'three';
import {
  AttackKind,
  FLAG_DASHING,
  FLAG_DEAD,
  FLAG_SLAMMING,
  FLAG_SLIDING,
  FLAG_WALLRUN_L,
  FLAG_WALLRUN_R,
  FLAG_WORLD_SLASH,
  FLAG_WS_CHARGING,
  MAX_HP,
  MAX_OVERHEALTH_HP,
  getKillstreakTier,
} from '../../../shared/constants.js';
import type { RemotePlayerView } from '../types.js';
import { flameRamp, voidFlameRamp } from './vfx.js';
import type { RGBOut } from './vfx.js';

/**
 * Pixel-art 3D mouse-cursor meshes.
 *  - createCursorRig(): the stylised arrow (ivory face, obsidian backing, neon trim + inner core, floating stem)
 *    plus 5 purchasable cosmetic styles (Robot / Flame / Laser / Electric / Katana) toggled with setStyle().
 *  - CursorViewModel: first-person right-hand cursor-blade (+ 5s World Slash power-up animation).
 *  - RemoteCursorAvatar: floating ~1.9m cursor representing other players (neon rim shell, big nameplate).
 */

// ---------------------------------------------------------------------------
// Pixel mask + shared geometry
// ---------------------------------------------------------------------------

const MASK: readonly string[] = [
  'X..........',
  'XX.........',
  'XXX........',
  'XXXX.......',
  'XXXXX......',
  'XXXXXX.....',
  'XXXXXXX....',
  'XXXXXXXX...',
  'XXXXXXXXX..',
  'XXXXXXXXXX.',
  'XXXXXXX....',
  '....XXX....',
  '....XXX....',
  '.....XXX...',
  '.....XXX...',
  '......XXX..',
  '......XXX..',
];
const MASK_ROWS = MASK.length; // 17
const MASK_COLS = 11;
export const CURSOR_HEIGHT = 1.6;
const P = CURSOR_HEIGHT / MASK_ROWS; // pixel size

/** [firstRow, lastRow, isStem] */
const SEGMENTS: readonly [number, number, boolean][] = [
  [0, 10, false],
  [11, 12, true],
  [13, 14, true],
  [15, 16, true],
];

const FACES: readonly { n: [number, number, number]; v: [number, number, number][]; shade: number }[] = [
  { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], shade: 0.76 },
  { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]], shade: 0.64 },
  { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], shade: 0.95 },
  { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], shade: 0.42 },
  { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], shade: 1.0 },
  { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]], shade: 0.55 },
];

class BoxBuilder {
  private pos: number[] = [];
  private nor: number[] = [];
  private col: number[] = [];
  private idx: number[] = [];
  private count = 0;

  /** Axis-aligned box, optionally rotated about +Z by `rot` radians (around its own centre). */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, rot = 0): void {
    const cs = Math.cos(rot);
    const sn = Math.sin(rot);
    for (const f of FACES) {
      const base = this.count;
      for (const v of f.v) {
        const lx = v[0] * hx;
        const ly = v[1] * hy;
        this.pos.push(cx + lx * cs - ly * sn, cy + lx * sn + ly * cs, cz + v[2] * hz);
        this.nor.push(f.n[0] * cs - f.n[1] * sn, f.n[0] * sn + f.n[1] * cs, f.n[2]);
        this.col.push(f.shade, f.shade, f.shade);
      }
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      this.count += 4;
    }
  }

  build(): THREE.BufferGeometry | null {
    if (this.count === 0) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

interface SegmentGeo {
  obsidian: THREE.BufferGeometry | null;
  ivory: THREE.BufferGeometry | null;
  neon: THREE.BufferGeometry | null;
  core: THREE.BufferGeometry | null;
  /** vertical offset (units of P) between rest position and neighbour, for floating gap. */
  gap: number;
}

let sharedSegments: SegmentGeo[] | null = null;
let sharedHalo: THREE.BufferGeometry | null = null;
let sharedChargeRing: THREE.BufferGeometry | null = null;
let sharedVoidRing: THREE.BufferGeometry | null = null;
let sharedVoidShell: THREE.BufferGeometry | null = null;
let sharedStyles: StyleParts[] | null = null;

function maskAt(r: number, c: number): boolean {
  if (r < 0 || r >= MASK_ROWS || c < 0 || c >= MASK_COLS) return false;
  return MASK[r].charCodeAt(c) === 88; // 'X'
}

function buildSegments(): SegmentGeo[] {
  const out: SegmentGeo[] = [];
  SEGMENTS.forEach(([r0, r1, isStem], si) => {
    const inSeg = (r: number, c: number): boolean => r >= r0 && r <= r1 && maskAt(r, c);
    const obs = new BoxBuilder();
    const ivo = new BoxBuilder();
    const neo = new BoxBuilder();
    const cor = new BoxBuilder();
    for (let r = r0 - 1; r <= r1 + 1; r++) {
      for (let c = -1; c <= MASK_COLS; c++) {
        const filled = inSeg(r, c);
        const near = filled || inSeg(r - 1, c) || inSeg(r + 1, c) || inSeg(r, c - 1) || inSeg(r, c + 1);
        if (!near) continue;
        const x = (c + 0.5 - MASK_COLS / 2) * P;
        const y = (MASK_ROWS / 2 - r - 0.5) * P;
        // obsidian backing slab (includes 1px outline around the arrow)
        obs.box(x, y, -0.25 * P, 0.5 * P, 0.5 * P, 0.55 * P);
        if (!filled) continue;
        const edgeH = !inSeg(r, c - 1) || !inSeg(r, c + 1);
        const edgeV = !inSeg(r - 1, c) || !inSeg(r + 1, c);
        const edge = isStem ? edgeH : edgeH || edgeV;
        if (edge) {
          neo.box(x, y, -0.1 * P, 0.5 * P, 0.5 * P, 0.85 * P);
        } else {
          const isCore = !isStem && r >= 5 && r <= 8 && c >= r - 3 && c <= r - 2 && c >= 1;
          if (isCore) cor.box(x, y, 0.375 * P, 0.44 * P, 0.44 * P, 0.575 * P);
          else ivo.box(x, y, 0.2 * P, 0.5 * P, 0.5 * P, 0.4 * P);
        }
      }
    }
    out.push({
      obsidian: obs.build(),
      ivory: ivo.build(),
      neon: neo.build(),
      core: cor.build(),
      gap: si === 0 ? 0 : si * 0.28,
    });
  });
  return out;
}

function buildHalo(): THREE.BufferGeometry {
  const b = new BoxBuilder();
  const n = 12;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const big = i % 3 === 0;
    const s = big ? 0.075 : 0.04;
    b.box(Math.cos(a) * 0.85, Math.sin(a) * 0.85, 0, s, s, s);
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + 0.2;
    b.box(Math.cos(a) * 0.55, Math.sin(a) * 0.55, 0, 0.03, 0.03, 0.03);
  }
  return b.build() as THREE.BufferGeometry;
}

/** Unit-radius pixel ring (energy ring used by the World Slash charge). */
function buildChargeRing(): THREE.BufferGeometry {
  const b = new BoxBuilder();
  const n = 28;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const big = i % 7 === 0;
    const s = big ? 0.085 : 0.042;
    b.box(Math.cos(a) * 1.0, Math.sin(a) * 1.0, 0, s, s, s);
  }
  return b.build() as THREE.BufferGeometry;
}

/** Orbiting jagged void shards (World Slash holder aura on remote avatars). */
function buildVoidRing(): THREE.BufferGeometry {
  const b = new BoxBuilder();
  const n = 14;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const k = 0.55 + 0.45 * ((i * 0.618) % 1);
    b.box(Math.cos(a) * 1.0, Math.sin(a) * 1.0, ((i % 3) - 1) * 0.06, 0.035 * k, 0.12 * k, 0.035 * k, a + 0.6);
  }
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.4;
    b.box(Math.cos(a) * 0.82, Math.sin(a) * 0.82, 0, 0.05, 0.05, 0.05, a);
  }
  return b.build() as THREE.BufferGeometry;
}

// ---------------------------------------------------------------------------
// Cosmetic styles (build once, shared by every rig)
// ---------------------------------------------------------------------------

type Role = 'dark' | 'light' | 'tint' | 'hot' | 'bright' | 'glass' | 'gold';
const ROLES: readonly Role[] = ['dark', 'light', 'tint', 'hot', 'bright', 'glass', 'gold'];
type AnimPos = readonly [number, number, number];

/**
 * material role -> geometry. All coordinates live in the rig frame (face normal +Z, centred on origin).
 * Special styles (1..5) are FULL replacements of the Classic arrow: sculpted along the blade axis (DIR_X, DIR_Y).
 */
interface StyleParts {
  dark?: THREE.BufferGeometry;
  light?: THREE.BufferGeometry;
  tint?: THREE.BufferGeometry;
  hot?: THREE.BufferGeometry;
  bright?: THREE.BufferGeometry;
  glass?: THREE.BufferGeometry;
  gold?: THREE.BufferGeometry;
  /** additive neon silhouette shell (players' accent colour) so enemies stay visible; avatars only */
  rimGeo?: THREE.BufferGeometry;
  /** animated sub-groups: primary / secondary geometry, built around the group's own origin */
  animAGeo?: THREE.BufferGeometry;
  animBGeo?: THREE.BufferGeometry;
  animCGeo?: THREE.BufferGeometry;
  animAGeo2?: THREE.BufferGeometry;
  animBGeo2?: THREE.BufferGeometry;
  animCGeo2?: THREE.BufferGeometry;
  /** material role of each sub-group's primary / secondary geometry */
  animRole?: readonly [Role, Role, Role];
  animRole2?: readonly [Role, Role, Role];
  /** rest placement (s, o, z in pixel units) of each sub-group along the blade axis */
  animPos?: readonly [AnimPos, AnimPos, AnimPos];
  arcs?: THREE.BufferGeometry[];
}

const STYLE_COUNT = 6;
/** natural lean of the arrow axis (rad): direction from the body toward the tip is (-sin A, cos A). */
const LEAN = 0.41;
const DIR_X = -Math.sin(LEAN);
const DIR_Y = Math.cos(LEAN);
const NRM_X = Math.cos(LEAN);
const NRM_Y = Math.sin(LEAN);
const AXIS_DIR = new THREE.Vector3(DIR_X, DIR_Y, 0);

/**
 * Box placed along the blade axis: s = distance along (DIR_X, DIR_Y) (-8.5 pommel .. +12 tip),
 * o = sideways offset along (NRM_X, NRM_Y), z = depth; hw = half width (sideways), hh = half length (along the blade),
 * hz = half depth, all in pixel units. rotOffset tilts the box about the face normal relative to the blade axis.
 */
function sbox(b: BoxBuilder, s: number, o: number, z: number, hw: number, hh: number, hz: number, rotOffset = 0): void {
  b.box((DIR_X * s + NRM_X * o) * P, (DIR_Y * s + NRM_Y * o) * P, z * P, hw * P, hh * P, hz * P, LEAN + rotOffset);
}

/** plain pixel-unit box in the rig frame (no blade-axis alignment). */
function bbox(b: BoxBuilder, x: number, y: number, z: number, hw: number, hh: number, hz: number, rot = 0): void {
  b.box(x * P, y * P, z * P, hw * P, hh * P, hz * P, rot);
}

/** box whose long axis runs from (s0,o0) to (s1,o1) (blade-axis coordinates), `len` padding added to the span. */
function sseg(b: BoxBuilder, s0: number, o0: number, s1: number, o1: number, z: number, hw: number, hz: number, pad = 0): void {
  const ds = s1 - s0;
  const dO = o1 - o0;
  const L = Math.hypot(ds, dO);
  sbox(b, (s0 + s1) / 2, (o0 + o1) / 2, z, hw, L / 2 + pad, hz, -Math.atan2(dO, ds));
}

function hash1(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function geo(b: BoxBuilder): THREE.BufferGeometry | undefined {
  return b.build() ?? undefined;
}

// ---- 1: MECHA OVERLORD — armoured delta-chevron hull, glowing visor, scanning optic, hovering wing-pods, twin thrusters
function buildRobotParts(): StyleParts {
  const dark = new BoxBuilder();
  const light = new BoxBuilder();
  const tint = new BoxBuilder();
  const hot = new BoxBuilder();
  const bright = new BoxBuilder();
  const gold = new BoxBuilder();
  const rim = new BoxBuilder();
  // stepped delta hull
  for (let i = 0; i < 9; i++) {
    const s = -5.6 + i * 1.95;
    const hw = 5.4 * Math.pow(1 - i / 9, 0.85) + 0.7;
    sbox(dark, s, 0, 0.45, hw, 1.05, 0.7);
    sbox(light, s, 0, 1.0, Math.max(0.5, hw - 1.6), 0.8, 0.3);
    if (i > 0) {
      sbox(tint, s, hw - 0.15, 0.9, 0.34, 1.0, 0.55); // player-colour trim along both leading edges
      sbox(tint, s, -hw + 0.15, 0.9, 0.34, 1.0, 0.55);
    }
    sbox(rim, s, 0, -1.0, hw + 1.0, 1.4, 0.5);
  }
  sbox(light, 2.0, 0, 1.55, 0.55, 5.0, 0.28); // titanium spine ridge
  sbox(dark, 3.2, 0, 1.25, 2.5, 0.75, 0.35); // recessed visor frame
  sbox(hot, 3.2, 0, 1.6, 2.05, 0.2, 0.22); // glowing cyber-HUD slit
  sbox(hot, 3.9, -1.3, 1.5, 0.22, 0.26, 0.2); // HUD ticks
  sbox(hot, 3.9, 1.3, 1.5, 0.22, 0.26, 0.2);
  sbox(light, 10.4, 0, 0.8, 0.55, 1.2, 0.4); // nose spike
  sbox(hot, 11.8, 0, 0.8, 0.28, 0.45, 0.3);
  sbox(rim, 10.9, 0, -1.0, 1.4, 1.8, 0.5);
  // rear thruster housings + flaming jets
  for (const sg of [-1, 1]) {
    sbox(dark, -7.2, sg * 2.4, 0.4, 0.95, 1.3, 0.85);
    sbox(gold, -6.4, sg * 2.4, 1.05, 0.7, 0.3, 0.3);
    sbox(bright, -8.9, sg * 2.4, 0.4, 0.55, 0.75, 0.6);
    sbox(rim, -8.0, sg * 2.4, -1.0, 1.6, 2.0, 0.5);
  }
  // hovering wing-pod / rail-fin pair (anim B left, anim C right) + optic eye (anim A)
  const podBody = (sg: number): BoxBuilder => {
    const b = new BoxBuilder();
    sbox(b, 0, 0, 0.5, 1.25, 2.9, 0.8);
    sbox(b, 0.3, sg * 1.7, 0.45, 0.28, 3.8, 0.4); // rail fin
    sbox(b, -2.9, 0, 0.4, 0.7, 0.5, 0.6);
    return b;
  };
  const podGlow = (sg: number): BoxBuilder => {
    const b = new BoxBuilder();
    sbox(b, 0, -sg * 0.1, 1.25, 0.28, 2.3, 0.3);
    sbox(b, 3.3, sg * 1.7, 0.45, 0.3, 0.3, 0.4);
    return b;
  };
  const eye = new BoxBuilder();
  sbox(eye, 0, 0, 1.8, 0.5, 0.5, 0.4);
  const eyeGlow = new BoxBuilder();
  sbox(eyeGlow, 0, 0, 1.8, 0.95, 0.12, 0.2);
  return {
    dark: geo(dark),
    light: geo(light),
    tint: geo(tint),
    hot: geo(hot),
    bright: geo(bright),
    gold: geo(gold),
    rimGeo: geo(rim),
    animAGeo: geo(eye),
    animAGeo2: geo(eyeGlow),
    animBGeo: geo(podBody(-1)),
    animBGeo2: geo(podGlow(-1)),
    animCGeo: geo(podBody(1)),
    animCGeo2: geo(podGlow(1)),
    animRole: ['hot', 'dark', 'dark'],
    animRole2: ['hot', 'hot', 'hot'],
    animPos: [
      [3.2, 0, 0],
      [-1.6, -7.4, 0],
      [-1.6, 7.4, 0],
    ],
  };
}

// ---- 2: SOLAR INFERNO — volcanic obsidian greatsword split open to a molten lava core, flame crest, orbiting embers
function buildFlameParts(): StyleParts {
  const dark = new BoxBuilder();
  const tint = new BoxBuilder();
  const hot = new BoxBuilder();
  const bright = new BoxBuilder();
  const glass = new BoxBuilder();
  const rim = new BoxBuilder();
  for (let i = 0; i < 10; i++) {
    const s = -2.6 + i * 1.6;
    const t = i / 9;
    const hw = 2.5 * (1 - Math.pow(t, 2.1)) + 0.35;
    const half = Math.max(0.3, hw * 0.5);
    const jag = (hash1(i * 3.3) - 0.5) * 0.7;
    const jag2 = (hash1(i * 5.9 + 1) - 0.5) * 0.7;
    sbox(dark, s, -(0.62 + half) + jag * 0.4, 0.55, half, 0.95, 0.85); // cracked obsidian halves
    sbox(dark, s, 0.62 + half + jag2 * 0.4, 0.55, half, 0.95, 0.85);
    sbox(hot, s, 0, 0.3, 0.55, 0.98, 0.55); // lava core in the split spine
    sbox(bright, s, 0, 0.72, 0.2, 0.9, 0.3); // white-gold seam
    sbox(glass, s, 0, -0.9, hw + 1.5, 1.05, 0.5); // magma glass aura
    sbox(rim, s, 0, -1.2, hw + 2.1, 1.1, 0.5);
    if (i % 2 === 1) {
      sbox(hot, s, -(0.62 + half * 1.2), 1.05, 0.3, 0.38, 0.3, 0.6); // glowing cracks across the obsidian
      sbox(hot, s + 0.5, 0.62 + half * 1.1, 1.05, 0.3, 0.38, 0.3, -0.6);
    }
  }
  sbox(hot, 12.9, 0, 0.4, 0.45, 0.9, 0.5); // blade point
  sbox(bright, 13.1, 0, 0.8, 0.18, 0.6, 0.3);
  sbox(rim, 12.6, 0, -1.2, 1.2, 1.4, 0.5);
  // crossguard: winged volcanic spikes + player accent
  sbox(dark, -3.6, 0, 0.6, 4.2, 0.7, 0.9);
  sbox(dark, -3.6, 4.7, 0.6, 0.6, 1.4, 0.8, 0.5);
  sbox(dark, -3.6, -4.7, 0.6, 0.6, 1.4, 0.8, -0.5);
  sbox(tint, -3.6, 0, 1.4, 3.4, 0.25, 0.3);
  sbox(rim, -3.6, 0, -1.2, 5.6, 1.5, 0.5);
  // grip + lava pommel gem
  sbox(dark, -6.5, 0, 0.4, 0.75, 2.2, 0.75);
  sbox(tint, -6.5, 0, 1.0, 0.25, 1.7, 0.25);
  sbox(hot, -8.9, 0, 0.6, 0.95, 0.85, 0.85);
  sbox(rim, -7.6, 0, -1.2, 1.7, 2.8, 0.5);
  // flame crest: pulsing tongues rising off the spine (animB), built around the guard
  const crest = new BoxBuilder();
  const crestTip = new BoxBuilder();
  for (let k = 0; k < 7; k++) {
    const h = 1.6 + hash1(k * 2.7) * 2.6;
    const s = k * 1.8 - 1.4;
    const o = (hash1(k * 4.1) - 0.5) * 1.5;
    sbox(crest, s, o, 1.4 + h * 0.5, 0.5, 0.95, h * 0.5);
    sbox(crestTip, s, o, 1.4 + h, 0.3, 0.55, 0.35);
  }
  // orbiting magma ember shards (animA)
  const shards = new BoxBuilder();
  const shardCores = new BoxBuilder();
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2;
    const r = 5.2 + (k % 2) * 1.2;
    bbox(shards, Math.cos(a) * r, Math.sin(a) * r * 0.9, 1.4, 0.55, 0.55, 0.55, a);
    bbox(shardCores, Math.cos(a) * r, Math.sin(a) * r * 0.9, 1.4, 0.25, 0.25, 0.65, a);
  }
  return {
    dark: geo(dark),
    tint: geo(tint),
    hot: geo(hot),
    bright: geo(bright),
    glass: geo(glass),
    rimGeo: geo(rim),
    animAGeo: geo(shards),
    animAGeo2: geo(shardCores),
    animBGeo: geo(crest),
    animBGeo2: geo(crestTip),
    animRole: ['hot', 'hot', 'dark'],
    animRole2: ['bright', 'bright', 'dark'],
    animPos: [
      [4.5, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
  };
}

// ---- 3: PRISM HYPER-LASER — white-ceramic rail gauntlet, levitating crystal prism in counter-rotating rings, pixel laser blade
function buildLaserParts(): StyleParts {
  const dark = new BoxBuilder();
  const light = new BoxBuilder();
  const tint = new BoxBuilder();
  const hot = new BoxBuilder();
  const bright = new BoxBuilder();
  const glass = new BoxBuilder();
  const rim = new BoxBuilder();
  for (const sg of [-1, 1]) {
    sbox(light, -3.5, sg * 1.95, 0.5, 0.85, 3.9, 0.65); // ceramic rails
    sbox(dark, -3.5, sg * 1.95, 1.1, 0.45, 3.3, 0.25); // slate inlay
    sbox(tint, -3.5, sg * 1.95, 1.45, 0.2, 3.0, 0.2); // player accent line
    sbox(hot, -5.3, sg * 1.95, 1.7, 0.14, 0.9, 0.12); // LED
    sbox(rim, -3.5, sg * 1.95, -1.0, 1.9, 4.8, 0.5);
  }
  sbox(dark, -6.2, 0, 0.5, 2.8, 0.6, 0.7); // cross braces
  sbox(dark, -1.0, 0, 0.5, 2.8, 0.5, 0.7);
  sbox(light, -8.2, 0, 0.5, 1.35, 1.2, 0.7); // grip block
  sbox(tint, -8.2, 0, 1.2, 0.8, 0.3, 0.2);
  sbox(light, 0.5, 0, 0.7, 2.7, 0.5, 0.9); // emitter collar
  sbox(dark, 0.5, 0, 1.35, 1.9, 0.35, 0.4);
  sbox(rim, 0.5, 0, -1.0, 3.8, 1.5, 0.5);
  // razor pixel laser blade (hot core + glass halo + white core line) and diamond starburst tip
  sbox(hot, 9.2, 0, 0.7, 0.3, 3.9, 0.3);
  sbox(glass, 9.2, 0, 0.7, 0.95, 4.0, 0.75);
  sbox(bright, 9.2, 0, 0.7, 0.12, 4.0, 0.4);
  sbox(bright, 13.4, 0, 0.7, 0.6, 0.6, 0.6, Math.PI / 4);
  sbox(bright, 13.4, 0, 0.7, 0.12, 1.5, 0.2);
  sbox(bright, 13.4, 0, 0.7, 1.5, 0.12, 0.2);
  sbox(glass, 13.4, 0, 0.7, 1.15, 1.15, 0.9, Math.PI / 4);
  sbox(rim, 9.2, 0, -1.0, 1.3, 5.2, 0.5);
  // crystal prism (animA): stacked tumbling diamond
  const prism = new BoxBuilder();
  const prismCore = new BoxBuilder();
  bbox(prism, 0, 0, 0, 1.15, 1.15, 1.3, Math.PI / 4);
  bbox(prism, 0, 0, 0, 0.7, 0.7, 1.9, 0);
  bbox(prismCore, 0, 0, 0, 0.5, 0.5, 0.65, Math.PI / 4);
  // holographic focusing rings (animB / animC): pixel ring perpendicular to the blade axis
  const ringA = new BoxBuilder();
  const ringB = new BoxBuilder();
  const ringBoxes = (b: BoxBuilder, n: number, R: number, hs: number): void => {
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const c = Math.cos(a) * R;
      b.box(NRM_X * c * P, NRM_Y * c * P, Math.sin(a) * R * P, hs * P, hs * P, hs * P, LEAN);
    }
  };
  ringBoxes(ringA, 14, 3.7, 0.42);
  ringBoxes(ringB, 9, 2.6, 0.34);
  const ringAGlow = new BoxBuilder();
  ringBoxes(ringAGlow, 5, 3.7, 0.7);
  return {
    dark: geo(dark),
    light: geo(light),
    tint: geo(tint),
    hot: geo(hot),
    bright: geo(bright),
    glass: geo(glass),
    rimGeo: geo(rim),
    animAGeo: geo(prism),
    animAGeo2: geo(prismCore),
    animBGeo: geo(ringA),
    animBGeo2: geo(ringAGlow),
    animCGeo: geo(ringB),
    animRole: ['glass', 'glass', 'hot'],
    animRole2: ['bright', 'bright', 'hot'],
    animPos: [
      [3.4, 0, 0.5],
      [3.4, 0, 0.5],
      [3.4, 0, 0.5],
    ],
  };
}

/** jagged stepped 3D lightning chain between two rig-frame points (pixel units), z jittered for depth. */
function arcChain(
  ab: BoxBuilder,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  seed: number,
  segs: number,
  amp: number
): void {
  let px = x0;
  let py = y0;
  let pz = z0;
  const lx = x1 - x0;
  const ly = y1 - y0;
  const ll = Math.hypot(lx, ly) || 1;
  const nxp = -ly / ll;
  const nyp = lx / ll;
  for (let i = 1; i <= segs; i++) {
    const t = i / segs;
    const j = i === segs ? 0 : (hash1(seed + i * 3.7) - 0.5) * 2 * amp;
    const jz = i === segs ? 0 : (hash1(seed + i * 5.1) - 0.5) * 1.6;
    const qx = x0 + lx * t + nxp * j;
    const qy = y0 + ly * t + nyp * j;
    const qz = z0 + (z1 - z0) * t + jz;
    const sx = qx - px;
    const sy = qy - py;
    const sl = Math.hypot(sx, sy) || 1e-3;
    ab.box(((px + qx) / 2) * P, ((py + qy) / 2) * P, ((pz + qz) / 2) * P, (sl / 2) * 1.08 * P, 0.2 * P, 0.24 * P, Math.atan2(sy, sx));
    ab.box(qx * P, qy * P, qz * P, 0.3 * P, 0.3 * P, 0.3 * P, 0); // crisp elbow pixel
    px = qx;
    py = qy;
    pz = qz;
  }
}

// ---- 4: THUNDER VOLT — jagged Z-shaped pixel thunderbolt blade, Tesla coils, floating capacitor orbs, strobing arc cages
function buildElectricParts(): StyleParts {
  const dark = new BoxBuilder();
  const gold = new BoxBuilder();
  const hot = new BoxBuilder();
  const bright = new BoxBuilder();
  const tint = new BoxBuilder();
  const rim = new BoxBuilder();
  const pts: readonly (readonly [number, number])[] = [
    [-7.5, 0],
    [-3.4, 2.4],
    [0.8, -2.4],
    [4.8, 2.2],
    [8.8, -1.6],
    [12.4, 0.2],
  ];
  for (let i = 0; i < pts.length - 1; i++) {
    const [s0, o0] = pts[i];
    const [s1, o1] = pts[i + 1];
    sseg(dark, s0, o0, s1, o1, 0.5, 1.2, 0.9, 0.7); // storm-navy insulator armour
    sseg(hot, s0, o0, s1, o1, 1.2, 0.46, 0.5, 0.55); // blazing blue-white core
    sseg(tint, s0, o0, s1, o1, 1.7, 0.16, 0.2, 0.2); // player accent filament
    sseg(rim, s0, o0, s1, o1, -1.0, 2.3, 0.5, 1.3);
    for (const t of [0.28, 0.55, 0.82]) {
      // copper-gold induction coil bands wrapped round the bolt
      const cs = s0 + (s1 - s0) * t;
      const co = o0 + (o1 - o0) * t;
      sbox(gold, cs, co, 0.85, 1.65, 0.26, 1.05, -Math.atan2(o1 - o0, s1 - s0));
    }
    sbox(bright, s1, o1, 1.4, 0.55, 0.55, 0.55, Math.PI / 4); // elbow node
  }
  sbox(hot, 13.0, 0.25, 1.0, 0.4, 1.3, 0.4); // spark prongs at the tip
  sbox(hot, 12.1, 1.1, 1.0, 0.28, 0.9, 0.3, -0.6);
  sbox(hot, 12.1, -0.7, 1.0, 0.28, 0.9, 0.3, 0.6);
  sbox(bright, 14.0, 0.3, 1.2, 0.3, 0.3, 0.3, Math.PI / 4);
  sbox(dark, -8.7, 0, 0.5, 1.0, 1.0, 0.9); // pommel insulator
  sbox(gold, -8.7, 0, 1.2, 0.6, 0.4, 0.4);
  // floating Tesla capacitor orbs (anim A left, anim B right)
  const orbBody = new BoxBuilder();
  const orbHalo = new BoxBuilder();
  bbox(orbBody, 0, 0, 0, 0.85, 0.85, 0.85, Math.PI / 4);
  bbox(orbBody, 0, 0, 0, 0.5, 0.5, 1.15, 0);
  bbox(orbHalo, 0, 0, 0, 1.55, 1.55, 1.2, Math.PI / 4);
  // 5 strobing jagged lightning arc cages
  const orbL: [number, number] = [DIR_X * -1.5 + NRM_X * -5.8, DIR_Y * -1.5 + NRM_Y * -5.8];
  const orbR: [number, number] = [DIR_X * -1.5 + NRM_X * 5.8, DIR_Y * -1.5 + NRM_Y * 5.8];
  const at = (s: number, o: number): [number, number] => [DIR_X * s + NRM_X * o, DIR_Y * s + NRM_Y * o];
  const p1 = at(-3.4, 2.4);
  const p2 = at(0.8, -2.4);
  const p3 = at(4.8, 2.2);
  const tip = at(12.8, 0.2);
  const links: readonly (readonly (readonly [readonly [number, number], readonly [number, number]])[])[] = [
    [[orbL, p1], [orbR, p2]],
    [[orbL, orbR], [p2, p3]],
    [[tip, orbL], [tip, orbR]],
    [[p1, p3], [orbR, p3]],
    [[orbL, tip], [orbR, p1]],
  ];
  const arcs: THREE.BufferGeometry[] = [];
  for (let v = 0; v < links.length; v++) {
    const ab = new BoxBuilder();
    for (let l = 0; l < links[v].length; l++) {
      const [a, b] = links[v][l];
      arcChain(ab, a[0], a[1], 1.6, b[0], b[1], 1.6, v * 11.3 + l * 3.9 + 1, 8, 1.8);
    }
    const g = ab.build();
    if (g) arcs.push(g);
  }
  return {
    dark: geo(dark),
    gold: geo(gold),
    hot: geo(hot),
    bright: geo(bright),
    tint: geo(tint),
    rimGeo: geo(rim),
    animAGeo: geo(orbBody),
    animAGeo2: geo(orbHalo),
    animBGeo: geo(orbBody),
    animBGeo2: geo(orbHalo),
    animRole: ['hot', 'hot', 'dark'],
    animRole2: ['glass', 'glass', 'dark'],
    animPos: [
      [-1.5, -5.8, 0.6],
      [-1.5, 5.8, 0.6],
      [0, 0, 0],
    ],
    arcs,
  };
}

/** blade centre-line offset o(s) of the katana's gentle curve (pixel units). */
function katanaCurve(s: number): number {
  const k = Math.max(0, s - 2.4);
  return 0.03 * k * k;
}

// ---- 5: RONIN KATANA — curved stepped voxel blade, wavy hamon, gold pommel / octagonal tsuba, floating sakura petals
function buildKatanaParts(): StyleParts {
  const dark = new BoxBuilder();
  const light = new BoxBuilder();
  const tint = new BoxBuilder();
  const hot = new BoxBuilder();
  const bright = new BoxBuilder();
  const gold = new BoxBuilder();
  const rim = new BoxBuilder();
  // curved blade: stepped segments following o(s)
  const n = 8;
  const s0 = 2.4;
  const seg = 1.4;
  for (let i = 0; i < n; i++) {
    const s = s0 + i * seg + seg * 0.5;
    const o = katanaCurve(s);
    const ang = -Math.atan(0.06 * Math.max(0, s - 2.4));
    const hw = Math.max(0.35, 0.98 - i * 0.05);
    const hh = seg * 0.58;
    sbox(dark, s, o - hw * 0.55, 0.55, hw * 0.42, hh, 0.45, ang); // dark steel spine
    sbox(light, s, o, 0.8, hw * 0.5, hh, 0.38, ang); // mirror-silver flat
    sbox(hot, s, o + hw * 0.62 + 0.2 * Math.sin(i * 1.9), 0.72, 0.2, hh, 0.42, ang); // wavy crimson hamon edge
    sbox(rim, s, o, -1.0, hw + 1.0, hh + 0.2, 0.5, ang);
  }
  const tipS = s0 + n * seg + 0.6;
  sbox(light, tipS, katanaCurve(tipS) + 0.2, 0.8, 0.5, 0.9, 0.38, -0.38); // kissaki
  sbox(hot, tipS + 0.9, katanaCurve(tipS) + 0.62, 0.72, 0.2, 0.55, 0.4, -0.45);
  sbox(bright, tipS + 1.2, katanaCurve(tipS) + 0.5, 0.9, 0.16, 0.2, 0.2, -0.45);
  sbox(rim, tipS + 0.4, katanaCurve(tipS) + 0.3, -1.0, 1.4, 1.7, 0.5, -0.4);
  // habaki + octagonal glowing tsuba
  sbox(gold, 2.4, 0, 0.7, 0.85, 0.55, 0.75);
  sbox(dark, 1.4, 0, 0.7, 3.1, 0.55, 1.0);
  sbox(dark, 1.4, 3.1, 0.7, 0.55, 0.9, 1.0, 0.0);
  sbox(dark, 1.4, -3.1, 0.7, 0.55, 0.9, 1.0, 0.0);
  sbox(tint, 1.4, 3.6, 0.9, 0.35, 0.8, 1.1, 0.4);
  sbox(tint, 1.4, -3.6, 0.9, 0.35, 0.8, 1.1, -0.4);
  sbox(tint, 1.4, 0, 1.55, 2.4, 0.2, 0.3);
  sbox(gold, 1.4, 1.5, 1.6, 0.3, 0.3, 0.35);
  sbox(gold, 1.4, -1.5, 1.6, 0.3, 0.3, 0.35);
  sbox(rim, 1.4, 0, -1.0, 5.0, 1.8, 0.5);
  // diamond-wrapped indigo tsuka + gold kashira pommel
  sbox(dark, -3.0, 0, 0.55, 0.9, 4.3, 0.8);
  for (let k = 0; k < 6; k++) {
    sbox(tint, -6.2 + k * 1.3, 0, 1.1, 0.55, 0.55, 0.28, Math.PI / 4);
    sbox(light, -6.2 + k * 1.3, 0, 1.0, 0.18, 0.18, 0.3, Math.PI / 4);
  }
  sbox(gold, -7.7, 0, 0.6, 1.15, 0.75, 0.9);
  sbox(hot, -8.5, 0, 0.9, 0.35, 0.35, 0.5, Math.PI / 4);
  sbox(rim, -3.5, 0, -1.0, 1.9, 5.3, 0.5);
  // travelling glint (animated along the blade)
  sbox(bright, 0, 0, 1.15, 0.45, 0.9, 0.4);
  // floating sakura petals orbiting the blade (animA clockwise, animB counter-clockwise)
  const petalsA = new BoxBuilder();
  const petalsB = new BoxBuilder();
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    bbox(petalsA, Math.cos(a) * 5.2, Math.sin(a) * 4.6, 1.4 + (k % 2) * 0.7, 0.65, 0.35, 0.16, a + 1.0);
  }
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.6;
    bbox(petalsB, Math.cos(a) * 3.4, Math.sin(a) * 3.0, 1.2 + (k % 2) * 0.6, 0.5, 0.28, 0.14, a - 0.7);
  }
  return {
    dark: geo(dark),
    light: geo(light),
    tint: geo(tint),
    hot: geo(hot),
    bright: geo(bright),
    gold: geo(gold),
    rimGeo: geo(rim),
    animAGeo: geo(petalsA),
    animBGeo: geo(petalsB),
    animRole: ['glass', 'glass', 'dark'],
    animRole2: ['dark', 'dark', 'dark'],
    animPos: [
      [7.4, 0.9, 0],
      [7.4, 0.9, 0],
      [0, 0, 0],
    ],
  };
}

function buildStyleGeos(): StyleParts[] {
  const out: StyleParts[] = [];
  for (let i = 0; i < STYLE_COUNT; i++) out.push({});
  out[1] = buildRobotParts();
  out[2] = buildFlameParts();
  out[3] = buildLaserParts();
  out[4] = buildElectricParts();
  out[5] = buildKatanaParts();
  return out;
}

/** hot colour per style (static base; animateStyle modulates it) */
const STYLE_HOT: readonly number[] = [0xffffff, 0x38bdf8, 0xff6b00, 0xff2a85, 0x38e8ff, 0xff2a55];
/** how much taller than a plain cursor the silhouette gets (nameplate lift, world units before avatar scale) */
const STYLE_PLATE_LIFT: readonly number[] = [0, 0.34, 0.5, 0.68, 0.52, 0.66];
/** flame-aura intensity multiplier per style (flames are the Flame style's identity; muted elsewhere) */
const STYLE_AURA_MUL: readonly number[] = [1, 0.7, 1.15, 0.7, 0.45, 0.75];

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

const WHITE = new THREE.Color(0xffffff);
const C_DEEP_VOID = new THREE.Color(0x5b21b6);
const C_MAGENTA = new THREE.Color(0xe91ed4);
const C_VIOLET = new THREE.Color(0x9333ea);
const scA = new THREE.Color();
const scB = new THREE.Color();

/** World Slash charge colour ramp: deep void-purple -> blazing electric magenta -> white-hot. */
function voidChargeColor(c: number, out: THREE.Color): THREE.Color {
  if (c < 0.5) return out.copy(C_DEEP_VOID).lerp(C_MAGENTA, c * 2);
  return out.copy(C_MAGENTA).lerp(WHITE, (c - 0.5) * 2);
}

// ---------------------------------------------------------------------------
// Flame aura: a ring / cluster of pixel flame cubes riding the cursor outline
// ---------------------------------------------------------------------------

let flameCubeGeo: THREE.BoxGeometry | null = null;
const auraQ = new THREE.Quaternion();
const auraE = new THREE.Euler();
const auraP = new THREE.Vector3();
const auraS = new THREE.Vector3();
const auraM = new THREE.Matrix4();
const auraRGB: RGBOut = { r: 1, g: 1, b: 1 };

class FlameAura {
  readonly mesh: THREE.InstancedMesh;
  private readonly n: number;
  private readonly ax: Float32Array;
  private readonly ay: Float32Array;
  private readonly az: Float32Array;
  private readonly phase: Float32Array;
  private readonly rate: Float32Array;
  private readonly cube: number;
  private readonly riseLen: number;
  /** true: flames rise along +Z (viewmodel rig frame); false: rise along +Y (avatar root frame). */
  private readonly riseZ: boolean;
  private readonly mat: THREE.MeshBasicMaterial;

  /**
   * @param xSign   +1 / -1: mirror the arrow outline (the avatar rig is flipped by PI)
   * @param viewmodel layer-1 viewmodel pass, rig-frame coordinates
   */
  constructor(n: number, xSign: number, viewmodel: boolean) {
    if (!flameCubeGeo) flameCubeGeo = new THREE.BoxGeometry(1, 1, 1);
    this.n = n;
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.az = new Float32Array(n);
    this.phase = new Float32Array(n);
    this.rate = new Float32Array(n);
    this.riseZ = viewmodel;
    this.cube = viewmodel ? 0.17 : 0.15;
    this.riseLen = viewmodel ? 1.0 : 0.95;

    // arrow outline in rig units: tip (-5P, 8P); left edge down to (-5P, -2P); hypotenuse to (4P, -1P)
    const tipX = -5 * P;
    const tipY = 8 * P;
    for (let i = 0; i < n; i++) {
      const edge = i % 3;
      const frac = Math.pow(((i / 3) | 0) / Math.max(1, Math.ceil(n / 3) - 1), 1.5);
      let x = tipX;
      let y = tipY;
      if (edge === 0) {
        y = tipY - frac * 9 * P * 0.85;
      } else if (edge === 1) {
        x = tipX + frac * 9 * P * 0.85;
        y = tipY - frac * 9 * P * 0.85;
      } else {
        x = tipX + (((i * 0.37) % 1) - 0.5) * 2 * P;
        y = tipY + (((i * 0.61) % 1) - 0.3) * 2 * P;
      }
      this.ax[i] = x * xSign;
      this.ay[i] = y;
      this.az[i] = viewmodel ? 0.9 * P : 0.15 * P;
      this.phase[i] = (i * 0.6180339) % 1;
      this.rate[i] = 1.25 + ((i * 0.713) % 1) * 1.0;
    }

    this.mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.InstancedMesh(flameCubeGeo, this.mat, n);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    for (let i = 0; i < n; i++) {
      this.mesh.setColorAt(i, WHITE);
      auraM.compose(auraP.set(0, -999, 0), auraQ.identity(), auraS.set(0, 0, 0));
      this.mesh.setMatrixAt(i, auraM);
    }
    this.mesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    if (viewmodel) this.mesh.layers.set(1);
    this.mesh.visible = false;
  }

  update(nowSec: number, intensity: number, plasma: boolean, voidMode = false): void {
    if (intensity < 0.04) {
      this.mesh.visible = false;
      return;
    }
    this.mesh.visible = true;
    const inten = intensity;
    const ic = this.mesh.instanceColor;
    const rise = this.riseLen * (0.5 + 0.5 * Math.min(1, inten));
    const bright = 0.45 + 0.55 * Math.min(1, inten);
    for (let i = 0; i < this.n; i++) {
      const ph = (nowSec * this.rate[i] + this.phase[i]) % 1;
      const f = 1 - ph;
      const flick = 0.78 + 0.22 * Math.sin(nowSec * 37 + i * 4.1);
      const size = this.cube * Math.min(1.5, inten) * Math.pow(f, 0.7) * flick * Math.min(1, ph * 9 + 0.35);
      const wob = Math.sin(nowSec * 7 + i * 2.3) * 0.05 * (0.4 + ph);
      const r = ph * rise;
      if (this.riseZ) auraP.set(this.ax[i] + wob, this.ay[i] + wob * 0.6, this.az[i] + r);
      else auraP.set(this.ax[i] + wob, this.ay[i] + r, this.az[i] + wob * 0.6);
      auraE.set(i + nowSec * 3, i * 1.7 + nowSec * 4, 0);
      auraQ.setFromEuler(auraE);
      auraS.set(size, size, size);
      auraM.compose(auraP, auraQ, auraS);
      this.mesh.setMatrixAt(i, auraM);
      if (voidMode) voidFlameRamp(ph * 0.95, auraRGB);
      else flameRamp(plasma, ph * 0.95, auraRGB);
      ic?.setXYZ(i, auraRGB.r * bright, auraRGB.g * bright, auraRGB.b * bright);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (ic) ic.needsUpdate = true;
  }

  dispose(): void {
    this.mat.dispose();
    this.mesh.dispose();
  }
}

export function disposeCursorGeometries(): void {
  flameCubeGeo?.dispose();
  flameCubeGeo = null;
  if (sharedSegments) {
    for (const s of sharedSegments) {
      s.obsidian?.dispose();
      s.ivory?.dispose();
      s.neon?.dispose();
      s.core?.dispose();
    }
    sharedSegments = null;
  }
  sharedHalo?.dispose();
  sharedHalo = null;
  sharedChargeRing?.dispose();
  sharedChargeRing = null;
  sharedVoidRing?.dispose();
  sharedVoidRing = null;
  sharedVoidShell?.dispose();
  sharedVoidShell = null;
  if (sharedStyles) {
    for (const s of sharedStyles) {
      s.dark?.dispose();
      s.light?.dispose();
      s.tint?.dispose();
      s.hot?.dispose();
      s.bright?.dispose();
      s.glass?.dispose();
      s.gold?.dispose();
      s.rimGeo?.dispose();
      s.animAGeo?.dispose();
      s.animBGeo?.dispose();
      s.animCGeo?.dispose();
      s.animAGeo2?.dispose();
      s.animBGeo2?.dispose();
      s.animCGeo2?.dispose();
      if (s.arcs) for (const a of s.arcs) a.dispose();
    }
    sharedStyles = null;
  }
}

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

export interface CursorRig {
  /** Classic upright orientation: face normal +Z, arrow tip top-left, height CURSOR_HEIGHT, centred on origin. */
  readonly root: THREE.Group;
  readonly halo: THREE.Group;
  readonly height: number;
  /** currently shown cosmetic (CursorStyleId) */
  readonly styleId: number;
  setColor(hex: number): void;
  /** glow 0..1 (neon brightens toward white), flash 0..1 (whole body pops white). */
  setGlow(glow: number, flash: number): void;
  /** Bob the floating stem segments. */
  animateStem(nowSec: number, amp: number): void;
  setHaloIntensity(v: number): void;
  /** Swap the cosmetic (0 Classic, 1 Robot, 2 Flame, 3 Laser, 4 Electric, 5 Katana). No allocation after the first rig. */
  setStyle(styleId: number): void;
  /** Per-frame animation of the active cosmetic (vent flicker, electric arcs, laser colour cycle...). */
  animateStyle(nowSec: number): void;
  /** Void-violet override of the neon/core/halo colours (null/0 clears it). */
  setVoidTint(color: THREE.Color | null, amount: number): void;
  /** Spinning, converging energy rings; charge 0..1 (0 hides them), size scales the ring radius. */
  animateCharge(nowSec: number, charge: number, size?: number): void;
  /** Neon rim silhouette shell (remote avatars only), 0..1. */
  setRimIntensity(v: number): void;
  dispose(): void;
}

export function createCursorRig(colorHex: number, isViewmodel: boolean, styleId = 0): CursorRig {
  if (!sharedSegments) sharedSegments = buildSegments();
  if (!sharedHalo) sharedHalo = buildHalo();
  if (!sharedStyles) sharedStyles = buildStyleGeos();
  if (!sharedChargeRing) sharedChargeRing = buildChargeRing();

  const baseColor = new THREE.Color(colorHex);
  const tmp = new THREE.Color();
  const voidCol = new THREE.Color(0x9333ea);
  let voidAmt = 0;

  const mk = (hex: number): THREE.MeshBasicMaterial =>
    new THREE.MeshBasicMaterial({ color: hex, vertexColors: true, fog: !isViewmodel });
  const mkGlass = (hex: number, opacity: number): THREE.MeshBasicMaterial =>
    new THREE.MeshBasicMaterial({
      color: hex,
      vertexColors: true,
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
  const obsMat = mk(0x0a0a18);
  const ivoMat = mk(0xf1f5f9);
  const neoMat = mk(colorHex);
  const corMat = mk(colorHex);
  const haloMat = new THREE.MeshBasicMaterial({
    color: colorHex,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  // cosmetic style materials
  const darkMat = mk(0x1c2438);
  const lightMat = mk(0xdbe4f2);
  const goldMat = mk(0xf2c14e);
  const hotMat = mk(STYLE_HOT[1]);
  const brightMat = mk(0xffffff);
  const glassMat = mkGlass(STYLE_HOT[3], 0.4);
  const rimMat = mkGlass(colorHex, 0.7);
  const chargeMats: THREE.MeshBasicMaterial[] = [];
  for (let i = 0; i < 3; i++) chargeMats.push(mkGlass(0x9333ea, 0));

  const root = new THREE.Group();
  const stems: THREE.Group[] = [];
  const baseGroups: THREE.Group[] = [];
  const meshes: THREE.Mesh[] = [];

  sharedSegments.forEach((seg, i) => {
    const g = new THREE.Group();
    g.userData.baseY = -seg.gap * P;
    g.position.y = g.userData.baseY as number;
    const add = (geo: THREE.BufferGeometry | null, mat: THREE.Material, order: number): void => {
      if (!geo) return;
      const m = new THREE.Mesh(geo, mat);
      m.renderOrder = order;
      m.matrixAutoUpdate = true;
      meshes.push(m);
      g.add(m);
    };
    add(seg.obsidian, obsMat, 0);
    add(seg.neon, neoMat, 1);
    add(seg.ivory, ivoMat, 2);
    add(seg.core, corMat, 3);
    if (!isViewmodel && seg.obsidian) {
      // additive neon rim shell: an inflated copy of the backing silhouette tucked behind the body
      const rim = new THREE.Mesh(seg.obsidian, rimMat);
      rim.scale.set(1.3, 1.24, 1.7);
      rim.position.z = -0.9 * P;
      rim.renderOrder = 4;
      meshes.push(rim);
      g.add(rim);
    }
    root.add(g);
    baseGroups.push(g);
    if (i > 0) stems.push(g);
  });

  const halo = new THREE.Group();
  const haloMesh = new THREE.Mesh(sharedHalo, haloMat);
  haloMesh.renderOrder = 4;
  meshes.push(haloMesh);
  halo.add(haloMesh);
  halo.visible = false;
  root.add(halo);

  // converging World Slash charge rings
  const chargeGroup = new THREE.Group();
  const chargeMeshes: THREE.Mesh[] = [];
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(sharedChargeRing, chargeMats[i]);
    m.renderOrder = 7;
    m.frustumCulled = false;
    meshes.push(m);
    chargeMeshes.push(m);
    chargeGroup.add(m);
  }
  chargeGroup.visible = false;
  root.add(chargeGroup);

  // cosmetic style groups (all pre-built; setStyle only toggles visibility). Styles 1..5 FULLY replace the Classic arrow.
  const roleMat: Record<Role, THREE.MeshBasicMaterial> = {
    dark: darkMat,
    light: lightMat,
    tint: neoMat,
    hot: hotMat,
    bright: brightMat,
    glass: glassMat,
    gold: goldMat,
  };
  const roleOrder: Record<Role, number> = { dark: 1, light: 2, tint: 2, hot: 3, bright: 3, glass: 5, gold: 2 };
  const styleGroups: (THREE.Group | null)[] = [null];
  const brightMeshes: (THREE.Mesh | null)[] = [null];
  const animGroups: (THREE.Group | null)[][] = [[null, null, null]];
  const arcMeshes: THREE.Mesh[] = [];
  const posOf = (s: number, o: number, z: number, out: THREE.Vector3): THREE.Vector3 =>
    out.set((DIR_X * s + NRM_X * o) * P, (DIR_Y * s + NRM_Y * o) * P, z * P);
  for (let s = 1; s < STYLE_COUNT; s++) {
    const parts = sharedStyles[s];
    const g = new THREE.Group();
    let bm: THREE.Mesh | null = null;
    for (const role of ROLES) {
      const geoR = parts[role];
      if (!geoR) continue;
      const m = new THREE.Mesh(geoR, roleMat[role]);
      m.renderOrder = roleOrder[role];
      meshes.push(m);
      g.add(m);
      if (role === 'bright') bm = m;
    }
    if (!isViewmodel && parts.rimGeo) {
      // additive neon rim silhouette in the server-assigned player colour: enemies stay visible in 3D space
      const rm = new THREE.Mesh(parts.rimGeo, rimMat);
      rm.renderOrder = 4;
      meshes.push(rm);
      g.add(rm);
    }
    const ag: (THREE.Group | null)[] = [null, null, null];
    const primary = [parts.animAGeo, parts.animBGeo, parts.animCGeo];
    const secondary = [parts.animAGeo2, parts.animBGeo2, parts.animCGeo2];
    for (let k = 0; k < 3; k++) {
      const p1 = primary[k];
      const p2 = secondary[k];
      if (!p1 && !p2) continue;
      const ng = new THREE.Group();
      const ap = parts.animPos?.[k] ?? [0, 0, 0];
      posOf(ap[0], ap[1], ap[2], ng.position);
      ng.userData.bx = ng.position.x;
      ng.userData.by = ng.position.y;
      ng.userData.bz = ng.position.z;
      if (p1 && parts.animRole) {
        const m = new THREE.Mesh(p1, roleMat[parts.animRole[k]]);
        m.renderOrder = roleOrder[parts.animRole[k]];
        meshes.push(m);
        ng.add(m);
      }
      if (p2 && parts.animRole2) {
        const m = new THREE.Mesh(p2, roleMat[parts.animRole2[k]]);
        m.renderOrder = roleOrder[parts.animRole2[k]] + 1;
        meshes.push(m);
        ng.add(m);
      }
      g.add(ng);
      ag[k] = ng;
    }
    if (parts.arcs) {
      for (const a of parts.arcs) {
        const m = new THREE.Mesh(a, hotMat);
        m.renderOrder = 3;
        m.visible = false;
        meshes.push(m);
        arcMeshes.push(m);
        g.add(m);
      }
    }
    g.visible = false;
    root.add(g);
    styleGroups.push(g);
    brightMeshes.push(bm);
    animGroups.push(ag);
  }

  if (isViewmodel) {
    for (const m of meshes) {
      m.layers.set(1);
      m.frustumCulled = false;
    }
  } else {
    for (const m of meshes) m.frustumCulled = false;
  }

  let flashAmt = 0;
  let glowAmt = 0;
  let rimAmt = isViewmodel ? 0 : 1;
  let style = 0;
  const apply = (): void => {
    neoMat.color.copy(baseColor).lerp(WHITE, glowAmt * 0.65);
    tmp.copy(baseColor).lerp(WHITE, 0.45 + glowAmt * 0.5);
    corMat.color.copy(tmp);
    haloMat.color.copy(baseColor).lerp(WHITE, 0.25);
    obsMat.color.setHex(0x0a0a18).lerp(WHITE, flashAmt);
    ivoMat.color.setHex(0xf1f5f9).lerp(WHITE, flashAmt);
    rimMat.color.copy(baseColor).lerp(WHITE, 0.12 + glowAmt * 0.25);
    rimMat.opacity = rimAmt * (0.62 + glowAmt * 0.3);
    if (voidAmt > 0.001) {
      neoMat.color.lerp(voidCol, voidAmt);
      corMat.color.lerp(voidCol, voidAmt * 0.9);
      haloMat.color.lerp(voidCol, voidAmt);
      ivoMat.color.lerp(voidCol, voidAmt * 0.3);
      rimMat.color.lerp(voidCol, voidAmt * 0.7);
    }
    if (flashAmt > 0.01) {
      neoMat.color.lerp(WHITE, flashAmt);
      corMat.color.lerp(WHITE, flashAmt);
    }
  };
  apply();

  /** places an animated sub-group relative to its rest position (pixel units along the blade axis / depth). */
  const nudge = (g: THREE.Group | null, ds: number, dO: number, dz: number): void => {
    if (!g) return;
    g.position.set(
      (g.userData.bx as number) + (DIR_X * ds + NRM_X * dO) * P,
      (g.userData.by as number) + (DIR_Y * ds + NRM_Y * dO) * P,
      (g.userData.bz as number) + dz * P
    );
  };

  let lastNow = 0;
  const animateStyle = (nowSec: number): void => {
    lastNow = nowSec;
    const t = nowSec;
    const ag = animGroups[style] ?? animGroups[0];
    // base material colours per style (re-set every frame so void / hit-flash overrides always compose cleanly)
    switch (style) {
      case 1: {
        // MECHA OVERLORD: gunmetal-titanium hull, deep cyan cyber-HUD, amber-white jets
        darkMat.color.setHex(0x232b3b);
        lightMat.color.setHex(0xaab8cc);
        goldMat.color.setHex(0xffb347);
        hotMat.color.setHex(0x1fe6ff).lerp(WHITE, 0.18 + 0.18 * Math.sin(t * 5.5));
        const fl = 0.5 + 0.5 * Math.sin(t * 43);
        brightMat.color.copy(scA.setHex(0xff7a1a)).lerp(scB.setHex(0xfff0b0), fl).multiplyScalar(1.25);
        const bm = brightMeshes[1];
        if (bm) bm.visible = Math.sin(t * 61) > -0.75;
        // optic eye scans the visor; wing-pods hover in anti-phase
        nudge(ag[0], 0, Math.sin(t * 2.6) * 1.7, 0.3 + Math.sin(t * 5) * 0.1);
        nudge(ag[1], Math.sin(t * 1.9) * 0.9, 0, 0.5 + Math.sin(t * 2.3) * 0.9);
        nudge(ag[2], Math.sin(t * 1.9 + Math.PI) * 0.9, 0, 0.5 + Math.sin(t * 2.3 + Math.PI) * 0.9);
        if (ag[1]) ag[1].rotation.z = Math.sin(t * 1.7) * 0.08;
        if (ag[2]) ag[2].rotation.z = -Math.sin(t * 1.7) * 0.08;
        break;
      }
      case 2: {
        // SOLAR INFERNO: volcanic obsidian + roaring lava
        darkMat.color.setHex(0x1b0b12);
        lightMat.color.setHex(0xffd9a0);
        const k = 0.5 + 0.5 * Math.sin(t * 13);
        hotMat.color.copy(scA.setHex(0xff4d00)).lerp(scB.setHex(0xffd23a), k).multiplyScalar(1.2);
        brightMat.color.copy(scA.setHex(0xfff3c4)).lerp(WHITE, 0.5 + 0.5 * Math.sin(t * 9)).multiplyScalar(1.15);
        glassMat.color.copy(scA.setHex(0xff3a00)).lerp(scB.setHex(0xff9a1a), 0.5 + 0.5 * Math.sin(t * 7.3));
        glassMat.opacity = 0.34 + 0.16 * Math.sin(t * 9.1);
        const crest = ag[1];
        if (crest) {
          // pulsing flame-crest tongues
          const pulse = 0.78 + 0.34 * Math.sin(t * 11) + 0.12 * Math.sin(t * 23.7);
          crest.scale.set(1, 0.92 + 0.12 * Math.sin(t * 17), pulse);
          crest.rotation.z = Math.sin(t * 6) * 0.03;
        }
        const emb = ag[0];
        if (emb) {
          emb.rotation.z = t * 2.3;
          emb.position.z = (emb.userData.bz as number) + Math.sin(t * 3.1) * 0.5 * P;
        }
        break;
      }
      case 3: {
        // PRISM HYPER-LASER: white ceramic + slate, chromatic magenta/cyan
        darkMat.color.setHex(0x364055);
        lightMat.color.setHex(0xf2f6fb);
        const k = 0.5 + 0.5 * Math.sin(t * 3.2);
        hotMat.color.copy(scA.setHex(0xff2a85)).lerp(scB.setHex(0x00f5ff), k).multiplyScalar(1.5);
        brightMat.color.setHex(0xffffff).multiplyScalar(1.2);
        glassMat.color.copy(scA.setHex(0x00f5ff)).lerp(scB.setHex(0xff2a85), k).multiplyScalar(0.8);
        glassMat.opacity = 0.4 + 0.18 * Math.sin(t * 11);
        const prism = ag[0];
        if (prism) {
          prism.rotation.set(t * 0.9, t * 1.7, t * 0.5);
          prism.position.z = (prism.userData.bz as number) + Math.sin(t * 2.2) * 0.45 * P;
        }
        if (ag[1]) ag[1].quaternion.setFromAxisAngle(AXIS_DIR, t * 2.4);
        if (ag[2]) ag[2].quaternion.setFromAxisAngle(AXIS_DIR, -t * 3.1);
        break;
      }
      case 4: {
        // THUNDER VOLT: storm-navy insulator, copper-gold coils, blue-white core
        darkMat.color.setHex(0x111a3d);
        goldMat.color.setHex(0xd9893a);
        hotMat.color.copy(scA.setHex(0x38e8ff)).lerp(WHITE, 0.4 + 0.4 * Math.sin(t * 50)).multiplyScalar(1.3);
        brightMat.color.copy(scA.setHex(0xffe27a)).lerp(WHITE, 0.5 + 0.5 * Math.sin(t * 61)).multiplyScalar(1.3);
        glassMat.color.setHex(0x38bdf8);
        glassMat.opacity = 0.34 + 0.2 * Math.sin(t * 37);
        // floating Tesla capacitor orbs levitate in anti-phase
        nudge(ag[0], Math.sin(t * 2.2) * 0.6, Math.sin(t * 1.5) * 0.4, Math.sin(t * 3.1) * 0.6);
        nudge(ag[1], Math.sin(t * 2.2 + Math.PI) * 0.6, Math.sin(t * 1.5 + Math.PI) * 0.4, Math.sin(t * 3.1 + Math.PI) * 0.6);
        const s1 = 1 + 0.14 * Math.sin(t * 28);
        if (ag[0]) ag[0].scale.setScalar(s1);
        if (ag[1]) ag[1].scale.setScalar(2 - s1);
        // 5 pre-built lightning arc cages strobe rapidly across the blade & prongs
        const idx = ((t * 24) | 0) % arcMeshes.length;
        const idx2 = (idx + 2 + (((t * 7) | 0) % 2)) % arcMeshes.length;
        const quiet = Math.sin(t * 37.3) > 0.86;
        for (let i = 0; i < arcMeshes.length; i++) arcMeshes[i].visible = !quiet && (i === idx || i === idx2);
        break;
      }
      case 5: {
        // RONIN KATANA: indigo / dark-steel, mirror silver, gold, crimson-violet hamon, sakura-pink petals
        darkMat.color.setHex(0x1d2150);
        lightMat.color.setHex(0xe6ecf8);
        goldMat.color.setHex(0xf2c14e);
        hotMat.color.copy(scA.setHex(0xff2a55)).lerp(scB.setHex(0xa855f7), 0.5 + 0.5 * Math.sin(t * 4.1)).multiplyScalar(1.35);
        brightMat.color.setHex(0xffffff).multiplyScalar(1.15);
        glassMat.color.setHex(0xff8fb8);
        glassMat.opacity = 0.62 + 0.18 * Math.sin(t * 3.3);
        const bm = brightMeshes[5];
        if (bm) {
          // glint sweeps cleanly up the curved blade, then resets
          const ph = (t * 0.85) % 1;
          const sPos = 3.0 + ph * 10.5;
          bm.position.set((DIR_X * sPos + NRM_X * katanaCurve(sPos)) * P, (DIR_Y * sPos + NRM_Y * katanaCurve(sPos)) * P, 0);
          bm.scale.setScalar(Math.sin(ph * Math.PI) * 0.9 + 0.1);
        }
        if (ag[0]) {
          ag[0].rotation.z = t * 0.8;
          ag[0].position.z = (ag[0].userData.bz as number) + Math.sin(t * 1.9) * 0.6 * P;
        }
        if (ag[1]) {
          ag[1].rotation.z = -t * 1.15;
          ag[1].position.z = (ag[1].userData.bz as number) + Math.sin(t * 2.4 + 1) * 0.5 * P;
        }
        break;
      }
      default:
        return;
    }
    // World Slash violet override + hit flash compose on top of the style palette
    if (voidAmt > 0.001) {
      hotMat.color.lerp(voidCol, voidAmt * 0.75);
      glassMat.color.lerp(voidCol, voidAmt * 0.7);
      brightMat.color.lerp(voidCol, voidAmt * 0.35);
      darkMat.color.lerp(voidCol, voidAmt * 0.18);
      lightMat.color.lerp(voidCol, voidAmt * 0.3);
      goldMat.color.lerp(voidCol, voidAmt * 0.4);
    }
    if (flashAmt > 0.01) {
      darkMat.color.lerp(WHITE, flashAmt);
      lightMat.color.lerp(WHITE, flashAmt);
      goldMat.color.lerp(WHITE, flashAmt);
      hotMat.color.lerp(WHITE, flashAmt);
      brightMat.color.lerp(WHITE, flashAmt);
    }
  };

  const setStyle = (id: number): void => {
    const s = id >= 0 && id < STYLE_COUNT ? id | 0 : 0;
    if (s === style) return;
    style = s;
    // Classic arrow shows ONLY for style 0: special cursors are full-replacement sculpted silhouettes
    for (const g of baseGroups) g.visible = s === 0;
    for (let i = 1; i < STYLE_COUNT; i++) {
      const g = styleGroups[i];
      if (g) g.visible = i === s;
    }
    for (let i = 0; i < arcMeshes.length; i++) arcMeshes[i].visible = false;
    hotMat.color.setHex(STYLE_HOT[s] ?? 0xffffff);
    apply();
    animateStyle(lastNow);
  };
  if (styleId > 0) setStyle(styleId);

  return {
    root,
    halo,
    height: CURSOR_HEIGHT,
    get styleId(): number {
      return style;
    },
    setColor(hex: number): void {
      baseColor.setHex(hex);
      apply();
    },
    setGlow(glow: number, flash: number): void {
      if (Math.abs(glow - glowAmt) < 0.004 && Math.abs(flash - flashAmt) < 0.004) return;
      glowAmt = glow;
      flashAmt = flash;
      apply();
    },
    animateStem(nowSec: number, amp: number): void {
      for (let i = 0; i < stems.length; i++) {
        const g = stems[i];
        const ph = nowSec * 2.4 + i * 1.3;
        g.position.y = (g.userData.baseY as number) + Math.sin(ph) * amp * P;
        g.position.z = Math.cos(ph * 0.8) * amp * 0.6 * P;
        g.rotation.z = Math.sin(ph * 0.7) * 0.05 * amp;
      }
    },
    setHaloIntensity(v: number): void {
      halo.visible = v > 0.02;
      haloMat.opacity = Math.min(1, 0.25 + v * 0.75);
    },
    setStyle,
    animateStyle,
    setVoidTint(color: THREE.Color | null, amount: number): void {
      const a = color ? Math.max(0, Math.min(1, amount)) : 0;
      if (color) voidCol.copy(color);
      if (a === 0 && voidAmt === 0) return;
      voidAmt = a;
      apply();
    },
    animateCharge(nowSec: number, charge: number, size = 1): void {
      if (charge < 0.02) {
        chargeGroup.visible = false;
        return;
      }
      chargeGroup.visible = true;
      for (let i = 0; i < 3; i++) {
        const ph = (nowSec * (0.55 + charge * 1.5) + i / 3) % 1;
        const sc = (2.2 - ph * 1.85) * size;
        const m = chargeMeshes[i];
        const dir = i % 2 === 0 ? 1 : -1;
        m.scale.setScalar(sc);
        m.rotation.set(
          0.9 + i * 0.55 + Math.sin(nowSec * 1.7 + i) * 0.2,
          nowSec * (2.5 + i) * (1 + charge * 3) * dir,
          nowSec * (1.5 + i * 0.7) * -dir * (1 + charge * 2)
        );
        const mat = chargeMats[i];
        mat.opacity = Math.sin(ph * Math.PI) * (0.3 + 0.7 * charge);
        mat.color.copy(voidCol).lerp(WHITE, i === 2 ? 0.35 : ph * 0.3);
      }
    },
    setRimIntensity(v: number): void {
      if (isViewmodel) return;
      rimAmt = v;
      apply();
    },
    dispose(): void {
      obsMat.dispose();
      ivoMat.dispose();
      neoMat.dispose();
      corMat.dispose();
      haloMat.dispose();
      darkMat.dispose();
      lightMat.dispose();
      goldMat.dispose();
      hotMat.dispose();
      brightMat.dispose();
      glassMat.dispose();
      rimMat.dispose();
      for (const m of chargeMats) m.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// First-person view-model
// ---------------------------------------------------------------------------

export interface ViewModelInput {
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  grounded: boolean;
  sliding: boolean;
  wallrunSide: -1 | 0 | 1;
  dashing: boolean;
  slamming: boolean;
  dead: boolean;
  rmbCharge: number;
  /** current killstreak; drives the flaming blade aura (getKillstreakTier(streak).flameLevel). */
  streak?: number;
  /** holding the World Slash power-up: void-violet pulses on the blade. */
  hasWorldSlash?: boolean;
  /** 0..1 progress of the 5s World Slash charge (ultimate cleave power-up animation). */
  worldSlashCharge?: number;
  /** CursorStyleId of the equipped cosmetic (omit to keep the style set with setStyle()). */
  cursorStyle?: number;
  /** True while Prism Hyper-Laser continuous RMB beam is firing. */
  laserFiring?: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function easeOutCubic(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}
function easeOutQuad(t: number): number {
  return 1 - (1 - t) * (1 - t);
}
function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

const ATTACK_DURATION: Record<number, number> = {
  [AttackKind.Slash1]: 0.26,
  [AttackKind.Slash2]: 0.26,
  [AttackKind.Slash3]: 0.4,
  [AttackKind.FlashWave]: 0.34,
  [AttackKind.Uppercut]: 0.36,
  [AttackKind.FlashSlam]: 0.46,
  [AttackKind.FlashNova]: 0.55,
  [AttackKind.WorldSlash]: 0.62,
};

const VM_SCALE = 0.3;
const REST_X = 0.36;
const REST_Y = -0.33;
const REST_Z = -0.68;

export class CursorViewModel {
  /** Add to the camera: camera.add(vm.root). The camera itself must be in the scene. */
  readonly root = new THREE.Group();
  private readonly swing = new THREE.Group();
  private readonly rig: CursorRig;
  private readonly aura: FlameAura;
  private readonly voidCol = new THREE.Color(0x9333ea);

  // smoothed state channels
  private sx = 0;
  private sy = 0;
  private sz = 0;
  private srx = 0;
  private sry = 0;
  private srz = 0;
  private sScale = 1;
  private lagX = 0;
  private lagY = 0;
  private lagZ = 0;
  private bobPhase = 0;
  private dashE = 0;
  private slamE = 0;
  private slideE = 0;
  private wallE = 0;
  private chargeE = 0;
  private haloSpin = 0;
  private wsE = 0;
  private wscE = 0;
  private styleId = 0;

  // attack state
  private atkKind = -1;
  private atkT = 0;
  private atkDur = 0.3;
  private atkCharge = 0;
  private atkFlash = 0;

  constructor(colorHex: number, styleId = 0) {
    this.rig = createCursorRig(colorHex, true, styleId);
    this.styleId = this.rig.styleId;
    this.root.position.set(REST_X, REST_Y, REST_Z);
    this.root.rotation.order = 'YXZ';
    this.swing.rotation.order = 'YXZ';

    // orient: arrow tip -> forward (-Z), face up/in toward the camera
    const lay = new THREE.Group();
    lay.rotation.x = -Math.PI / 2 + 0.12;
    const tilt = new THREE.Group();
    tilt.rotation.z = -0.41; // cancel the arrow's natural lean so the tip points straight along the blade axis
    tilt.add(this.rig.root);
    lay.add(tilt);
    lay.rotation.z = 0.35; // roll the face toward the screen centre
    this.rig.root.scale.setScalar(VM_SCALE);
    // flaming blade aura: 14 layer-1 pixel flame cubes, same frame as the rig
    this.aura = new FlameAura(14, 1, true);
    this.aura.mesh.scale.setScalar(VM_SCALE);
    tilt.add(this.aura.mesh);
    this.swing.add(lay);
    this.root.add(this.swing);
    this.root.traverse((o) => o.layers.set(1));
    this.aura.mesh.layers.set(1);
    this.root.layers.set(1);
    this.swing.layers.set(1);
    lay.layers.set(1);
    tilt.layers.set(1);
  }

  setColor(hex: number): void {
    this.rig.setColor(hex);
  }

  /** Equip a cursor cosmetic (CursorStyleId 0..5). */
  setStyle(styleId: number): void {
    this.rig.setStyle(styleId);
    this.styleId = this.rig.styleId;
  }

  triggerAttack(kind: number, charge = 0): void {
    this.atkKind = kind;
    this.atkT = 0;
    this.atkCharge = clamp(charge, 0, 1);
    this.atkDur = ATTACK_DURATION[kind] ?? 0.3;
    this.atkFlash = 1;
  }

  update(dt: number, nowSec: number, inp: ViewModelInput): void {
    if (inp.dead) {
      this.root.visible = false;
      return;
    }
    this.root.visible = true;
    if (inp.cursorStyle !== undefined && inp.cursorStyle !== this.styleId) this.setStyle(inp.cursorStyle);

    const sinY = Math.sin(inp.yaw);
    const cosY = Math.cos(inp.yaw);
    // forward = (-sin, -cos); right = (cos, -sin)
    const fwdV = -inp.vx * sinY - inp.vz * cosY;
    const strV = inp.vx * cosY - inp.vz * sinY;
    const speed = Math.hypot(inp.vx, inp.vz);

    const k = (rate: number): number => 1 - Math.exp(-rate * dt);

    // ---- state envelopes
    this.dashE += ((inp.dashing ? 1 : 0) - this.dashE) * k(inp.dashing ? 28 : 10);
    this.slamE += ((inp.slamming ? 1 : 0) - this.slamE) * k(14);
    this.slideE += ((inp.sliding ? 1 : 0) - this.slideE) * k(12);
    this.wallE += (inp.wallrunSide - this.wallE) * k(10);
    this.chargeE += (clamp(inp.rmbCharge, 0, 1) - this.chargeE) * k(16);
    const wsc = clamp(inp.worldSlashCharge ?? 0, 0, 1);
    const hasWs = inp.hasWorldSlash === true || wsc > 0;
    this.wsE += ((hasWs ? 1 : 0) - this.wsE) * k(6);
    this.wscE += (wsc - this.wscE) * k(wsc > this.wscE ? 12 : 24);
    const W = this.wscE;
    const W2 = W * W;

    // ---- bob
    const moving = inp.grounded && speed > 1 ? clamp(speed / 14, 0.2, 1.6) : 0;
    this.bobPhase += dt * (5 + speed * 0.35) * (moving > 0 ? 1 : 0.2);
    const bobAmp = moving * (inp.sliding ? 0.2 : 1);
    const bobX = Math.sin(this.bobPhase) * 0.012 * bobAmp;
    const bobY = Math.abs(Math.cos(this.bobPhase)) * 0.016 * bobAmp - 0.008 * bobAmp;
    const idleY = Math.sin(nowSec * 1.9) * 0.006;
    const idleRz = Math.sin(nowSec * 1.3) * 0.02;

    // ---- velocity lag / sway
    this.lagX += (-strV * 0.0022 - this.lagX) * k(9);
    this.lagY += (-inp.vy * 0.0016 - this.lagY) * k(9);
    this.lagZ += (fwdV * 0.0007 - this.lagZ) * k(9);
    const lx = clamp(this.lagX, -0.09, 0.09);
    const ly = clamp(this.lagY, -0.08, 0.08);
    const lz = clamp(this.lagZ, -0.05, 0.08);

    // ---- targets
    let tx = bobX + idleRz * 0.5 + lx;
    let ty = bobY + idleY + ly;
    let tz = lz;
    let trx = -ly * 1.5;
    let tryy = lx * -1.2;
    let trz = clamp(-strV * 0.0035, -0.14, 0.14) + idleRz;
    let ts = 1;

    // wallrun: lift & roll toward the wall
    trz += this.wallE * -0.38;
    tx += this.wallE * 0.05;
    ty += Math.abs(this.wallE) * 0.03;
    // slide: drop low, tilt forward
    ty -= this.slideE * 0.09;
    trx -= this.slideE * 0.28;
    trz -= this.slideE * 0.35;
    tz -= this.slideE * 0.05;
    // dash: thrust forward
    tz -= this.dashE * 0.26;
    trx += this.dashE * 0.12;
    ts += this.dashE * 0.12;
    // slam: dive tilt
    trx -= this.slamE * 0.95;
    ty -= this.slamE * 0.06;
    tz -= this.slamE * 0.08;
    // RMB charge: pull back, tremble
    const c = this.chargeE;
    tz += c * 0.15;
    tx -= c * 0.14;
    ty += c * 0.03;
    trz += c * 0.5;
    tryy += c * 0.25;
    ts += c * 0.1;
    if (c > 0.05) {
      tx += (Math.random() - 0.5) * 0.006 * c;
      ty += (Math.random() - 0.5) * 0.006 * c;
    }
    if (inp.laserFiring) {
      // Prism Hyper-Laser recoil lock & overdrive shimmer
      tx -= 0.08;
      ty += 0.03;
      tz -= 0.14;
      trx -= 0.08;
      ts += 0.09;
      tx += (Math.random() - 0.5) * 0.009;
      ty += (Math.random() - 0.5) * 0.009;
      this.atkFlash = Math.max(this.atkFlash, 0.35);
    }
    // WORLD SLASH power-up: the blade levitates in toward centre-right, rises like an ultimate cleave,
    // swells and (below, post-smoothing) vibrates harder as the 5s charge completes
    if (W > 0.004) {
      tx -= W * 0.24;
      ty += W * 0.2 + W2 * 0.05 + Math.sin(nowSec * 2.3) * 0.012 * W;
      tz -= W * 0.02 + W2 * 0.03;
      trx += W * 0.55 + W2 * 0.45;
      tryy -= W * 0.18;
      trz -= W * 0.3;
      ts += W * 0.22 + W2 * 0.18;
    }

    // ---- attack overlay
    let ax = 0;
    let ay = 0;
    let az = 0;
    let arx = 0;
    let ary = 0;
    let arz = 0;
    let aScale = 0;
    if (this.atkKind >= 0) {
      this.atkT += dt / this.atkDur;
      if (this.atkT >= 1) {
        this.atkKind = -1;
      } else {
        const t = this.atkT;
        // s: -1 (wind-up) .. +1 (strike end) .. 0 (rest)
        let s: number;
        if (t < 0.22) s = -easeOutQuad(t / 0.22);
        else if (t < 0.5) s = -1 + 2 * easeOutCubic((t - 0.22) / 0.28);
        else s = 1 - easeInOut((t - 0.5) / 0.5);
        const sPos = s > 0 ? s : 0;
        const sNeg = s < 0 ? -s : 0;
        const amp = 1 + this.atkCharge * 0.45;
        switch (this.atkKind) {
          case AttackKind.Slash1: // diagonal R -> L, descending
            ax = -0.36 * s;
            ay = -0.15 * s;
            az = -0.12 * sPos;
            ary = 0.95 * s;
            arz = -0.9 * s;
            arx = 0.25 * s;
            break;
          case AttackKind.Slash2: // diagonal L -> R, rising
            ax = 0.36 * s;
            ay = 0.13 * s;
            az = -0.12 * sPos;
            ary = -0.95 * s;
            arz = 0.9 * s;
            arx = -0.2 * s;
            break;
          case AttackKind.Slash3: {
            // twin X-cross lunge
            const p = easeInOut(t);
            const cs = Math.cos(p * Math.PI * 2);
            const sn = Math.sin(p * Math.PI * 2);
            ax = 0.36 * cs - 0.0;
            ay = -0.14 * sn;
            az = -0.5 * Math.sin(p * Math.PI);
            ary = -0.95 * cs;
            arz = -0.85 * sn;
            arx = 0.3 * Math.sin(p * Math.PI);
            aScale = 0.1 * Math.sin(p * Math.PI);
            break;
          }
          case AttackKind.FlashWave: // thrust & release
            az = 0.3 * sNeg - 0.52 * sPos * amp;
            arx = 0.22 * sNeg - 0.1 * sPos;
            ax = -0.05 * sNeg;
            aScale = 0.22 * sPos;
            break;
          case AttackKind.Uppercut:
            ay = -0.28 * sNeg + 0.4 * sPos * amp;
            arx = -0.3 * sNeg + 1.0 * sPos * amp;
            az = -0.14 * sPos;
            arz = 0.2 * s;
            break;
          case AttackKind.FlashSlam:
            ay = 0.36 * sNeg - 0.4 * sPos;
            arx = 0.9 * sNeg - 1.2 * sPos;
            az = 0.12 * sNeg - 0.24 * sPos;
            aScale = 0.2 * sPos;
            break;
          case AttackKind.FlashNova: {
            const spin = t < 0.2 ? 0 : easeOutCubic(Math.min(1, (t - 0.2) / 0.55));
            ary = spin * Math.PI * 2;
            az = 0.2 * sNeg;
            ay = 0.04 * Math.sin(t * Math.PI);
            aScale = 0.26 * Math.sin(Math.min(1, t * 1.3) * Math.PI);
            break;
          }
          case AttackKind.WorldSlash: // ultimate overhead cleave
            ay = 0.2 * sNeg - 0.34 * sPos;
            arx = 0.7 * sNeg - 1.75 * sPos;
            arz = -0.35 * s;
            az = 0.1 * sNeg - 0.36 * sPos;
            aScale = 0.34 * sPos;
            break;
          default:
            break;
        }
      }
    }
    this.atkFlash = Math.max(0, this.atkFlash - dt * 6);

    // ---- smooth base state toward target, add attack overlay (already smooth by construction)
    const kb = k(18);
    this.sx += (tx - this.sx) * kb;
    this.sy += (ty - this.sy) * kb;
    this.sz += (tz - this.sz) * kb;
    this.srx += (trx - this.srx) * kb;
    this.sry += (tryy - this.sry) * kb;
    this.srz += (trz - this.srz) * kb;
    this.sScale += (ts - this.sScale) * kb;

    // charge tremble: post-smoothing so the high-frequency shake survives; faster & stronger toward 1.0
    let vibX = 0;
    let vibY = 0;
    let vibZ = 0;
    let vibRz = 0;
    if (W > 0.02) {
      const amp = W * 0.0035 + W2 * W * 0.016;
      const vf = 38 + W * 150;
      vibX = Math.sin(nowSec * vf) * amp;
      vibY = Math.sin(nowSec * vf * 1.31 + 1.7) * amp;
      vibZ = Math.sin(nowSec * vf * 0.77 + 3.1) * amp * 0.6;
      vibRz = Math.sin(nowSec * vf * 1.13 + 0.4) * amp * 3.2;
    }

    this.root.position.set(REST_X + this.sx + vibX, REST_Y + this.sy + vibY, REST_Z + this.sz + vibZ);
    this.root.rotation.set(this.srx, this.sry, this.srz + vibRz);
    this.swing.position.set(ax, ay, az);
    this.swing.rotation.set(arx, ary, arz);
    this.swing.scale.setScalar(this.sScale + aScale);

    // ---- glow / halo
    const glow = Math.max(this.dashE * 0.6, c * 0.9, this.atkKind >= 0 ? 0.55 : 0, this.slamE * 0.5, W * (0.45 + 0.5 * W));
    this.rig.setGlow(clamp(glow, 0, 1), this.atkFlash * 0.12 + W2 * W2 * 0.4);
    this.rig.animateStem(nowSec, 0.5 + speed * 0.01 + c * 0.6 + W * 0.9);
    this.rig.animateStyle(nowSec);
    this.haloSpin += dt * (6 + c * 26 + W * 40);
    const haloI = Math.max(c, this.atkKind === AttackKind.FlashNova ? 1 : 0, W * 0.9);
    this.rig.setHaloIntensity(haloI);
    if (haloI > 0.02) {
      this.rig.halo.rotation.z = this.haloSpin;
      this.rig.halo.rotation.x = Math.sin(this.haloSpin * 0.37) * 0.35;
      this.rig.halo.scale.setScalar(0.5 + haloI * 0.9);
    }

    // ---- void tint: ominous violet pulses while holding the power-up; purple -> magenta -> white-hot while charging
    voidChargeColor(W > 0.004 ? 0.12 + W * 0.88 : 0.05, this.voidCol);
    const holdAmt = this.wsE * (0.34 + 0.14 * Math.sin(nowSec * 3.4));
    const tintAmt = clamp(Math.max(holdAmt, W * (0.55 + 0.45 * W)), 0, 1);
    this.rig.setVoidTint(tintAmt > 0.003 ? this.voidCol : null, tintAmt);
    this.rig.animateCharge(nowSec, W, 0.7);

    // ---- flaming blade aura: grows with killstreak, speed, charge, dash and attacks
    const flameLevel = getKillstreakTier(inp.streak ?? 0).flameLevel;
    const speedN = clamp(speed / 32, 0, 1);
    let inten =
      0.2 +
      flameLevel * 0.17 +
      speedN * 0.3 +
      c * 0.55 +
      this.dashE * 0.5 +
      (this.atkKind >= 0 ? 0.55 : 0) +
      this.atkFlash * 0.3 +
      this.slamE * 0.35 +
      this.wsE * 0.3 +
      W * 1.15;
    inten *= STYLE_AURA_MUL[this.styleId] ?? 1;
    if (this.styleId === 2) inten = Math.max(inten, 0.95); // SOLAR INFERNO: roaring flame aura even at 0 streak
    this.aura.update(nowSec, clamp(inten, 0, 1.9), flameLevel >= 4, this.wsE > 0.35);
  }

  dispose(): void {
    this.aura.dispose();
    this.rig.dispose();
  }
}

// ---------------------------------------------------------------------------
// Remote avatar
// ---------------------------------------------------------------------------

const PLATE_W = 112;
const PLATE_H = 32;
const PLATE_ASPECT = PLATE_W / PLATE_H;
const PLATE_BASE_H = 1.2;
const SHIELD_STEPS = (MAX_OVERHEALTH_HP - MAX_HP) / 5;

class Nameplate {
  readonly sprite: THREE.Sprite;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly tex: THREE.CanvasTexture;
  private readonly mat: THREE.SpriteMaterial;
  private lastName: string | null = null;
  private lastHpQ = -1;
  private lastColor = -1;
  private lastBot = false;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = PLATE_W;
    this.canvas.height = PLATE_H;
    const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
    ctx.imageSmoothingEnabled = false;
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.magFilter = THREE.NearestFilter;
    this.tex.minFilter = THREE.NearestFilter;
    this.tex.generateMipmaps = false;
    this.mat = new THREE.SpriteMaterial({
      map: this.tex,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.sprite = new THREE.Sprite(this.mat);
    this.sprite.renderOrder = 20;
    this.sprite.center.set(0.5, 0);
    this.sprite.scale.set(PLATE_BASE_H * PLATE_ASPECT, PLATE_BASE_H, 1);
  }

  /** Redraws the canvas only when something visible changed. hp 0..250 (shield overhealth above 100). */
  update(name: string, hp: number, colorHex: number, isBot: boolean): void {
    const hpQ = Math.max(0, Math.min(MAX_OVERHEALTH_HP / 5, Math.ceil(hp / 5)));
    if (name === this.lastName && hpQ === this.lastHpQ && colorHex === this.lastColor && isBot === this.lastBot) {
      return;
    }
    this.lastName = name;
    this.lastHpQ = hpQ;
    this.lastColor = colorHex;
    this.lastBot = isBot;

    const ctx = this.ctx;
    const css = `#${colorHex.toString(16).padStart(6, '0')}`;
    ctx.clearRect(0, 0, PLATE_W, PLATE_H);
    ctx.font = 'bold 12px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = isBot ? `[B] ${name}` : name;
    // heavy dark outline for contrast against any backdrop
    ctx.fillStyle = '#05050c';
    ctx.fillText(label, PLATE_W / 2 + 1, 8);
    ctx.fillText(label, PLATE_W / 2 - 1, 8);
    ctx.fillText(label, PLATE_W / 2, 9);
    ctx.fillText(label, PLATE_W / 2, 7);
    ctx.fillText(label, PLATE_W / 2 + 1, 9);
    ctx.fillStyle = isBot ? '#e2e8f0' : '#ffffff';
    ctx.fillText(label, PLATE_W / 2, 8);

    // binarise antialiased text alpha -> crisp pixels
    const img = ctx.getImageData(0, 0, PLATE_W, 15);
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= 110 ? 255 : 0;
    ctx.putImageData(img, 0, 0);

    // hp bar (rows 16..23)
    const bx = 6;
    const bw = PLATE_W - 12;
    const over = hpQ > 20;
    ctx.fillStyle = over ? '#00f5ff' : '#05050c';
    ctx.fillRect(bx - 2, 15, bw + 4, 10);
    ctx.fillStyle = '#05050c';
    ctx.fillRect(bx - 1, 16, bw + 2, 8);
    ctx.fillStyle = '#1b1b30';
    ctx.fillRect(bx, 17, bw, 6);
    const baseQ = Math.min(hpQ, 20);
    const fill = Math.round((bw * baseQ) / 20);
    ctx.fillStyle = baseQ > 12 ? '#39ff14' : baseQ > 6 ? '#ffb800' : '#ff2a55';
    ctx.fillRect(bx, 17, fill, 6);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillRect(bx, 17, fill, 1);
    if (over) {
      // SHIELD OVERHEALTH: glowing cyan/emerald extension laid over the bar
      const ov = Math.round((bw * Math.min(SHIELD_STEPS, hpQ - 20)) / SHIELD_STEPS);
      ctx.fillStyle = '#10b981';
      ctx.fillRect(bx, 17, bw, 6);
      ctx.fillStyle = '#00f5ff';
      ctx.fillRect(bx, 17, Math.max(2, ov), 6);
      ctx.fillStyle = '#d6ffff';
      ctx.fillRect(bx, 17, Math.max(2, ov), 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(bx + Math.max(1, ov) - 1, 16, 2, 8);
      // shield pips at both ends
      ctx.fillStyle = '#00f5ff';
      ctx.fillRect(bx - 4, 18, 2, 4);
      ctx.fillRect(bx + bw + 2, 18, 2, 4);
    }

    // glowing diamond target reticle (the pixel ◆) pointing down at the cursor
    const cx = PLATE_W >> 1;
    const rows = [1, 3, 5, 7, 5, 3, 1];
    for (let i = 0; i < rows.length; i++) {
      ctx.fillStyle = '#05050c';
      ctx.fillRect(cx - ((rows[i] + 2) >> 1), 25 + i, rows[i] + 2, 1);
    }
    for (let i = 0; i < rows.length; i++) {
      ctx.fillStyle = css;
      ctx.fillRect(cx - (rows[i] >> 1), 25 + i, rows[i], 1);
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(cx - 1, 28, 3, 1);
    ctx.fillRect(cx, 27, 1, 3);
    // reticle wings
    ctx.fillStyle = '#05050c';
    ctx.fillRect(cx - 21, 27, 14, 3);
    ctx.fillRect(cx + 8, 27, 14, 3);
    ctx.fillStyle = css;
    ctx.fillRect(cx - 20, 28, 12, 1);
    ctx.fillRect(cx + 9, 28, 12, 1);

    this.tex.needsUpdate = true;
  }

  dispose(): void {
    this.tex.dispose();
    this.mat.dispose();
  }
}

/** Ominous orbiting void aura: dark shell + faceted violet wire + two counter-rotating shard rings. */
class VoidAura {
  readonly group = new THREE.Group();
  private readonly ringA: THREE.Mesh;
  private readonly ringB: THREE.Mesh;
  private readonly shell: THREE.Mesh;
  private readonly wire: THREE.Mesh;
  private readonly ringMat: THREE.MeshBasicMaterial;
  private readonly shellMat: THREE.MeshBasicMaterial;
  private readonly wireMat: THREE.MeshBasicMaterial;
  private readonly col = new THREE.Color();

  constructor() {
    if (!sharedVoidRing) sharedVoidRing = buildVoidRing();
    if (!sharedVoidShell) sharedVoidShell = new THREE.IcosahedronGeometry(1, 1);
    this.ringMat = new THREE.MeshBasicMaterial({
      color: 0xb02bff,
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.shellMat = new THREE.MeshBasicMaterial({
      color: 0x1a0430,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      side: THREE.BackSide,
      fog: false,
    });
    this.wireMat = new THREE.MeshBasicMaterial({
      color: 0xc026d3,
      wireframe: true,
      transparent: true,
      opacity: 0.4,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.ringA = new THREE.Mesh(sharedVoidRing, this.ringMat);
    this.ringB = new THREE.Mesh(sharedVoidRing, this.ringMat);
    this.shell = new THREE.Mesh(sharedVoidShell, this.shellMat);
    this.wire = new THREE.Mesh(sharedVoidShell, this.wireMat);
    for (const m of [this.ringA, this.ringB, this.shell, this.wire]) {
      m.frustumCulled = false;
      m.renderOrder = 5;
      this.group.add(m);
    }
    this.group.visible = false;
  }

  update(nowSec: number, active: boolean, charging: boolean): void {
    if (!active) {
      this.group.visible = false;
      return;
    }
    this.group.visible = true;
    const spd = charging ? 3.2 : 1;
    const pulse = 0.5 + 0.5 * Math.sin(nowSec * (charging ? 22 : 4));
    const rad = (charging ? 1.35 : 1.15) + pulse * (charging ? 0.22 : 0.08);
    this.ringA.scale.setScalar(rad);
    this.ringB.scale.setScalar(rad * 0.82);
    this.ringA.rotation.set(1.25, nowSec * 2.1 * spd, nowSec * 1.2 * spd);
    this.ringB.rotation.set(0.35 + Math.sin(nowSec * 0.9) * 0.3, -nowSec * 2.9 * spd, -nowSec * 1.6 * spd);
    const sh = 1.12 + Math.sin(nowSec * (charging ? 13 : 3.3)) * (charging ? 0.1 : 0.05);
    this.shell.scale.set(sh, sh * 1.12, sh);
    this.wire.scale.set(sh * 1.06, sh * 1.18, sh * 1.06);
    this.wire.rotation.y = nowSec * 0.8 * spd;
    this.wire.rotation.x = nowSec * 0.5 * spd;
    this.shellMat.opacity = charging ? 0.36 : 0.26;
    this.wireMat.opacity = charging ? 0.7 : 0.4;
    // purple <-> white-hot flicker while charging
    this.col.copy(C_VIOLET).lerp(C_MAGENTA, 0.5 + 0.5 * Math.sin(nowSec * 3));
    if (charging) this.col.lerp(WHITE, pulse * 0.75);
    this.ringMat.color.copy(this.col);
    this.wireMat.color.copy(this.col);
  }

  dispose(): void {
    this.ringMat.dispose();
    this.shellMat.dispose();
    this.wireMat.dispose();
  }
}

const HOVER = 0.14;
/** remote avatars are drawn 18% bigger so enemies stay readable at 3x retro. */
const AVATAR_SCALE = 1.18;
const avVoid = new THREE.Color();

export class RemoteCursorAvatar {
  readonly root = new THREE.Group();
  readonly id: number;
  /** Frame stamp used by the renderer to cull avatars that vanished from the snapshot. */
  stamp = 0;

  private readonly lean = new THREE.Group();
  private readonly flip = new THREE.Group();
  private readonly rig: CursorRig;
  private readonly plate = new Nameplate();
  private colorHex: number;

  private leanX = 0;
  private leanZ = 0;
  private squash = 1;
  private glow = 0;
  private flash = 0;
  private lastHp = -1;
  private phase: number;
  private aura: FlameAura | null = null;
  private voidAura: VoidAura | null = null;
  private fireZoneRing: THREE.Mesh | null = null;
  private fireZoneMat: THREE.MeshBasicMaterial | null = null;
  private haloSpin = 0;
  private styleId = 0;
  private wsE = 0;
  private chargeE = 0;

  /** Latest killstreak seen in the snapshot (read by the renderer to pick plasma vs fire VFX). */
  streak = 0;
  /** Fractional flame emitter accumulator owned by the renderer (world-space trail flames). */
  flameAcc = 0;
  /** Fractional void-vortex flame accumulator owned by the renderer (World Slash holders). */
  voidAcc = 0;
  /** Fractional cosmetic-accent accumulator owned by the renderer (electric sparks / sakura / embers). */
  accentAcc = 0;

  constructor(id: number, colorHex: number, styleId = 0) {
    this.id = id;
    this.colorHex = colorHex;
    this.phase = (id * 1.713) % 6.28;
    this.rig = createCursorRig(colorHex, false, styleId);
    this.styleId = this.rig.styleId;
    this.lean.rotation.order = 'YXZ';
    this.flip.rotation.y = Math.PI;
    this.flip.scale.setScalar(AVATAR_SCALE);
    this.flip.add(this.rig.root);
    this.lean.add(this.flip);
    this.root.add(this.lean);
    this.root.rotation.order = 'YXZ';
    this.plate.sprite.position.set(0, CURSOR_HEIGHT * 0.5 * AVATAR_SCALE + 0.55, 0);
    this.root.add(this.plate.sprite);
  }

  /** Currently shown cursor cosmetic (CursorStyleId 0..5). */
  get style(): number {
    return this.styleId;
  }

  /** Equip a cursor cosmetic (CursorStyleId 0..5). */
  setStyle(styleId: number): void {
    this.rig.setStyle(styleId);
    this.styleId = this.rig.styleId;
  }

  flashDamage(): void {
    this.flash = 1;
  }

  update(v: RemotePlayerView, dt: number, nowSec: number, camX: number, camY: number, camZ: number): void {
    const flags = v.flags;
    const dead = (flags & FLAG_DEAD) !== 0;
    this.root.visible = !dead;
    if (v.colorHex !== this.colorHex) {
      this.colorHex = v.colorHex;
      this.rig.setColor(v.colorHex);
    }
    const style = (v as { cursorStyle?: number }).cursorStyle ?? 0;
    if (style !== this.styleId) this.setStyle(style);
    if (this.lastHp >= 0 && v.hp < this.lastHp - 0.5) this.flash = 1;
    this.lastHp = v.hp;
    this.streak = v.streak;
    if (dead) return;

    const sliding = (flags & FLAG_SLIDING) !== 0;
    const dashing = (flags & FLAG_DASHING) !== 0;
    const slamming = (flags & FLAG_SLAMMING) !== 0;
    const wall = (flags & FLAG_WALLRUN_L) !== 0 ? -1 : (flags & FLAG_WALLRUN_R) !== 0 ? 1 : 0;
    const hasWs = (flags & (FLAG_WORLD_SLASH | FLAG_WS_CHARGING)) !== 0;
    const charging = (flags & FLAG_WS_CHARGING) !== 0;

    const sinY = Math.sin(v.yaw);
    const cosY = Math.cos(v.yaw);
    const fwdV = -v.vx * sinY - v.vz * cosY;
    const strV = v.vx * cosY - v.vz * sinY;

    // targets
    let tLeanX = -clamp(fwdV / 24, -1, 1) * 0.4 + v.pitch * 0.25 - clamp(v.vy / 40, -1, 1) * 0.1;
    let tLeanZ = -clamp(strV / 24, -1, 1) * 0.4;
    if (wall !== 0) tLeanZ = wall * 0.35; // ±20° roll on wallrun
    let tSquash = 1;
    if (sliding) {
      tLeanX += 0.55; // lean back
      tSquash = 0.55; // squat low
    }
    if (slamming) tLeanX -= 0.8;
    if (charging) tLeanX -= 0.35; // rears the blade up for the ultimate cleave

    const kk = 1 - Math.exp(-10 * dt);
    this.leanX += (tLeanX - this.leanX) * kk;
    this.leanZ += (tLeanZ - this.leanZ) * kk;
    this.squash += (tSquash - this.squash) * (1 - Math.exp(-14 * dt));
    const flameLevel = getKillstreakTier(v.streak).flameLevel;
    this.wsE += ((hasWs ? 1 : 0) - this.wsE) * (1 - Math.exp(-6 * dt));
    this.chargeE += ((charging ? 1 : 0) - this.chargeE) * (1 - Math.exp(-(charging ? 5 : 14) * dt));
    const baseGlow = Math.max(0.2, flameLevel * 0.16, this.wsE * 0.45 + this.chargeE * 0.4);
    this.glow += ((dashing ? 1 : baseGlow) - this.glow) * (1 - Math.exp(-(dashing ? 30 : 8) * dt));
    this.flash = Math.max(0, this.flash - dt * 7);

    const bob = Math.sin(nowSec * 3.1 + this.phase) * 0.05 * (sliding ? 0.2 : 1);
    const half = CURSOR_HEIGHT * 0.5 * this.squash * AVATAR_SCALE;
    this.root.position.set(v.x, v.y + HOVER + half + bob, v.z);
    this.root.rotation.y = v.yaw;
    this.lean.rotation.set(this.leanX, 0, this.leanZ);
    this.lean.scale.set(1, this.squash, 1 + (1 - this.squash) * 0.5);

    this.rig.setGlow(this.glow, this.flash);
    this.rig.animateStem(nowSec + this.phase, 0.7 + (dashing ? 0.8 : 0));
    this.rig.animateStyle(nowSec + this.phase);

    // World Slash holder: void-violet pulses, ominous orbiting distortion aura, spiralling rings while charging
    if (this.wsE > 0.02) {
      avVoid.copy(C_DEEP_VOID).lerp(C_MAGENTA, this.chargeE * (0.5 + 0.5 * Math.sin(nowSec * 9)));
      if (this.chargeE > 0.5) avVoid.lerp(WHITE, (this.chargeE - 0.5) * (0.5 + 0.5 * Math.sin(nowSec * 17)));
      const amt = this.wsE * (0.32 + 0.14 * Math.sin(nowSec * 3.4)) + this.chargeE * 0.55;
      this.rig.setVoidTint(avVoid, clamp(amt, 0, 1));
    } else {
      this.rig.setVoidTint(null, 0);
    }
    this.rig.animateCharge(nowSec + this.phase, this.chargeE * (0.65 + 0.35 * Math.sin(nowSec * 6)), 0.8);
    if (hasWs) {
      if (!this.voidAura) {
        this.voidAura = new VoidAura();
        this.root.add(this.voidAura.group);
      }
      this.voidAura.update(nowSec, true, charging);
    } else if (this.voidAura) {
      this.voidAura.update(nowSec, false, false);
    }

    // streak aura: flame cluster riding the cursor outline + halo at INFERNO and above
    const eternalFlame = this.styleId === 2;
    if (eternalFlame) {
      if (!this.fireZoneRing) {
        const ringGeo = new THREE.RingGeometry(6.22, 6.5, 28);
        this.fireZoneMat = new THREE.MeshBasicMaterial({
          color: 0xff5a12,
          transparent: true,
          opacity: 0.36,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        this.fireZoneRing = new THREE.Mesh(ringGeo, this.fireZoneMat);
        this.fireZoneRing.rotation.x = -Math.PI / 2;
        this.root.add(this.fireZoneRing);
      }
      this.fireZoneRing.visible = true;
      this.fireZoneRing.position.y = -(HOVER + half + bob) + 0.08;
      this.fireZoneRing.rotation.z = nowSec * 0.85;
      if (this.fireZoneMat) {
        this.fireZoneMat.opacity = 0.28 + 0.14 * Math.sin(nowSec * 5.2 + this.phase);
      }
    } else if (this.fireZoneRing) {
      this.fireZoneRing.visible = false;
    }
    if (flameLevel >= 1 || eternalFlame || hasWs) {
      if (!this.aura) {
        this.aura = new FlameAura(10, -1, false);
        this.aura.mesh.scale.setScalar(AVATAR_SCALE);
        this.root.add(this.aura.mesh);
      }
      const speedN = clamp(Math.hypot(v.vx, v.vy, v.vz) / 40, 0, 1);
      let inten = 0.3 + flameLevel * 0.17 + speedN * 0.3 + (dashing ? 0.4 : 0) + this.wsE * 0.25 + this.chargeE * 0.7;
      inten *= STYLE_AURA_MUL[this.styleId] ?? 1;
      if (eternalFlame) inten = Math.max(inten, 0.95); // SOLAR INFERNO keeps roaring even at 0 streak
      this.aura.update(nowSec + this.phase, inten, flameLevel >= 4, this.wsE > 0.35);
    } else if (this.aura) {
      this.aura.mesh.visible = false;
    }
    if (flameLevel >= 3) {
      this.haloSpin += dt * 5;
      this.rig.setHaloIntensity(0.25 + (flameLevel - 3) * 0.3);
      this.rig.halo.rotation.z = this.haloSpin;
      this.rig.halo.scale.setScalar(0.7);
    } else {
      this.rig.setHaloIntensity(0);
    }

    // nameplate: constant on-screen readability with distance
    const dx = v.x - camX;
    const dy = v.y - camY;
    const dz = v.z - camZ;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const sc = clamp(dist / 14, 1, 2.6);
    this.plate.sprite.scale.set(PLATE_BASE_H * PLATE_ASPECT * sc, PLATE_BASE_H * sc, 1);
    this.plate.sprite.position.y = CURSOR_HEIGHT * 0.5 * AVATAR_SCALE + 0.2 * sc + (STYLE_PLATE_LIFT[this.styleId] ?? 0) * AVATAR_SCALE;
    this.plate.update(v.name, v.hp, v.colorHex, v.isBot);
  }

  dispose(): void {
    this.aura?.dispose();
    this.voidAura?.dispose();
    if (this.fireZoneRing) {
      this.fireZoneRing.geometry.dispose();
      this.fireZoneMat?.dispose();
    }
    this.rig.dispose();
    this.plate.dispose();
  }
}
