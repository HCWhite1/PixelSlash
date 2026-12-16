import * as THREE from 'three';
import { AttackKind, FLAG_DASHING, FLAG_DEAD, FLAG_SLAMMING, FLAG_SLIDING, FLAG_WALLRUN_L, FLAG_WALLRUN_R, MAX_HP } from '../../../shared/constants.js';
import type { RemotePlayerView } from '../types.js';

/**
 * Pixel-art 3D mouse-cursor meshes.
 *  - createCursorRig(): the stylised arrow (ivory face, obsidian backing, neon trim + inner core, floating stem).
 *  - CursorViewModel: first-person right-hand cursor-blade.
 *  - RemoteCursorAvatar: floating ~1.6m cursor representing other players.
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

  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number): void {
    for (const f of FACES) {
      const base = this.count;
      for (const v of f.v) {
        this.pos.push(cx + v[0] * hx, cy + v[1] * hy, cz + v[2] * hz);
        this.nor.push(f.n[0], f.n[1], f.n[2]);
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

export function disposeCursorGeometries(): void {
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
}

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

const WHITE = new THREE.Color(0xffffff);

export interface CursorRig {
  /** Classic upright orientation: face normal +Z, arrow tip top-left, height CURSOR_HEIGHT, centred on origin. */
  readonly root: THREE.Group;
  readonly halo: THREE.Group;
  readonly height: number;
  setColor(hex: number): void;
  /** glow 0..1 (neon brightens toward white), flash 0..1 (whole body pops white). */
  setGlow(glow: number, flash: number): void;
  /** Bob the floating stem segments. */
  animateStem(nowSec: number, amp: number): void;
  setHaloIntensity(v: number): void;
  dispose(): void;
}

export function createCursorRig(colorHex: number, isViewmodel: boolean): CursorRig {
  if (!sharedSegments) sharedSegments = buildSegments();
  if (!sharedHalo) sharedHalo = buildHalo();

  const baseColor = new THREE.Color(colorHex);
  const tmp = new THREE.Color();

  const mk = (hex: number): THREE.MeshBasicMaterial =>
    new THREE.MeshBasicMaterial({ color: hex, vertexColors: true, fog: !isViewmodel });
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

  const root = new THREE.Group();
  const stems: THREE.Group[] = [];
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
    root.add(g);
    if (i > 0) stems.push(g);
  });

  const halo = new THREE.Group();
  const haloMesh = new THREE.Mesh(sharedHalo, haloMat);
  haloMesh.renderOrder = 4;
  meshes.push(haloMesh);
  halo.add(haloMesh);
  halo.visible = false;
  root.add(halo);

  if (isViewmodel) {
    for (const m of meshes) {
      m.layers.set(1);
      m.frustumCulled = false;
    }
  }

  let flashAmt = 0;
  let glowAmt = 0;
  const apply = (): void => {
    neoMat.color.copy(baseColor).lerp(WHITE, glowAmt * 0.65);
    tmp.copy(baseColor).lerp(WHITE, 0.45 + glowAmt * 0.5);
    corMat.color.copy(tmp);
    haloMat.color.copy(baseColor).lerp(WHITE, 0.25);
    obsMat.color.setHex(0x0a0a18).lerp(WHITE, flashAmt);
    ivoMat.color.setHex(0xf1f5f9).lerp(WHITE, flashAmt);
    if (flashAmt > 0.01) {
      neoMat.color.lerp(WHITE, flashAmt);
      corMat.color.lerp(WHITE, flashAmt);
    }
  };
  apply();

  return {
    root,
    halo,
    height: CURSOR_HEIGHT,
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
    dispose(): void {
      obsMat.dispose();
      ivoMat.dispose();
      neoMat.dispose();
      corMat.dispose();
      haloMat.dispose();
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

  // attack state
  private atkKind = -1;
  private atkT = 0;
  private atkDur = 0.3;
  private atkCharge = 0;
  private atkFlash = 0;

  constructor(colorHex: number) {
    this.rig = createCursorRig(colorHex, true);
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
    this.swing.add(lay);
    this.root.add(this.swing);
    this.root.traverse((o) => o.layers.set(1));
    this.root.layers.set(1);
    this.swing.layers.set(1);
    lay.layers.set(1);
    tilt.layers.set(1);
  }

  setColor(hex: number): void {
    this.rig.setColor(hex);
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

    this.root.position.set(REST_X + this.sx, REST_Y + this.sy, REST_Z + this.sz);
    this.root.rotation.set(this.srx, this.sry, this.srz);
    this.swing.position.set(ax, ay, az);
    this.swing.rotation.set(arx, ary, arz);
    this.swing.scale.setScalar(this.sScale + aScale);

    // ---- glow / halo
    const glow = Math.max(this.dashE * 0.6, c * 0.9, this.atkKind >= 0 ? 0.55 : 0, this.slamE * 0.5);
    this.rig.setGlow(clamp(glow, 0, 1), this.atkFlash * 0.12);
    this.rig.animateStem(nowSec, 0.5 + speed * 0.01 + c * 0.6);
    this.haloSpin += dt * (6 + c * 26);
    const haloI = Math.max(c, this.atkKind === AttackKind.FlashNova ? 1 : 0);
    this.rig.setHaloIntensity(haloI);
    if (haloI > 0.02) {
      this.rig.halo.rotation.z = this.haloSpin;
      this.rig.halo.rotation.x = Math.sin(this.haloSpin * 0.37) * 0.35;
      this.rig.halo.scale.setScalar(0.5 + haloI * 0.9);
    }
  }

  dispose(): void {
    this.rig.dispose();
  }
}

// ---------------------------------------------------------------------------
// Remote avatar
// ---------------------------------------------------------------------------

const PLATE_W = 96;
const PLATE_H = 24;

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
    this.sprite.center.set(0.5, 0);
    this.sprite.scale.set(3.2, 0.8, 1);
  }

  /** Redraws the canvas only when something visible changed. */
  update(name: string, hp: number, colorHex: number, isBot: boolean): void {
    const hpQ = Math.max(0, Math.min(20, Math.ceil((hp / MAX_HP) * 20)));
    if (name === this.lastName && hpQ === this.lastHpQ && colorHex === this.lastColor && isBot === this.lastBot) {
      return;
    }
    this.lastName = name;
    this.lastHpQ = hpQ;
    this.lastColor = colorHex;
    this.lastBot = isBot;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, PLATE_W, PLATE_H);
    ctx.font = 'bold 10px "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = isBot ? `[B] ${name}` : name;
    ctx.fillStyle = '#05050c';
    ctx.fillText(label, PLATE_W / 2 + 1, 8);
    ctx.fillStyle = isBot ? '#cbd5e1' : '#ffffff';
    ctx.fillText(label, PLATE_W / 2, 7);

    // binarise antialiased text alpha -> crisp pixels
    const img = ctx.getImageData(0, 0, PLATE_W, 15);
    const d = img.data;
    for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= 110 ? 255 : 0;
    ctx.putImageData(img, 0, 0);

    // hp bar
    const bx = 8;
    const bw = PLATE_W - 16;
    ctx.fillStyle = '#05050c';
    ctx.fillRect(bx - 1, 16, bw + 2, 7);
    ctx.fillStyle = '#1b1b30';
    ctx.fillRect(bx, 17, bw, 5);
    const fill = Math.round((bw * hpQ) / 20);
    ctx.fillStyle = hpQ > 12 ? '#39ff14' : hpQ > 6 ? '#ffb800' : '#ff2a55';
    ctx.fillRect(bx, 17, fill, 5);
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillRect(bx, 17, fill, 1);
    // colour pip
    ctx.fillStyle = `#${colorHex.toString(16).padStart(6, '0')}`;
    ctx.fillRect(bx - 1, 15, bw + 2, 1);

    this.tex.needsUpdate = true;
  }

  dispose(): void {
    this.tex.dispose();
    this.mat.dispose();
  }
}

