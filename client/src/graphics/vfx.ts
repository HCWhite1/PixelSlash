import * as THREE from 'three';
import { ARENA_HALF_EXTENT, AttackKind, CORE_EXPLOSION_RADIUS } from '../../../shared/constants.js';
import type { AttackVfxPayload } from '../types.js';
import {
  getFlameSlashTexture,
  getKatanaSlashTexture,
  getLaserSlashTexture,
  getLightningSlashTexture,
  getMatrixSlashTexture,
  getShockRingTexture,
  getSlashTexture,
} from './pixelTextures.js';

/**
 * Pooled combat / movement VFX. Everything is pre-allocated up front:
 * no geometry, material, Vector3 or array allocation happens during gameplay.
 */

const ARC_POOL = 14;
const WAVE_POOL = 6;
const SHOCK_POOL = 8;
const VOXEL_POOL = 1024;
const VOXEL_GRAVITY = 26;
const FLAME_POOL = 512;
/** 3D pixel lightning / laser beam / iaijutsu cut-line / matrix-rail boxes (additive, instanced) */
const BOLT_POOL = 512;
/** small-cube pixel fissure cubes stamped into struck surfaces */
const FISSURE_POOL = 1024;
const FISSURE_COOL = 11; // seconds for a hot fissure core to cool into dark char
const FISSURE_SINK = 2.4; // seconds spent sinking into the surface after cooling

/** CursorStyleId palettes (0 Classic uses the attacker's own colour) */
const STYLE_PRIMARY: readonly number[] = [0xffffff, 0x00ffd5, 0xff7a1a, 0xff2a85, 0x38e8ff, 0xff2a55];
const STYLE_SECONDARY: readonly number[] = [0xffffff, 0xeafffb, 0xfff1b0, 0x00f5ff, 0xffffff, 0xffffff];
/** near-white tint for styled slash textures (the textures carry their own palette) */
const STYLE_ARC_TINT: readonly number[] = [0xffffff, 0xe6fffa, 0xffffff, 0xffffff, 0xffffff, 0xffffff];
/** hot fissure core colour per style (linear-ish rgb, >1 = glows) */
const FISSURE_HOT: readonly (readonly [number, number, number])[] = [
  [1.9, 0.78, 0.14], // classic amber-gold
  [0.3, 2.0, 1.45], // robot digital mint-cyan
  [2.0, 0.95, 0.18], // flame amber-gold
  [2.0, 0.22, 1.55], // laser neon magenta (alternates cyan)
  [0.55, 1.65, 2.0], // electric cyan-white
  [2.0, 0.2, 0.42], // katana crimson-rose
];
const FISSURE_HOT_VOID: readonly [number, number, number] = [1.3, 0.3, 1.9];

// ---- flame colour ramps (fresh -> dying) -------------------------------------------------------
const FLAME_NORMAL = [1.0, 0.957, 0.659, 1.0, 0.482, 0.11, 1.0, 0.133, 0.267]; // #fff4a8 -> #ff7b1c -> #ff2244
const FLAME_PLASMA = [1.0, 1.0, 1.0, 0.0, 0.96, 1.0, 1.0, 0.165, 0.522]; // #ffffff -> #00f5ff -> #ff2a85
const FLAME_VOID = [1.0, 0.93, 1.0, 0.91, 0.47, 0.98, 0.5, 0.12, 0.85]; // #ffeeff -> #e879f9 -> #801fd9 (World Slash void flames)

export interface RGBOut {
  r: number;
  g: number;
  b: number;
}

/** Samples the pixel-flame temperature ramp. t: 0 = fresh/hot .. 1 = dying. Allocation-free. */
export function flameRamp(plasma: boolean, t: number, out: RGBOut): void {
  const a = plasma ? FLAME_PLASMA : FLAME_NORMAL;
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  const seg = c < 0.5 ? 0 : 3;
  const k = c < 0.5 ? c * 2 : (c - 0.5) * 2;
  out.r = a[seg] + (a[seg + 3] - a[seg]) * k;
  out.g = a[seg + 1] + (a[seg + 4] - a[seg + 1]) * k;
  out.b = a[seg + 2] + (a[seg + 5] - a[seg + 2]) * k;
}

/** World Slash void-flame ramp: white-hot -> magenta -> deep violet. t: 0 = fresh .. 1 = dying. Allocation-free. */
export function voidFlameRamp(t: number, out: RGBOut): void {
  const a = FLAME_VOID;
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  const seg = c < 0.5 ? 0 : 3;
  const k = c < 0.5 ? c * 2 : (c - 0.5) * 2;
  out.r = a[seg] + (a[seg + 3] - a[seg]) * k;
  out.g = a[seg + 1] + (a[seg + 4] - a[seg + 1]) * k;
  out.b = a[seg + 2] + (a[seg + 5] - a[seg + 2]) * k;
}

const flameTmp: RGBOut = { r: 1, g: 1, b: 1 };

function easeOutCubic(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

function buildCrescent(R: number, W: number, A: number, segs: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const phi = (t - 0.5) * 2 * A;
    const taper = Math.pow(Math.max(0, Math.sin(Math.PI * t)), 0.7);
    const sn = Math.sin(phi);
    const cs = Math.cos(phi);
    const z = -0.9 * R * (1 - cs);
    const ro = R;
    const ri = R - W * taper;
    // inner (v=0), outer (v=1)
    pos.push(ri * sn, ri * cs - R * 0.45, z);
    uv.push(t, 0);
    pos.push(ro * sn, ro * cs - R * 0.45, z);
    uv.push(t, 1);
    if (i < segs) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

function buildFlatRing(inner: number, segs: number, uRepeat: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    pos.push(c * inner, 0, s * inner);
    uv.push((i / segs) * uRepeat, 0);
    pos.push(c, 0, s);
    uv.push((i / segs) * uRepeat, 1);
    if (i < segs) {
      const k = i * 2;
      idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/**
 * Lens-shaped slash tear: x 0..1 along the cut, y -1..1 across (tapering to points at both ends).
 * Vertex colour is 1 along the spine and fades to 0 at the rim so additive blending gives a soft glowing edge.
 */
function buildRiftLens(segs: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const h = Math.pow(Math.max(0, Math.sin(Math.PI * t)), 0.55);
    pos.push(t, -h, 0, t, 0, 0, t, h, 0);
    col.push(0, 0, 0, 1, 1, 1, 0, 0, 0);
    if (i < segs) {
      const a = i * 3;
      idx.push(a, a + 1, a + 4, a, a + 4, a + 3, a + 1, a + 2, a + 5, a + 1, a + 5, a + 4);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

/** shaded unit cube (per-face vertex colours) used by the surface fissure cubes */
function buildShadedCube(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1);
  const n = g.getAttribute('normal');
  const col = new Float32Array(n.count * 3);
  for (let i = 0; i < n.count; i++) {
    const nx = n.getX(i);
    const ny = n.getY(i);
    const nz = n.getZ(i);
    const k = ny > 0.5 ? 1 : ny < -0.5 ? 0.45 : nx > 0.5 ? 0.76 : nx < -0.5 ? 0.62 : nz > 0.5 ? 0.88 : 0.55;
    col[i * 3] = k;
    col[i * 3 + 1] = k;
    col[i * 3 + 2] = k;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}
const RIFT_POOL = 3;
const RIFT_LENGTH = 155;

export class VfxSystem {
  private readonly scene: THREE.Scene;
  private readonly root = new THREE.Group();

  // shared geometry / materials
  private readonly crescentGeo = buildCrescent(1.5, 0.75, (75 * Math.PI) / 180, 20);
  private readonly waveGeo = buildCrescent(1.1, 0.6, (72 * Math.PI) / 180, 20);
  private readonly ringGeo = buildFlatRing(0.72, 40, 4);
  private readonly domeGeo = new THREE.SphereGeometry(1, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2);
  private readonly voxelGeo = new THREE.BoxGeometry(1, 1, 1);

  // ---- arcs
  private readonly arcMesh: THREE.Mesh[] = [];
  private readonly arcMat: THREE.MeshBasicMaterial[] = [];
  private readonly arcLife = new Float32Array(ARC_POOL); // remaining life; <=0 inactive
  private readonly arcMax = new Float32Array(ARC_POOL);
  private readonly arcDelay = new Float32Array(ARC_POOL);
  private readonly arcBase = new Float32Array(ARC_POOL * 3);
  private readonly arcAxis = new Float32Array(ARC_POOL * 3);
  private readonly arcFwd = new Float32Array(ARC_POOL * 3);
  private readonly arcFrom = new Float32Array(ARC_POOL);
  private readonly arcTo = new Float32Array(ARC_POOL);
  private readonly arcScale = new Float32Array(ARC_POOL);
  private readonly arcDrift = new Float32Array(ARC_POOL);
  private arcHead = 0;

  // ---- waves
  private readonly waveMesh: THREE.Mesh[] = [];
  private readonly waveMat: THREE.MeshBasicMaterial[] = [];
  private readonly waveLife = new Float32Array(WAVE_POOL);
  private readonly waveMax = new Float32Array(WAVE_POOL);
  private readonly wavePos = new Float32Array(WAVE_POOL * 3);
  private readonly waveDir = new Float32Array(WAVE_POOL * 3);
  private readonly waveScale = new Float32Array(WAVE_POOL);
  private readonly waveColor = new Float32Array(WAVE_POOL * 3);
  private readonly waveCharge = new Float32Array(WAVE_POOL);
  private readonly wavePlasma = new Uint8Array(WAVE_POOL);
  private readonly waveVoid = new Uint8Array(WAVE_POOL);
  private readonly waveSpeed = new Float32Array(WAVE_POOL);
  private readonly waveStyle = new Uint8Array(WAVE_POOL);
  private waveHead = 0;

  // ---- signature slash textures per cursor style (0..5)
  private readonly styleTex: THREE.CanvasTexture[];
  private curTex: THREE.CanvasTexture;
  private curStyle = 0;

  // ---- World Slash map-cleaving rifts (core razor + void tear + dark gash)
  private readonly riftGeo = buildRiftLens(28);
  private readonly riftCore: THREE.Mesh[] = [];
  private readonly riftTear: THREE.Mesh[] = [];
  private readonly riftTearB: THREE.Mesh[] = [];
  private readonly riftDark: THREE.Mesh[] = [];
  private readonly riftCoreMat: THREE.MeshBasicMaterial[] = [];
  private readonly riftTearMat: THREE.MeshBasicMaterial[] = [];
  private readonly riftDarkMat: THREE.MeshBasicMaterial[] = [];
  private readonly riftQ: THREE.Quaternion[] = [];
  private readonly riftLife = new Float32Array(RIFT_POOL);
  private readonly riftMax = new Float32Array(RIFT_POOL);
  private readonly riftLen = new Float32Array(RIFT_POOL);
  private readonly riftSeed = new Float32Array(RIFT_POOL);
  private riftHead = 0;

  // ---- shockwaves (ring + dome)
  private readonly shRing: THREE.Mesh[] = [];
  private readonly shRingMat: THREE.MeshBasicMaterial[] = [];
  private readonly shDome: THREE.Mesh[] = [];
  private readonly shDomeMat: THREE.MeshBasicMaterial[] = [];
  private readonly shLife = new Float32Array(SHOCK_POOL);
  private readonly shMax = new Float32Array(SHOCK_POOL);
  private readonly shR = new Float32Array(SHOCK_POOL);
  private readonly shDomeOn = new Uint8Array(SHOCK_POOL);
  private shHead = 0;

  // ---- voxel debris / sparks
  private readonly voxels: THREE.InstancedMesh;
  private readonly vpx = new Float32Array(VOXEL_POOL);
  private readonly vpy = new Float32Array(VOXEL_POOL);
  private readonly vpz = new Float32Array(VOXEL_POOL);
  private readonly vvx = new Float32Array(VOXEL_POOL);
  private readonly vvy = new Float32Array(VOXEL_POOL);
  private readonly vvz = new Float32Array(VOXEL_POOL);
  private readonly vlife = new Float32Array(VOXEL_POOL);
  private readonly vmax = new Float32Array(VOXEL_POOL);
  private readonly vscale = new Float32Array(VOXEL_POOL);
  private readonly vrx = new Float32Array(VOXEL_POOL);
  private readonly vry = new Float32Array(VOXEL_POOL);
  private readonly valive = new Uint8Array(VOXEL_POOL);
  /** 1 = flat fluttering sakura petal (slow fall, sway, tumble, flat scale) */
  private readonly vflat = new Uint8Array(VOXEL_POOL);
  private vHead = 0;
  private voxDirty = false;
  private voxColDirty = false;

  // ---- 3D pixel flames (instanced, additive)
  private readonly flames: THREE.InstancedMesh;
  private readonly fpx = new Float32Array(FLAME_POOL);
  private readonly fpy = new Float32Array(FLAME_POOL);
  private readonly fpz = new Float32Array(FLAME_POOL);
  private readonly fvx = new Float32Array(FLAME_POOL);
  private readonly fvy = new Float32Array(FLAME_POOL);
  private readonly fvz = new Float32Array(FLAME_POOL);
  private readonly flife = new Float32Array(FLAME_POOL);
  private readonly fmax = new Float32Array(FLAME_POOL);
  private readonly fscale = new Float32Array(FLAME_POOL);
  private readonly fseed = new Float32Array(FLAME_POOL);
  private readonly fplasma = new Uint8Array(FLAME_POOL);
  private readonly falive = new Uint8Array(FLAME_POOL);
  private fHead = 0;
  private flameTime = 0;
  private flameColDirty = false;

  // ---- pooled 3D pixel lightning / beam / cut-line / matrix-rail boxes (additive InstancedMesh of voxelGeo)
  private readonly bolts: THREE.InstancedMesh;
  private readonly bpx = new Float32Array(BOLT_POOL);
  private readonly bpy = new Float32Array(BOLT_POOL);
  private readonly bpz = new Float32Array(BOLT_POOL);
  private readonly bdx = new Float32Array(BOLT_POOL);
  private readonly bdy = new Float32Array(BOLT_POOL);
  private readonly bdz = new Float32Array(BOLT_POOL);
  private readonly bq = new Float32Array(BOLT_POOL * 4);
  /** base scale: thickness x, length y, thickness z */
  private readonly bsx = new Float32Array(BOLT_POOL);
  private readonly bsy = new Float32Array(BOLT_POOL);
  private readonly bsz = new Float32Array(BOLT_POOL);
  private readonly blife = new Float32Array(BOLT_POOL);
  private readonly bmax = new Float32Array(BOLT_POOL);
  /** 0 lightning, 1 beam, 2 cut-line, 3 matrix rail */
  private readonly bkind = new Uint8Array(BOLT_POOL);
  /** 0 aura (primary), 1 core (secondary), 2 elbow node (secondary) */
  private readonly bpart = new Uint8Array(BOLT_POOL);
  private readonly bc1 = new Float32Array(BOLT_POOL * 3);
  private readonly bc2 = new Float32Array(BOLT_POOL * 3);
  private readonly bseed = new Float32Array(BOLT_POOL);
  private readonly balive = new Uint8Array(BOLT_POOL);
  private boltHead = 0;
  private boltsActive = 0;
  private boltColDirty = false;
  private boltMatDirty = false;
  private readonly boltPts = new Float32Array(3 * 26);
  private readonly bcA = new Float32Array(6);

  // ---- pooled small-cube pixel fissures stamped into struck surfaces
  private readonly fissures: THREE.InstancedMesh;
  private readonly fissureGeo = buildShadedCube();
  private readonly fsPos = new Float32Array(FISSURE_POOL * 3);
  private readonly fsNrm = new Float32Array(FISSURE_POOL * 3);
  private readonly fsQ = new Float32Array(FISSURE_POOL * 4);
  private readonly fsScl = new Float32Array(FISSURE_POOL * 3);
  private readonly fsHot = new Float32Array(FISSURE_POOL * 3);
  private readonly fsAge = new Float32Array(FISSURE_POOL);
  private readonly fsMax = new Float32Array(FISSURE_POOL);
  private readonly fsSeed = new Float32Array(FISSURE_POOL);
  /** 0 dark trench, 1 raised rubble, 2 hot core crack */
  private readonly fsKind = new Uint8Array(FISSURE_POOL);
  private readonly fsAlive = new Uint8Array(FISSURE_POOL);
  private fsHead = 0;
  private fsActive = 0;
  private fsMatDirty = false;
  private fsColDirty = false;

  // scratch for orientation frames
  private readonly fr = new Float32Array(6);
  private readonly sa = new Float32Array(6);

  // scratch
  private readonly q = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly euler = new THREE.Euler();
  private readonly m4 = new THREE.Matrix4();
  private readonly col = new THREE.Color();
  private readonly zeroScale = new THREE.Vector3(0, 0, 0);

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    const slashTex = getSlashTexture();
    const ringTex = getShockRingTexture();
    this.styleTex = [
      slashTex,
      getMatrixSlashTexture(),
      getFlameSlashTexture(),
      getLaserSlashTexture(),
      getLightningSlashTexture(),
      getKatanaSlashTexture(),
    ];
    this.curTex = slashTex;

    for (let i = 0; i < ARC_POOL; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: slashTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
        opacity: 0,
      });
      const m = new THREE.Mesh(this.crescentGeo, mat);
      m.visible = false;
      m.frustumCulled = false;
      this.root.add(m);
      this.arcMesh.push(m);
      this.arcMat.push(mat);
    }
    for (let i = 0; i < WAVE_POOL; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: slashTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
        opacity: 0,
      });
      const m = new THREE.Mesh(this.waveGeo, mat);
      m.visible = false;
      m.frustumCulled = false;
      this.root.add(m);
      this.waveMesh.push(m);
      this.waveMat.push(mat);
    }
    for (let i = 0; i < RIFT_POOL; i++) {
      const mk = (hex: number, additive: boolean, vc: boolean, order: number): [THREE.Mesh, THREE.MeshBasicMaterial] => {
        const mat = new THREE.MeshBasicMaterial({
          color: hex,
          vertexColors: vc,
          transparent: true,
          blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
          depthWrite: false,
          depthTest: false,
          side: THREE.DoubleSide,
          fog: false,
          opacity: 0,
        });
        const m = new THREE.Mesh(this.riftGeo, mat);
        m.visible = false;
        m.frustumCulled = false;
        m.renderOrder = order;
        this.root.add(m);
        return [m, mat];
      };
      const [dark, darkMat] = mk(0x0a0112, false, false, 7);
      const [tear, tearMat] = mk(0x9333ea, true, true, 8);
      const [core, coreMat] = mk(0xffffff, true, true, 9);
      const tearB = new THREE.Mesh(this.riftGeo, tearMat);
      tearB.visible = false;
      tearB.frustumCulled = false;
      tearB.renderOrder = 8;
      this.root.add(tearB);
      this.riftDark.push(dark);
      this.riftDarkMat.push(darkMat);
      this.riftTear.push(tear);
      this.riftTearB.push(tearB);
      this.riftTearMat.push(tearMat);
      this.riftCore.push(core);
      this.riftCoreMat.push(coreMat);
      this.riftQ.push(new THREE.Quaternion());
    }
    for (let i = 0; i < SHOCK_POOL; i++) {
      const rm = new THREE.MeshBasicMaterial({
        map: ringTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
        opacity: 0,
      });
      const ring = new THREE.Mesh(this.ringGeo, rm);
      ring.visible = false;
      ring.frustumCulled = false;
      const dm = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
        opacity: 0,
      });
      const dome = new THREE.Mesh(this.domeGeo, dm);
      dome.visible = false;
      dome.frustumCulled = false;
      this.root.add(ring, dome);
      this.shRing.push(ring);
      this.shRingMat.push(rm);
      this.shDome.push(dome);
      this.shDomeMat.push(dm);
    }

    const vm = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: true });
    this.voxels = new THREE.InstancedMesh(this.voxelGeo, vm, VOXEL_POOL);
    this.voxels.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.voxels.frustumCulled = false;
    this.col.setRGB(1, 1, 1);
    for (let i = 0; i < VOXEL_POOL; i++) {
      this.voxels.setColorAt(i, this.col);
      this.m4.compose(this.v1.set(0, -999, 0), this.q.identity(), this.zeroScale);
      this.voxels.setMatrixAt(i, this.m4);
    }
    this.voxels.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    this.root.add(this.voxels);

    // pooled 3D pixel flames
    const fm = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.flames = new THREE.InstancedMesh(this.voxelGeo, fm, FLAME_POOL);
    this.flames.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.flames.frustumCulled = false;
    this.flames.renderOrder = 5;
    this.col.setRGB(0, 0, 0);
    for (let i = 0; i < FLAME_POOL; i++) {
      this.flames.setColorAt(i, this.col);
      this.m4.compose(this.v1.set(0, -999, 0), this.q.identity(), this.zeroScale);
      this.flames.setMatrixAt(i, this.m4);
    }
    this.flames.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    this.root.add(this.flames);

    // pooled 3D pixel lightning / beams / cut-lines (additive boxes)
    const bm = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.bolts = new THREE.InstancedMesh(this.voxelGeo, bm, BOLT_POOL);
    this.bolts.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.bolts.frustumCulled = false;
    this.bolts.renderOrder = 6;
    this.col.setRGB(0, 0, 0);
    for (let i = 0; i < BOLT_POOL; i++) {
      this.bolts.setColorAt(i, this.col);
      this.m4.compose(this.v1.set(0, -999, 0), this.q.identity(), this.zeroScale);
      this.bolts.setMatrixAt(i, this.m4);
    }
    this.bolts.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    this.root.add(this.bolts);

    // pooled small-cube pixel fissures (opaque shaded cubes, fogged like the arena)
    const fsm = new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: true, fog: true });
    this.fissures = new THREE.InstancedMesh(this.fissureGeo, fsm, FISSURE_POOL);
    this.fissures.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.fissures.frustumCulled = false;
    this.col.setRGB(0, 0, 0);
    for (let i = 0; i < FISSURE_POOL; i++) {
      this.fissures.setColorAt(i, this.col);
      this.m4.compose(this.v1.set(0, -999, 0), this.q.identity(), this.zeroScale);
      this.fissures.setMatrixAt(i, this.m4);
    }
    this.fissures.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    this.root.add(this.fissures);

    scene.add(this.root);
  }

  // -------------------------------------------------------------------------
  // Spawners
  // -------------------------------------------------------------------------

  private tint(hex: number, toWhite: number): THREE.Color {
    return this.col.setHex(hex).lerp(this.v1White, toWhite);
  }
  private readonly v1White = new THREE.Color(1, 1, 1);

  private spawnArc(
    ox: number,
    oy: number,
    oz: number,
    fx: number,
    fy: number,
    fz: number,
    roll: number,
    upSweep: boolean,
    from: number,
    to: number,
    scale: number,
    life: number,
    colorHex: number,
    delay: number,
    dist: number
  ): void {
    const i = this.arcHead;
    this.arcHead = (this.arcHead + 1) % ARC_POOL;
    const mesh = this.arcMesh[i];
    this.v1.set(fx, fy, fz);
    this.q.setFromUnitVectors(Z_AXIS, this.v1);
    this.q2.setFromAxisAngle(Z_AXIS, roll);
    this.q.multiply(this.q2);
    mesh.quaternion.copy(this.q);
    if (upSweep) {
      this.arcAxis[i * 3] = 0;
      this.arcAxis[i * 3 + 1] = 1;
      this.arcAxis[i * 3 + 2] = 0;
    } else {
      this.v2.set(1, 0, 0).applyQuaternion(this.q);
      this.arcAxis[i * 3] = this.v2.x;
      this.arcAxis[i * 3 + 1] = this.v2.y;
      this.arcAxis[i * 3 + 2] = this.v2.z;
    }
    this.arcBase[i * 3] = ox + fx * dist;
    this.arcBase[i * 3 + 1] = oy + fy * dist;
    this.arcBase[i * 3 + 2] = oz + fz * dist;
    this.arcFwd[i * 3] = fx;
    this.arcFwd[i * 3 + 1] = fy;
    this.arcFwd[i * 3 + 2] = fz;
    this.arcFrom[i] = from;
    this.arcTo[i] = to;
    this.arcScale[i] = scale;
    this.arcDrift[i] = dist * 0.35;
    this.arcLife[i] = life + delay;
    this.arcMax[i] = life;
    this.arcDelay[i] = delay;
    this.arcMat[i].map = this.curTex;
    this.arcMat[i].color.copy(this.tint(colorHex, 0.4));
    this.arcMat[i].opacity = 0;
    mesh.visible = delay <= 0;
    mesh.scale.setScalar(scale * 0.8);
    mesh.position.set(this.arcBase[i * 3], this.arcBase[i * 3 + 1], this.arcBase[i * 3 + 2]);
  }

  private spawnWave(
    ox: number,
    oy: number,
    oz: number,
    fx: number,
    fy: number,
    fz: number,
    charge: number,
    colorHex: number,
    plasma: boolean,
    scaleMul = 1,
    speed = 70,
    life = 0.45,
    voidFlame = false,
    tintHex = colorHex
  ): void {
    const i = this.waveHead;
    this.waveHead = (this.waveHead + 1) % WAVE_POOL;
    const mesh = this.waveMesh[i];
    this.v1.set(fx, fy, fz);
    this.q.setFromUnitVectors(Z_AXIS, this.v1);
    this.q2.setFromAxisAngle(Z_AXIS, Math.PI); // smile-shaped scythe, convex edge leads
    this.q.multiply(this.q2);
    mesh.quaternion.copy(this.q);
    this.wavePos[i * 3] = ox + fx * 1.2;
    this.wavePos[i * 3 + 1] = oy + fy * 1.2 - 0.1;
    this.wavePos[i * 3 + 2] = oz + fz * 1.2;
    this.waveDir[i * 3] = fx;
    this.waveDir[i * 3 + 1] = fy;
    this.waveDir[i * 3 + 2] = fz;
    this.waveScale[i] = 1.25 * (1 + charge * 0.9) * scaleMul;
    this.waveCharge[i] = charge;
    this.wavePlasma[i] = plasma ? 1 : 0;
    this.waveVoid[i] = voidFlame ? 1 : 0;
    this.waveSpeed[i] = speed;
    this.waveLife[i] = life;
    this.waveMax[i] = life;
    this.col.setHex(colorHex);
    this.waveColor[i * 3] = this.col.r;
    this.waveColor[i * 3 + 1] = this.col.g;
    this.waveColor[i * 3 + 2] = this.col.b;
    this.waveStyle[i] = this.curStyle;
    this.waveMat[i].map = this.curTex;
    this.waveMat[i].color.copy(this.tint(tintHex, 0.35));
    this.waveMat[i].opacity = 1;
    mesh.scale.setScalar(this.waveScale[i]);
    mesh.position.set(this.wavePos[i * 3], this.wavePos[i * 3 + 1], this.wavePos[i * 3 + 2]);
    mesh.visible = true;
  }

  /**
   * Map-cleaving rift: a luminous lens-shaped tear `len` metres long starting at (ox,oy,oz) and running along
   * (fx,fy,fz). Two crossed glow sheets + a black gash + a thin white-hot razor core, all animated in update().
   */
  private spawnRift(ox: number, oy: number, oz: number, fx: number, fy: number, fz: number, roll: number, len: number, life: number): void {
    const i = this.riftHead;
    this.riftHead = (this.riftHead + 1) % RIFT_POOL;
    // basis: x = forward, y = "up" across the sheet (rolled about forward for a diagonal cleave), z = x cross y
    let rx = -fz;
    let rz = fx;
    const rl = Math.hypot(rx, rz);
    if (rl < 1e-3) {
      rx = 1;
      rz = 0;
    } else {
      rx /= rl;
      rz /= rl;
    }
    const ux = -rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy;
    const wx = fy * uz - fz * uy;
    const wy = fz * ux - fx * uz;
    const wz = fx * uy - fy * ux;
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    this.v1.set(fx, fy, fz);
    this.v2.set(ux * cr + wx * sr, uy * cr + wy * sr, uz * cr + wz * sr);
    this.v3.set(wx * cr - ux * sr, wy * cr - uy * sr, wz * cr - uz * sr);
    this.m4.makeBasis(this.v1, this.v2, this.v3);
    this.riftQ[i].setFromRotationMatrix(this.m4);
    this.riftLife[i] = life;
    this.riftMax[i] = life;
    this.riftLen[i] = len;
    this.riftSeed[i] = Math.random() * 6.28;
    const px = ox + fx * 1.5;
    const py = oy + fy * 1.5;
    const pz = oz + fz * 1.5;
    this.riftDark[i].position.set(px, py, pz);
    this.riftTear[i].position.set(px, py, pz);
    this.riftTearB[i].position.set(px, py, pz);
    this.riftCore[i].position.set(px, py, pz);
    this.riftDark[i].visible = true;
    this.riftTear[i].visible = true;
    this.riftTearB[i].visible = true;
    this.riftCore[i].visible = true;
    this.riftDarkMat[i].opacity = 0;
    this.riftTearMat[i].opacity = 0;
    this.riftCoreMat[i].opacity = 0;
  }

  private spawnShock(x: number, y: number, z: number, radius: number, life: number, colorHex: number, dome: boolean): void {
    const i = this.shHead;
    this.shHead = (this.shHead + 1) % SHOCK_POOL;
    this.shLife[i] = life;
    this.shMax[i] = life;
    this.shR[i] = radius;
    this.shDomeOn[i] = dome ? 1 : 0;
    const ring = this.shRing[i];
    ring.position.set(x, y, z);
    ring.scale.set(0.1, 1, 0.1);
    ring.visible = true;
    this.shRingMat[i].color.copy(this.tint(colorHex, 0.25));
    this.shRingMat[i].opacity = 1;
    const dm = this.shDome[i];
    dm.position.set(x, y, z);
    dm.scale.setScalar(0.1);
    dm.visible = dome;
    this.shDomeMat[i].color.copy(this.tint(colorHex, 0.55));
    this.shDomeMat[i].opacity = dome ? 0.5 : 0;
  }

  /** Spawn one voxel (debris cube / spark). */
  private spawnVoxel(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    scale: number,
    r: number,
    g: number,
    b: number,
    flat = 0
  ): void {
    const i = this.vHead;
    this.vHead = (this.vHead + 1) % VOXEL_POOL;
    this.vflat[i] = flat;
    this.vpx[i] = x;
    this.vpy[i] = y;
    this.vpz[i] = z;
    this.vvx[i] = vx;
    this.vvy[i] = vy;
    this.vvz[i] = vz;
    this.vlife[i] = life;
    this.vmax[i] = life;
    this.vscale[i] = scale;
    this.vrx[i] = Math.random() * 6.28;
    this.vry[i] = Math.random() * 6.28;
    this.valive[i] = 1;
    const ic = this.voxels.instanceColor;
    if (ic) {
      ic.setXYZ(i, r, g, b);
      this.voxColDirty = true;
    }
  }

  /** Radial burst of voxels around a point. */
  private burst(
    x: number,
    y: number,
    z: number,
    count: number,
    speed: number,
    up: number,
    colorHex: number,
    life: number,
    scale: number,
    dirX = 0,
    dirZ = 0,
    dirBias = 0
  ): void {
    this.col.setHex(colorHex);
    const br = this.col.r;
    const bg = this.col.g;
    const bb = this.col.b;
    for (let k = 0; k < count; k++) {
      const a = Math.random() * Math.PI * 2;
      const el = Math.random() * 1.2 - 0.25;
      const sp = speed * (0.35 + Math.random() * 0.75);
      const cx = Math.cos(a) * Math.cos(el);
      const cz = Math.sin(a) * Math.cos(el);
      const vx = cx * sp + dirX * dirBias * (0.5 + Math.random());
      const vz = cz * sp + dirZ * dirBias * (0.5 + Math.random());
      const vy = Math.sin(el) * sp * 0.7 + up * (0.5 + Math.random() * 0.8);
      const tone = 0.75 + Math.random() * 0.9;
      const white = Math.random() < 0.18 ? 1 : 0;
      this.spawnVoxel(
        x,
        y,
        z,
        vx,
        vy,
        vz,
        life * (0.6 + Math.random() * 0.7),
        scale * (0.6 + Math.random() * 0.8),
        white ? 2 : br * tone,
        white ? 2 : bg * tone,
        white ? 2 : bb * tone
      );
    }
  }

  /** streak >= 7 (PLASMA OVERDRIVE) switches the attack flames to cyan/magenta plasma. */
  spawnAttack(p: AttackVfxPayload, streak = 0): void {
    const plasma = streak >= 7;
    let fx = p.dx;
    let fy = p.dy;
    let fz = p.dz;
    const len = Math.hypot(fx, fy, fz);
    if (len < 1e-4) {
      fx = 0;
      fy = 0;
      fz = -1;
    } else {
      fx /= len;
      fy /= len;
      fz /= len;
    }
    const ox = p.ox;
    const oy = p.oy;
    const oz = p.oz;
    const c = p.colorHex;
    const ch = Math.max(0, Math.min(1, p.charge));

    switch (p.kind) {
      case AttackKind.Slash1:
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, -0.5, false, -1.9, 1.9, 1.0, 0.26, c, 0, 2.1);
        break;
      case AttackKind.Slash2:
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, 0.5, false, 1.9, -1.9, 1.0, 0.26, c, 0, 2.1);
        break;
      case AttackKind.Slash3:
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, -0.75, false, -2.2, 2.2, 1.25, 0.32, c, 0, 2.3);
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, 0.75, false, 2.2, -2.2, 1.25, 0.32, c, 0.06, 2.3);
        this.burst(ox + fx * 2.4, oy + fy * 2.4, oz + fz * 2.4, 10, 7, 2, c, 0.35, 0.12);
        this.spawnFlameBurst(ox + fx * 2.2, oy + fy * 2.2, oz + fz * 2.2, 9, plasma);
        this.spawnFlameBurst(ox + fx * 1.4, oy + fy * 1.4 - 0.1, oz + fz * 1.4, 5, plasma);
        break;
      case AttackKind.FlashWave:
        this.spawnWave(ox, oy, oz, fx, fy, fz, ch, c, plasma);
        this.spawnFlameBurst(ox + fx * 1.4, oy + fy * 1.4 - 0.1, oz + fz * 1.4, 6 + Math.round(ch * 14), plasma);
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, 0, false, 0, 0, 0.9, 0.2, c, 0, 1.6);
        break;
      case AttackKind.Uppercut:
        this.spawnArc(ox, oy - 0.8, oz, fx, 0, fz, 0, true, -0.4, 2.8, 1.4, 0.3, c, 0, 1.7);
        this.spawnArc(ox, oy - 0.8, oz, fx, 0, fz, 0, true, -0.8, 2.4, 1.0, 0.3, c, 0.05, 1.5);
        this.burst(ox + fx * 1.5, oy - 0.9, oz + fz * 1.5, 14, 6, 6, c, 0.4, 0.12);
        this.spawnFlameBurst(ox + fx * 1.3, oy - 0.8, oz + fz * 1.3, 8, plasma);
        for (let k = 0; k < 8; k++) {
          this.spawnFlame(
            ox + fx * 1.2 + (Math.random() - 0.5) * 0.7,
            oy - 0.7 + k * 0.3,
            oz + fz * 1.2 + (Math.random() - 0.5) * 0.7,
            (Math.random() - 0.5) * 1.2,
            5 + Math.random() * 4,
            (Math.random() - 0.5) * 1.2,
            0.5 + Math.random() * 0.4,
            0.22 + Math.random() * 0.14,
            plasma
          );
        }
        break;
      case AttackKind.FlashSlam: {
        const gy = oy - 0.35;
        this.spawnShock(ox, gy, oz, 7.8 * (1 + ch * 0.2), 0.5, c, true);
        this.spawnShock(ox, gy + 0.05, oz, 4.2, 0.32, 0xffffff, false);
        this.burst(ox, gy + 0.2, oz, 34, 13, 5, c, 0.6, 0.18);
        this.flameRing(ox, gy + 0.2, oz, 26, 9, plasma);
        this.spawnFlameBurst(ox, gy + 0.3, oz, 12, plasma);
        break;
      }
      case AttackKind.FlashNova: {
        const gy = oy - 0.35;
        this.spawnShock(ox, gy, oz, 6.8, 0.55, c, true);
        this.spawnShock(ox, oy + 0.15, oz, 4.6, 0.4, 0xffffff, false);
        for (let k = 0; k < 4; k++) {
          const a = (k / 4) * Math.PI * 2 + 0.4;
          this.spawnArc(ox, oy + 0.25, oz, Math.cos(a), 0, Math.sin(a), k % 2 === 0 ? -0.3 : 0.3, false, -1.2, 1.2, 1.3, 0.4, c, 0.02 * k, 1.4);
        }
        this.burst(ox, gy + 0.3, oz, 26, 12, 3, c, 0.5, 0.15);
        this.flameRing(ox, gy + 0.3, oz, 24, 8, plasma);
        this.flameRing(ox, oy + 0.3, oz, 14, 5, plasma);
        break;
      }
      case AttackKind.WorldSlash: {
        // ENORMOUS map-cleaving slash: rift tear + colossal crescent waves + storm of void flames and debris
        this.spawnRift(ox, oy - 1.0, oz, fx, fy, fz, -0.55, RIFT_LENGTH, 0.95);
        this.spawnWave(ox, oy, oz, fx, fy, fz, 0, 0xe879f9, true, 9, 130, 0.95, true);
        this.spawnWave(ox, oy, oz, fx, fy, fz, 0, 0xffffff, false, 5.5, 170, 0.8, true);
        this.spawnShock(ox, oy - 1.2, oz, 24, 0.65, 0xc026d3, true);
        this.spawnShock(ox, oy - 1.1, oz, 11, 0.42, 0xffffff, false);
        this.burst(ox + fx * 3, oy + fy * 3, oz + fz * 3, 40, 18, 6, 0xc026d3, 0.8, 0.2);
        this.burst(ox + fx * 3, oy + fy * 3, oz + fz * 3, 18, 14, 4, 0xffffff, 0.6, 0.16);
        for (let k = 0; k < 90; k++) {
          const t = 3 + Math.pow(Math.random(), 0.8) * (RIFT_LENGTH - 3);
          this.spawnFlame(
            ox + fx * t + (Math.random() - 0.5) * 6,
            oy - 0.6 + fy * t + (Math.random() - 0.5) * 9,
            oz + fz * t + (Math.random() - 0.5) * 6,
            (Math.random() - 0.5) * 5,
            2 + Math.random() * 9,
            (Math.random() - 0.5) * 5,
            0.7 + Math.random() * 0.8,
            0.45 + Math.random() * 0.9,
            true,
            true
          );
        }
        for (let k = 0; k < 48; k++) {
          const t = 4 + Math.random() * (RIFT_LENGTH - 4);
          const white = Math.random() < 0.3;
          const tone = 0.7 + Math.random() * 0.6;
          this.spawnVoxel(
            ox + fx * t + (Math.random() - 0.5) * 5,
            oy - 0.6 + fy * t + (Math.random() - 0.5) * 8,
            oz + fz * t + (Math.random() - 0.5) * 5,
            (Math.random() - 0.5) * 16,
            6 + Math.random() * 16,
            (Math.random() - 0.5) * 16,
            0.9 + Math.random() * 0.9,
            0.25 + Math.random() * 0.45,
            white ? 2 : 0.58 * tone,
            white ? 2 : 0.2 * tone,
            white ? 2 : 0.92 * tone
          );
        }
        break;
      }
      default:
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, -0.5, false, -1.9, 1.9, 1.0, 0.26, c, 0, 2.1);
        break;
    }
  }

  /** Pop of sparks + ring when an air orb is triggered / a pickup is touched. */
  spawnOrbBurst(x: number, y: number, z: number, colorHex: number): void {
    this.spawnShock(x, y, z, 3.6, 0.4, colorHex, true);
    this.burst(x, y, z, 22, 7, 4, colorHex, 0.5, 0.13);
    this.burst(x, y, z, 8, 5, 3, 0xffffff, 0.35, 0.1);
    this.spawnFlameBurst(x, y, z, 5, false);
  }

  /** Bigger version for map pickups (World Slash orb = void-violet, Shield = cyan). */
  spawnPickupBurst(x: number, y: number, z: number, colorHex: number, isWorldSlash: boolean): void {
    this.spawnShock(x, y, z, isWorldSlash ? 9 : 5, 0.55, colorHex, true);
    this.spawnShock(x, y, z, isWorldSlash ? 5 : 3, 0.35, 0xffffff, false);
    this.burst(x, y, z, isWorldSlash ? 40 : 26, isWorldSlash ? 12 : 9, 5, colorHex, 0.7, 0.15);
    this.burst(x, y, z, 12, 8, 4, 0xffffff, 0.45, 0.11);
    if (isWorldSlash) {
      for (let k = 0; k < 14; k++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 1 + Math.random() * 4;
        this.spawnFlame(x, y + Math.random() * 0.6, z, Math.cos(a) * sp, 2 + Math.random() * 6, Math.sin(a) * sp, 0.6 + Math.random() * 0.5, 0.3 + Math.random() * 0.4, true, true);
      }
    }
  }

  spawnBlockBreak(
    x: number,
    y: number,
    z: number,
    hx: number,
    hy: number,
    hz: number,
    colorHex: number,
    isCore: boolean,
    lightweight = false
  ): void {
    const vol = hx * hy * hz * 8;
    const n = lightweight ? 4 : Math.max(8, Math.min(30, Math.round(vol * 4 + 8)));
    this.col.setHex(colorHex);
    const br = this.col.r;
    const bg = this.col.g;
    const bb = this.col.b;
    for (let k = 0; k < n; k++) {
      const px = x + (Math.random() * 2 - 1) * hx;
      const py = y + (Math.random() * 2 - 1) * hy;
      const pz = z + (Math.random() * 2 - 1) * hz;
      const dx = px - x;
      const dy = py - y;
      const dz = pz - z;
      const dl = Math.hypot(dx, dy, dz) || 1;
      const sp = 3 + Math.random() * 6;
      const tone = 0.7 + Math.random() * 0.9;
      this.spawnVoxel(
        px,
        py,
        pz,
        (dx / dl) * sp,
        (dy / dl) * sp + 3 + Math.random() * 4,
        (dz / dl) * sp,
        lightweight ? 0.55 + Math.random() * 0.45 : 0.8 + Math.random() * 0.8,
        lightweight ? 0.18 + Math.random() * 0.22 : 0.16 + Math.random() * 0.2,
        br * tone,
        bg * tone,
        bb * tone
      );
    }
    if (isCore) {
      this.spawnShock(x, y, z, CORE_EXPLOSION_RADIUS * 1.05, 0.5, 0xff3a8a, true);
      this.spawnShock(x, Math.max(0.05, y - hy), z, CORE_EXPLOSION_RADIUS * 0.7, 0.34, 0xffd23a, false);
      this.burst(x, y, z, 54, 16, 6, 0xffb040, 0.7, 0.14);
      this.burst(x, y, z, 24, 10, 4, 0xff2a85, 0.6, 0.2);
      this.spawnFlameBurst(x, y, z, 40, false);
      this.spawnFlameBurst(x, y, z, 14, true);
      this.flameRing(x, Math.max(0.2, y - hy * 0.5), z, 22, 10, false);
    } else {
      this.burst(x, y, z, lightweight ? 2 : 6, 4, 2, 0xffffff, 0.35, 0.1);
    }
  }

  // -------------------------------------------------------------------------
  // Flames
  // -------------------------------------------------------------------------

  /** One rising 3D pixel flame cube. plasma = cyan/magenta ramp (killstreak >= 7). */
  spawnFlame(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    scale: number,
    plasma = false,
    voidFlame = false
  ): void {
    const i = this.fHead;
    this.fHead = (this.fHead + 1) % FLAME_POOL;
    this.fpx[i] = x;
    this.fpy[i] = y;
    this.fpz[i] = z;
    this.fvx[i] = vx;
    this.fvy[i] = vy;
    this.fvz[i] = vz;
    this.flife[i] = life;
    this.fmax[i] = life;
    this.fscale[i] = scale;
    this.fseed[i] = Math.random() * 6.28;
    this.fplasma[i] = voidFlame ? 2 : plasma ? 1 : 0;
    this.falive[i] = 1;
  }

  /** Puff of rising flames around a point. */
  spawnFlameBurst(x: number, y: number, z: number, count: number, plasma = false): void {
    for (let k = 0; k < count; k++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 0.6 + Math.random() * 3.2;
      this.spawnFlame(
        x + (Math.random() - 0.5) * 0.4,
        y + (Math.random() - 0.5) * 0.3,
        z + (Math.random() - 0.5) * 0.4,
        Math.cos(a) * sp,
        2.2 + Math.random() * 5,
        Math.sin(a) * sp,
        0.45 + Math.random() * 0.5,
        0.16 + Math.random() * 0.2,
        plasma
      );
    }
  }

  /** Expanding horizontal ring of flames (slam / nova). */
  private flameRing(x: number, y: number, z: number, count: number, speed: number, plasma: boolean): void {
    const off = Math.random() * 6.28;
    for (let k = 0; k < count; k++) {
      const a = off + (k / count) * Math.PI * 2;
      const sp = speed * (0.75 + Math.random() * 0.5);
      this.spawnFlame(
        x + Math.cos(a) * 0.5,
        y,
        z + Math.sin(a) * 0.5,
        Math.cos(a) * sp,
        1.5 + Math.random() * 3.5,
        Math.sin(a) * sp,
        0.4 + Math.random() * 0.4,
        0.2 + Math.random() * 0.16,
        plasma
      );
    }
  }

  // -------------------------------------------------------------------------
  // Surface scars & block damage
  // -------------------------------------------------------------------------

  /**
   * 3D tumbling pixel rock/metal debris chips, neon sparks & embers on non-destructible surfaces
   * (zero flat 2D PNG decal stickers). Scaled by attack strength.
   */
  spawnSurfaceScar(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    kind: number,
    colorHex: number,
    flameBoost = false,
    plasma = false
  ): void {
    let nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-4) {
      nx = 0;
      ny = 1;
      nz = 0;
      nl = 1;
    }
    nx /= nl;
    ny /= nl;
    nz /= nl;

    const isWorld = kind === AttackKind.WorldSlash;
    const crater = kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova;
    const heavy = kind === AttackKind.FlashWave || kind === AttackKind.Slash3 || kind === AttackKind.Uppercut;

    const chips = isWorld ? 40 : crater ? 26 : heavy ? 18 : 8;
    const baseSize = isWorld ? 0.14 : crater ? 0.11 : heavy ? 0.095 : 0.07;
    const sc = isWorld ? 6.0 : crater ? 4.4 : heavy ? 2.4 : 1.5;

    this.col.setHex(colorHex);
    const tintR = this.col.r;
    const tintG = this.col.g;
    const tintB = this.col.b;

    for (let k = 0; k < chips; k++) {
      const sp = (isWorld ? 9.5 : crater ? 6.5 : heavy ? 5.0 : 3.5) * (0.45 + Math.random() * 0.9);
      const tx = (Math.random() - 0.5) * 2;
      const ty = (Math.random() - 0.5) * 2;
      const tz = (Math.random() - 0.5) * 2;
      const rMode = Math.random();
      const tone = 0.18 + Math.random() * 0.25;
      let vr = tone;
      let vg = tone * 0.8;
      let vb = tone * 0.9;
      if (isWorld && rMode < 0.55) {
        vr = 1.1;
        vg = 0.28;
        vb = 1.65;
      } else if (rMode < 0.35) {
        vr = 2;
        vg = 0.72;
        vb = 0.14;
      } else if (rMode < 0.62) {
        vr = tintR * 1.4;
        vg = tintG * 1.4;
        vb = tintB * 1.4;
      }
      this.spawnVoxel(
        x + nx * 0.08 + tx * 0.07 * sc,
        y + ny * 0.08 + ty * 0.07 * sc,
        z + nz * 0.08 + tz * 0.07 * sc,
        nx * sp * 0.95 + tx * sp * 0.65,
        ny * sp * 0.95 + ty * sp * 0.45 + 2.2 + Math.random() * 2.5,
        nz * sp * 0.95 + tz * sp * 0.65,
        0.48 + Math.random() * 0.52,
        baseSize + Math.random() * 0.1,
        vr,
        vg,
        vb
      );
    }

    const flames = (isWorld ? 14 : crater ? 9 : heavy ? 5 : 3) + (flameBoost ? 6 : 0);
    const spread = (crater ? 0.22 : 0.16) * sc;
    for (let k = 0; k < flames; k++) {
      this.spawnFlame(
        x + nx * 0.12 + (Math.random() - 0.5) * spread * 2,
        y + ny * 0.12 + (Math.random() - 0.5) * spread * 2,
        z + nz * 0.12 + (Math.random() - 0.5) * spread * 2,
        nx * 1.3 + (Math.random() - 0.5) * 1.8,
        1.9 + Math.random() * 3.6 + (flameBoost ? 1.5 : 0),
        nz * 1.3 + (Math.random() - 0.5) * 1.8,
        0.55 + Math.random() * 0.6,
        0.14 + Math.random() * 0.18,
        plasma,
        isWorld
      );
    }
  }

  /** Non-lethal hit on a destructible: crisp voxel chips + glowing orange sparks, scaled by remaining HP. */
  spawnBlockDamage(x: number, y: number, z: number, hx: number, hy: number, hz: number, colorHex: number, hpRatio: number): void {
    const dmg = 1 - Math.max(0, Math.min(1, hpRatio));
    this.col.setHex(colorHex);
    const br = this.col.r;
    const bg = this.col.g;
    const bb = this.col.b;
    const n = 5 + Math.round(dmg * 7);
    for (let k = 0; k < n; k++) {
      // chips peel off the faces of the block
      const face = Math.floor(Math.random() * 3);
      const sgn = Math.random() < 0.5 ? -1 : 1;
      let ox = (Math.random() * 2 - 1) * hx;
      let oy = (Math.random() * 2 - 1) * hy;
      let oz = (Math.random() * 2 - 1) * hz;
      if (face === 0) ox = sgn * hx;
      else if (face === 1) oy = sgn * hy;
      else oz = sgn * hz;
      const dl = Math.hypot(ox, oy, oz) || 1;
      const sp = 2.5 + Math.random() * 4;
      const tone = 0.7 + Math.random() * 0.8;
      this.spawnVoxel(
        x + ox,
        y + oy,
        z + oz,
        (ox / dl) * sp,
        (oy / dl) * sp + 2 + Math.random() * 3,
        (oz / dl) * sp,
        0.55 + Math.random() * 0.5,
        0.1 + Math.random() * 0.12,
        br * tone,
        bg * tone,
        bb * tone
      );
    }
    // glowing molten sparks
    const sparks = 4 + Math.round(dmg * 5);
    for (let k = 0; k < sparks; k++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 3 + Math.random() * 5;
      this.spawnVoxel(
        x + (Math.random() * 2 - 1) * hx,
        y + (Math.random() * 2 - 1) * hy,
        z + (Math.random() * 2 - 1) * hz,
        Math.cos(a) * sp,
        2 + Math.random() * 5,
        Math.sin(a) * sp,
        0.3 + Math.random() * 0.35,
        0.07 + Math.random() * 0.06,
        2,
        0.55 + Math.random() * 0.4,
        0.08
      );
    }
    const fl = 2 + Math.round(dmg * 4);
    for (let k = 0; k < fl; k++) {
      this.spawnFlame(
        x + (Math.random() * 2 - 1) * hx,
        y + hy * (0.2 + Math.random() * 0.8),
        z + (Math.random() * 2 - 1) * hz,
        (Math.random() - 0.5) * 1.5,
        1.8 + Math.random() * 3,
        (Math.random() - 0.5) * 1.5,
        0.4 + Math.random() * 0.4,
        0.12 + Math.random() * 0.12 + dmg * 0.08,
        false
      );
    }
  }

  spawnDash(x: number, y: number, z: number, dx: number, dz: number, colorHex: number): void {
    const len = Math.hypot(dx, dz) || 1;
    const nx = dx / len;
    const nz = dz / len;
    this.burst(x - nx * 0.4, y + 0.9, z - nz * 0.4, 16, 5, 0.5, colorHex, 0.35, 0.1, -nx, -nz, 10);
    this.spawnShock(x, y + 0.9, z, 1.9, 0.22, colorHex, false);
  }

  spawnWallKick(x: number, y: number, z: number, nx: number, nz: number, colorHex: number): void {
    this.burst(x, y + 0.9, z, 14, 4, 3, colorHex, 0.4, 0.1, nx, nz, 7);
    this.burst(x, y + 0.9, z, 6, 3, 2, 0xffffff, 0.3, 0.08, nx, nz, 5);
  }

  spawnJumpPad(x: number, y: number, z: number): void {
    this.spawnShock(x, y + 0.2, z, 3.4, 0.45, 0xffe14a, false);
    this.burst(x, y + 0.3, z, 20, 4, 14, 0x39ffb0, 0.7, 0.12);
  }

  spawnHit(x: number, y: number, z: number, colorHex: number, isKill: boolean, damage = 25): void {
    if (isKill) {
      this.spawnShock(x, y, z, 4.8, 0.44, 0xff2a6d, true);
      this.spawnShock(x, y, z, 3.2, 0.28, 0xffffff, false);
      this.burst(x, y, z, 44, 15, 7, colorHex, 0.78, 0.17);
      this.burst(x, y, z, 18, 11, 5, 0xffffff, 0.52, 0.13);
      for (let k = 0; k < 12; k++) {
        this.spawnVoxel(
          x + (Math.random() - 0.5) * 0.6,
          y + Math.random() * 0.5,
          z + (Math.random() - 0.5) * 0.6,
          (Math.random() - 0.5) * 4,
          8 + Math.random() * 14,
          (Math.random() - 0.5) * 4,
          0.65 + Math.random() * 0.45,
          0.14 + Math.random() * 0.1,
          2,
          1.45,
          0.28
        );
      }
      this.spawnFlameBurst(x, y, z, 16, false);
    } else {
      const heavy = damage >= 50;
      this.spawnShock(x, y, z, heavy ? 2.4 : 1.6, 0.22, heavy ? 0xffd23a : colorHex, false);
      this.burst(x, y, z, heavy ? 24 : 16, heavy ? 10 : 7.5, 3, heavy ? 0xffd23a : colorHex, 0.44, 0.12);
      this.burst(x, y, z, heavy ? 8 : 6, 6, 2.5, 0xffffff, 0.32, 0.09);
    }
  }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------

  update(dt: number): void {
    // ---- arcs
    for (let i = 0; i < ARC_POOL; i++) {
      const life = this.arcLife[i];
      if (life <= 0) continue;
      const mesh = this.arcMesh[i];
      const nl = life - dt;
      this.arcLife[i] = nl;
      const max = this.arcMax[i];
      const age = max - nl; // may be negative while delayed
      if (age < 0) continue;
      if (nl <= 0) {
        mesh.visible = false;
        this.arcMat[i].opacity = 0;
        continue;
      }
      mesh.visible = true;
      const t = Math.min(1, age / max);
      const e = easeOutCubic(t);
      const off = this.arcFrom[i] + (this.arcTo[i] - this.arcFrom[i]) * e;
      const drift = this.arcDrift[i] * t;
      mesh.position.set(
        this.arcBase[i * 3] + this.arcAxis[i * 3] * off + this.arcFwd[i * 3] * drift,
        this.arcBase[i * 3 + 1] + this.arcAxis[i * 3 + 1] * off + this.arcFwd[i * 3 + 1] * drift,
        this.arcBase[i * 3 + 2] + this.arcAxis[i * 3 + 2] * off + this.arcFwd[i * 3 + 2] * drift
      );
      mesh.scale.setScalar(this.arcScale[i] * (0.8 + 0.4 * e));
      const a = t < 0.15 ? t / 0.15 : 1 - (t - 0.15) / 0.85;
      this.arcMat[i].opacity = Math.pow(Math.max(0, a), 1.2);
    }

    // ---- waves
    for (let i = 0; i < WAVE_POOL; i++) {
      const life = this.waveLife[i];
      if (life <= 0) continue;
      const mesh = this.waveMesh[i];
      const nl = life - dt;
      this.waveLife[i] = nl;
      if (nl <= 0) {
        mesh.visible = false;
        continue;
      }
      const speed = this.waveSpeed[i];
      const dx = this.waveDir[i * 3] * speed * dt;
      const dy = this.waveDir[i * 3 + 1] * speed * dt;
      const dz = this.waveDir[i * 3 + 2] * speed * dt;
      this.wavePos[i * 3] += dx;
      this.wavePos[i * 3 + 1] += dy;
      this.wavePos[i * 3 + 2] += dz;
      mesh.position.set(this.wavePos[i * 3], this.wavePos[i * 3 + 1], this.wavePos[i * 3 + 2]);
      const t = 1 - nl / this.waveMax[i];
      const sc = this.waveScale[i] * (0.9 + t * 0.25);
      mesh.scale.set(sc, sc, sc);
      this.waveMat[i].opacity = t < 0.65 ? 1 : 1 - (t - 0.65) / 0.35;
      // trailing pixel sparks
      const r = this.waveColor[i * 3];
      const g = this.waveColor[i * 3 + 1];
      const b = this.waveColor[i * 3 + 2];
      for (let k = 0; k < 2; k++) {
        const sp = 1.2 * this.waveScale[i];
        this.spawnVoxel(
          this.wavePos[i * 3] + (Math.random() - 0.5) * 2.2 * this.waveScale[i],
          this.wavePos[i * 3 + 1] + (Math.random() - 0.5) * 1.6 * this.waveScale[i],
          this.wavePos[i * 3 + 2] + (Math.random() - 0.5) * 2.2 * this.waveScale[i],
          (Math.random() - 0.5) * sp - this.waveDir[i * 3] * 4,
          (Math.random() - 0.5) * sp * 0.5 + 0.5,
          (Math.random() - 0.5) * sp - this.waveDir[i * 3 + 2] * 4,
          0.28 + Math.random() * 0.2,
          0.09 + Math.random() * 0.07,
          Math.min(2, r * 1.6 + 0.3),
          Math.min(2, g * 1.6 + 0.3),
          Math.min(2, b * 1.6 + 0.3)
        );
      }
      // trailing pixel flames — thicker when charged
      const wch = this.waveCharge[i];
      const nf = wch > 0.45 ? 2 : 1;
      const wsc = this.waveScale[i];
      for (let k = 0; k < nf; k++) {
        this.spawnFlame(
          this.wavePos[i * 3] + (Math.random() - 0.5) * 2.0 * wsc,
          this.wavePos[i * 3 + 1] + (Math.random() - 0.5) * 1.2 * wsc,
          this.wavePos[i * 3 + 2] + (Math.random() - 0.5) * 2.0 * wsc,
          -this.waveDir[i * 3] * 3 + (Math.random() - 0.5) * 1.5,
          1 + Math.random() * 2.5,
          -this.waveDir[i * 3 + 2] * 3 + (Math.random() - 0.5) * 1.5,
          0.35 + Math.random() * 0.3,
          0.14 + wch * 0.14 + Math.random() * 0.08 + (this.waveVoid[i] === 1 ? this.waveScale[i] * 0.05 : 0),
          this.wavePlasma[i] === 1,
          this.waveVoid[i] === 1
        );
      }
    }

    // ---- World Slash rifts
    for (let i = 0; i < RIFT_POOL; i++) {
      const life = this.riftLife[i];
      if (life <= 0) continue;
      const nl = life - dt;
      this.riftLife[i] = nl;
      if (nl <= 0) {
        this.riftCore[i].visible = false;
        this.riftTear[i].visible = false;
        this.riftTearB[i].visible = false;
        this.riftDark[i].visible = false;
        continue;
      }
      const a = 1 - nl / this.riftMax[i];
      const grow = easeOutCubic(Math.min(1, a / 0.14));
      const width = a < 0.14 ? a / 0.14 : Math.pow(Math.max(0, 1 - (a - 0.14) / 0.86), 1.5);
      const fade = a < 0.7 ? 1 : 1 - (a - 0.7) / 0.3;
      const len = this.riftLen[i] * grow;
      const seed = this.riftSeed[i];
      const jit = 1 + 0.16 * Math.sin(this.flameTime * 41 + seed) + (Math.random() - 0.5) * 0.18;
      const bq = this.riftQ[i];

      const dark = this.riftDark[i];
      dark.quaternion.copy(bq);
      dark.scale.set(len, 7 * width * jit, 1);
      this.riftDarkMat[i].opacity = 0.86 * fade;

      const tear = this.riftTear[i];
      this.q2.setFromAxisAngle(X_AXIS, (Math.random() - 0.5) * 0.08);
      tear.quaternion.copy(bq).multiply(this.q2);
      tear.scale.set(len, 11 * width * jit, 1);
      const tearB = this.riftTearB[i];
      this.q2.setFromAxisAngle(X_AXIS, Math.PI / 2 + (Math.random() - 0.5) * 0.08);
      tearB.quaternion.copy(bq).multiply(this.q2);
      tearB.scale.set(len, 9 * width * jit, 1);
      this.riftTearMat[i].color.setHex(0x9333ea).lerp(this.v1White, 0.12 + 0.2 * (0.5 + 0.5 * Math.sin(this.flameTime * 33 + seed)));
      this.riftTearMat[i].opacity = 0.9 * fade;

      const core = this.riftCore[i];
      core.quaternion.copy(bq);
      core.scale.set(len, 1.0 * width, 1);
      this.riftCoreMat[i].opacity = Math.min(1, (a < 0.3 ? 1 : 1 - (a - 0.3) / 0.7) * 1.2) * fade;
    }

    // ---- shockwaves
    for (let i = 0; i < SHOCK_POOL; i++) {
      const life = this.shLife[i];
      if (life <= 0) continue;
      const nl = life - dt;
      this.shLife[i] = nl;
      if (nl <= 0) {
        this.shRing[i].visible = false;
        this.shDome[i].visible = false;
        continue;
      }
      const t = 1 - nl / this.shMax[i];
      const e = easeOutCubic(t);
      const r = this.shR[i] * (0.08 + 0.92 * e);
      this.shRing[i].scale.set(r, 1, r);
      this.shRingMat[i].opacity = Math.pow(1 - t, 1.3);
      if (this.shDomeOn[i] === 1) {
        const te = Math.min(1, t * 2.4);
        const dr = this.shR[i] * 0.55 * easeOutCubic(te);
        this.shDome[i].scale.set(dr, dr * 0.7, dr);
        this.shDomeMat[i].opacity = 0.5 * (1 - te);
        this.shDome[i].visible = te < 1;
      }
    }

    // ---- voxels
    const vox = this.voxels;
    let anyMat = false;
    for (let i = 0; i < VOXEL_POOL; i++) {
      if (this.valive[i] === 0) continue;
      const nl = this.vlife[i] - dt;
      this.vlife[i] = nl;
      if (nl <= 0) {
        this.valive[i] = 0;
        this.m4.compose(this.v1.set(0, -999, 0), this.q.identity(), this.zeroScale);
        vox.setMatrixAt(i, this.m4);
        anyMat = true;
        continue;
      }
      this.vvy[i] -= VOXEL_GRAVITY * dt;
      const x = this.vpx[i] + this.vvx[i] * dt;
      let y = this.vpy[i] + this.vvy[i] * dt;
      const z = this.vpz[i] + this.vvz[i] * dt;
      if (y < 0 && y > -1.5 && Math.abs(x) < ARENA_HALF_EXTENT && Math.abs(z) < ARENA_HALF_EXTENT) {
        y = 0;
        this.vvy[i] = -this.vvy[i] * 0.42;
        this.vvx[i] *= 0.72;
        this.vvz[i] *= 0.72;
        if (Math.abs(this.vvy[i]) < 1) this.vvy[i] = 0;
      }
      this.vpx[i] = x;
      this.vpy[i] = y;
      this.vpz[i] = z;
      this.vrx[i] += dt * (6 + Math.abs(this.vvx[i]) * 0.6);
      this.vry[i] += dt * (8 + Math.abs(this.vvz[i]) * 0.6);
      const f = nl / this.vmax[i];
      const s = this.vscale[i] * (f < 0.35 ? f / 0.35 : 1);
      this.euler.set(this.vrx[i], this.vry[i], 0);
      this.q.setFromEuler(this.euler);
      this.v1.set(x, y, z);
      this.v2.set(s, s, s);
      this.m4.compose(this.v1, this.q, this.v2);
      vox.setMatrixAt(i, this.m4);
      anyMat = true;
    }
    if (anyMat || this.voxDirty) {
      vox.instanceMatrix.needsUpdate = true;
      this.voxDirty = false;
    }
    if (this.voxColDirty && vox.instanceColor) {
      vox.instanceColor.needsUpdate = true;
      this.voxColDirty = false;
    }

    // ---- 3D pixel flames
    this.flameTime += dt;
    const ft = this.flameTime;
    const fl = this.flames;
    let anyFlame = false;
    const damp = Math.exp(-1.6 * dt);
    for (let i = 0; i < FLAME_POOL; i++) {
      if (this.falive[i] === 0) continue;
      const nl = this.flife[i] - dt;
      this.flife[i] = nl;
      if (nl <= 0) {
        this.falive[i] = 0;
        this.m4.compose(this.v1.set(0, -999, 0), this.q.identity(), this.zeroScale);
        fl.setMatrixAt(i, this.m4);
        fl.instanceColor?.setXYZ(i, 0, 0, 0);
        anyFlame = true;
        this.flameColDirty = true;
        continue;
      }
      const seed = this.fseed[i];
      // rising acceleration + turbulent sideways flicker
      this.fvy[i] += 7.5 * dt;
      this.fvx[i] = (this.fvx[i] + Math.sin(ft * 9 + seed) * 5 * dt) * damp;
      this.fvz[i] = (this.fvz[i] + Math.cos(ft * 8.3 + seed * 1.7) * 5 * dt) * damp;
      this.fvy[i] *= Math.exp(-0.45 * dt);
      const x = (this.fpx[i] += this.fvx[i] * dt);
      const y = (this.fpy[i] += this.fvy[i] * dt);
      const z = (this.fpz[i] += this.fvz[i] * dt);
      const f = nl / this.fmax[i];
      const age = 1 - f;
      const flick = 0.82 + 0.18 * Math.sin(ft * 41 + seed * 3);
      const s = this.fscale[i] * Math.pow(f, 0.65) * flick * Math.min(1, 0.45 + age * 9);
      this.euler.set(seed + ft * 3, seed * 2 + ft * 4, 0);
      this.q.setFromEuler(this.euler);
      this.v1.set(x, y, z);
      this.v2.set(s, s, s);
      this.m4.compose(this.v1, this.q, this.v2);
      fl.setMatrixAt(i, this.m4);
      if (this.fplasma[i] === 2) voidFlameRamp(age, flameTmp);
      else flameRamp(this.fplasma[i] === 1, age, flameTmp);
      const br = 0.4 + 0.6 * Math.min(1, f * 2.4);
      fl.instanceColor?.setXYZ(i, flameTmp.r * br, flameTmp.g * br, flameTmp.b * br);
      anyFlame = true;
      this.flameColDirty = true;
    }
    if (anyFlame) fl.instanceMatrix.needsUpdate = true;
    if (this.flameColDirty && fl.instanceColor) {
      fl.instanceColor.needsUpdate = true;
      this.flameColDirty = false;
    }
  }

  dispose(): void {
    this.scene.remove(this.root);
    this.crescentGeo.dispose();
    this.waveGeo.dispose();
    this.ringGeo.dispose();
    this.riftGeo.dispose();
    this.domeGeo.dispose();
    this.voxelGeo.dispose();
    for (const m of this.arcMat) m.dispose();
    for (const m of this.waveMat) m.dispose();
    for (const m of this.riftCoreMat) m.dispose();
    for (const m of this.riftTearMat) m.dispose();
    for (const m of this.riftDarkMat) m.dispose();
    for (const m of this.shRingMat) m.dispose();
    for (const m of this.shDomeMat) m.dispose();
    (this.voxels.material as THREE.Material).dispose();
    this.voxels.dispose();
    (this.flames.material as THREE.Material).dispose();
    this.flames.dispose();
  }
}