const HOVER = 0.14;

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

  constructor(id: number, colorHex: number) {
    this.id = id;
    this.colorHex = colorHex;
    this.phase = (id * 1.713) % 6.28;
    this.rig = createCursorRig(colorHex, false);
    this.lean.rotation.order = 'YXZ';
    this.flip.rotation.y = Math.PI;
    this.flip.add(this.rig.root);
    this.lean.add(this.flip);
    this.root.add(this.lean);
    this.root.rotation.order = 'YXZ';
    this.plate.sprite.position.set(0, CURSOR_HEIGHT * 0.5 + 0.55, 0);
    this.root.add(this.plate.sprite);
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
    if (this.lastHp >= 0 && v.hp < this.lastHp - 0.5) this.flash = 1;
    this.lastHp = v.hp;
    if (dead) return;

    const sliding = (flags & FLAG_SLIDING) !== 0;
    const dashing = (flags & FLAG_DASHING) !== 0;
    const slamming = (flags & FLAG_SLAMMING) !== 0;
    const wall = (flags & FLAG_WALLRUN_L) !== 0 ? -1 : (flags & FLAG_WALLRUN_R) !== 0 ? 1 : 0;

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

    const kk = 1 - Math.exp(-10 * dt);
    this.leanX += (tLeanX - this.leanX) * kk;
    this.leanZ += (tLeanZ - this.leanZ) * kk;
    this.squash += (tSquash - this.squash) * (1 - Math.exp(-14 * dt));
    this.glow += ((dashing ? 1 : 0.2) - this.glow) * (1 - Math.exp(-(dashing ? 30 : 8) * dt));
    this.flash = Math.max(0, this.flash - dt * 7);

    const bob = Math.sin(nowSec * 3.1 + this.phase) * 0.05 * (sliding ? 0.2 : 1);
    const half = CURSOR_HEIGHT * 0.5 * this.squash;
    this.root.position.set(v.x, v.y + HOVER + half + bob, v.z);
    this.root.rotation.y = v.yaw;
    this.lean.rotation.set(this.leanX, 0, this.leanZ);
    this.lean.scale.set(1, this.squash, 1 + (1 - this.squash) * 0.5);

    this.rig.setGlow(this.glow, this.flash);
    this.rig.animateStem(nowSec + this.phase, 0.7 + (dashing ? 0.8 : 0));

    // nameplate: constant on-screen readability with distance
    const dx = v.x - camX;
    const dy = v.y - camY;
    const dz = v.z - camZ;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const sc = clamp(dist / 14, 1, 2.6);
    this.plate.sprite.scale.set(3.2 * sc, 0.8 * sc, 1);
    this.plate.sprite.position.y = CURSOR_HEIGHT * 0.5 + 0.35 * sc;
    this.plate.update(v.name, v.hp, v.colorHex, v.isBot);
  }

  dispose(): void {
    this.rig.dispose();
    this.plate.dispose();
  }
}
