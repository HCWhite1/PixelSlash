import * as THREE from 'three';
import { getArenaData } from '../../../shared/arena.js';
import type { AirOrb, DestructibleDef, DestructibleKind, JumpPad, PickupSpawn, Ramp } from '../../../shared/arena.js';
import { AttackKind, PickupKind } from '../../../shared/constants.js';
import {
  getCityGroundTexture,
  getConcreteTexture,
  getDestructibleTexture,
  getGridFloorTexture,
  getJumpPadTexture,
  getRampTexture,
  getSkyscraperWindowTexture,
  getWallrunTexture,
} from './pixelTextures.js';

export const FOG_COLOR = 0x09081c;
export const FOG_DENSITY = 0.0052;

/** carved 2x2x2 sub-cube pool (8 cubes per partially destroyed block => 320 simultaneous "chunks") */
const SUB_POOL = 2560;
const SUB_CHUNKS = SUB_POOL / 8;
/** fixed wave-cascade crumble queue (launch-delayed sub-cube debris) */
const CRUMBLE_CAP = 1024;
/** max cube launches per frame so a World Slash obliteration never hitches */
const CRUMBLE_BUDGET = 44;
/** regen re-assembly order of the 8 sub-cubes (rank per bit) */
const REGEN_RANK: readonly number[] = [0, 5, 3, 6, 1, 4, 7, 2];

export type SubCubeDebrisCallback = (
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
  vx: number,
  vy: number,
  vz: number,
  colorHex: number,
  hotGlow: boolean
) => void;

function popcount8(v: number): number {
  let n = 0;
  for (let b = 0; b < 8; b++) n += (v >> b) & 1;
  return n;
}

function hash01(n: number): number {
  const s = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
}

// ---------------------------------------------------------------------------
// Merged-geometry builder (world-space pixel-density UVs, baked fake lighting)
// ---------------------------------------------------------------------------

interface UVParams {
  /** world metres per texture repeat, horizontal */
  tu: number;
  /** world metres per texture repeat, vertical */
  tv: number;
  /** y coordinate anchored to the top of the texture (v = 1) */
  topY: number;
}

const BOX_FACES: readonly { n: [number, number, number]; v: [number, number, number][]; shade: number }[] = [
  { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], shade: 0.72 },
  { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]], shade: 0.6 },
  { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], shade: 1.0 },
  { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], shade: 0.38 },
  { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], shade: 0.86 },
  { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]], shade: 0.66 },
];

class GeomBuilder {
  private pos: number[] = [];
  private nor: number[] = [];
  private uv: number[] = [];
  private col: number[] = [];
  private idx: number[] = [];
  private n = 0;

  addBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, p: UVParams): void {
    for (const f of BOX_FACES) {
      const base = this.n;
      for (const v of f.v) {
        const x = cx + v[0] * hx;
        const y = cy + v[1] * hy;
        const z = cz + v[2] * hz;
        let u: number;
        let w: number;
        if (f.n[1] !== 0) {
          u = x / p.tu;
          w = z / p.tv;
        } else if (f.n[0] !== 0) {
          u = z / p.tu;
          w = 1 + (y - p.topY) / p.tv;
        } else {
          u = x / p.tu;
          w = 1 + (y - p.topY) / p.tv;
        }
        this.pos.push(x, y, z);
        this.nor.push(f.n[0], f.n[1], f.n[2]);
        this.uv.push(u, w);
        this.col.push(f.shade, f.shade, f.shade);
      }
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      this.n += 4;
    }
  }

  /** Quad/triangle with automatic winding so the normal faces `hint`. pts are 3 or 4 [x,y,z]. */
  addPoly(
    pts: number[][],
    uvs: number[][],
    hint: [number, number, number],
    shade: number
  ): void {
    const a = pts[0];
    const b = pts[1];
    const c = pts[2];
    let nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
    let ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
    let nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    const flip = nx * hint[0] + ny * hint[1] + nz * hint[2] < 0;
    if (flip) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const base = this.n;
    for (let i = 0; i < pts.length; i++) {
      this.pos.push(pts[i][0], pts[i][1], pts[i][2]);
      this.nor.push(nx, ny, nz);
      this.uv.push(uvs[i][0], uvs[i][1]);
      this.col.push(shade, shade, shade);
    }
    const m = pts.length;
    for (let i = 1; i < m - 1; i++) {
      if (flip) this.idx.push(base, base + i + 1, base + i);
      else this.idx.push(base, base + i, base + i + 1);
    }
    this.n += m;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

function pushBoxEdges(out: number[], cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, e = 0.014): void {
  const x0 = cx - hx - e;
  const x1 = cx + hx + e;
  const y0 = cy - hy - e;
  const y1 = cy + hy + e;
  const z0 = cz - hz - e;
  const z1 = cz + hz + e;
  const c: [number, number, number][] = [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y0, z1],
    [x0, y0, z1],
    [x0, y1, z0],
    [x1, y1, z0],
    [x1, y1, z1],
    [x0, y1, z1],
  ];
  const pairs = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7];
  for (const i of pairs) out.push(c[i][0], c[i][1], c[i][2]);
}

function pushSeg(out: number[], a: number[], b: number[]): void {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2]);
}

function mulberry(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 p = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * p;
  gl_Position.z = gl_Position.w;
}
`;

const SKY_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uZenith;
uniform vec3 uMid;
uniform vec3 uHorizon;
uniform vec3 uCyan;
uniform vec3 uFog;
varying vec3 vDir;

float hash3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  float q = floor(h * 56.0) / 56.0;       // posterised elevation bands
  float t = clamp(q, 0.0, 1.0);

  vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.22, t));
  col = mix(col, uZenith, smoothstep(0.14, 0.78, t));

  // cyan haze band hugging the horizon, broken up by pixel columns of azimuth
  float az = atan(d.x, d.z);
  float cell = floor(az * 24.0);
  float haze = smoothstep(0.16, 0.0, abs(q - 0.045)) * (0.45 + 0.55 * hash3(vec3(cell, 3.0, 1.0)));
  col += uCyan * haze * 0.5;

  // synth-grid scanlines in the low sky
  float scan = step(0.5, fract(q * 56.0 * 0.25)) * smoothstep(0.35, 0.05, t) * 0.07;
  col += uHorizon * scan;

  // below the horizon: dissolve into the fog colour
  col = mix(col, uFog, smoothstep(0.0, -0.18, h));

  // stars + neon grid stars
  vec3 sp = floor(d * 230.0);
  float hs = hash3(sp);
  float star = step(0.9962, hs) * step(0.07, h);
  float tw = 0.55 + 0.45 * sin(uTime * 2.0 + hs * 200.0);
  vec3 sc = mix(vec3(0.85, 0.92, 1.0), mix(uCyan, vec3(1.0, 0.45, 0.8), step(0.5, fract(hs * 77.0))), step(0.55, fract(hs * 31.0)));
  col += sc * star * tw;
  // occasional cross-shaped bright stars
  vec3 sp2 = floor(d * 90.0);
  float hs2 = hash3(sp2 + 11.0);
  vec3 fp = fract(d * 90.0);
  float cross = step(0.9965, hs2) * step(0.12, h) * max(step(abs(fp.x - 0.5), 0.12), step(abs(fp.y - 0.5), 0.12));
  col += vec3(1.0, 0.95, 0.85) * cross * tw;

  // pixel moon
  vec3 moonDir = normalize(vec3(-0.46, 0.34, -0.82));
  vec3 qd = normalize(floor(d * 150.0) / 150.0 + 0.0033);
  float md = distance(qd, moonDir);
  float disc = step(md, 0.085);
  float crater = step(hash3(floor(d * 150.0)), 0.1) * 0.22 + step(0.4, fract(md * 61.0)) * 0.04;
  vec3 moonCol = mix(vec3(0.95, 0.93, 0.86), vec3(0.72, 0.7, 0.8), smoothstep(-0.06, 0.08, d.x - moonDir.x)) - crater;
  float glow = smoothstep(0.42, 0.085, md);
  col += vec3(0.55, 0.2, 0.75) * glow * glow * 0.45;
  col = mix(col, moonCol, disc);

  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

const TOWER_VERT = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
varying vec2 vOff;
void main() {
  vec3 sc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  vec3 an = abs(normal);
  vec2 uv2;
  if (an.x > 0.5) uv2 = vec2(position.z * sc.z, position.y * sc.y);
  else if (an.z > 0.5) uv2 = vec2(position.x * sc.x, position.y * sc.y);
  else uv2 = vec2(position.x * sc.x, position.z * sc.z);
  vOff = vec2(instanceMatrix[3].x, instanceMatrix[3].z) * 0.0731;
  vUv = uv2 / 12.0 + vOff;
  vShade = an.y > 0.5 ? 0.4 : (an.x > 0.5 ? 0.78 : 1.0);
  #ifdef USE_INSTANCING_COLOR
    vTint = instanceColor;
  #else
    vTint = vec3(1.0);
  #endif
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const TOWER_FRAG = /* glsl */ `
uniform sampler2D map;
uniform float uTime;
varying vec2 vUv;
varying vec3 vTint;
varying float vShade;
varying vec2 vOff;
#include <common>
#include <fog_pars_fragment>
void main() {
  vec4 t = texture2D(map, vUv);
  float flick = 0.9 + 0.1 * sin(uTime * 0.9 + vOff.x * 23.0);
  vec3 c = t.rgb * vTint * vShade * flick * 0.7;
  gl_FragColor = vec4(c, 1.0);
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

// ---------------------------------------------------------------------------
// Arena builder
// ---------------------------------------------------------------------------

interface DestGroup {
  mesh: THREE.InstancedMesh;
  ids: number[];
  dirtyM: boolean;
  dirtyC: boolean;
}

interface PadViz {
  pad: JumpPad;
  rings: THREE.Mesh[];
  ringMats: THREE.MeshBasicMaterial[];
  topMat: THREE.MeshBasicMaterial;
}

interface PickupViz {
  def: PickupSpawn;
  root: THREE.Group;
  /** everything visible while the pickup is available (scaled for the pop-in) */
  live: THREE.Group;
  /** translucent wireframe halo shown while waiting to respawn */
  ghost: THREE.Group;
  ghostMat: THREE.MeshBasicMaterial;
  ghostRing: THREE.Mesh;
  glow: THREE.Mesh;
  core: THREE.Mesh;
  ringA: THREE.Mesh;
  ringB: THREE.Mesh;
  orbiters: THREE.Object3D[];
  beamMat: THREE.MeshBasicMaterial | null;
  beam: THREE.Mesh | null;
  glowMat: THREE.MeshBasicMaterial;
  active: boolean;
  pop: number;
  seed: number;
}

interface OrbViz {
  def: AirOrb;
  root: THREE.Group;
  ringA: THREE.Mesh;
  ringB: THREE.Mesh;
  core: THREE.Mesh;
  halo: THREE.Mesh;
  pipPivot: THREE.Group;
  pips: THREE.Mesh[];
  ringMat: THREE.MeshBasicMaterial;
  coreMat: THREE.MeshBasicMaterial;
  haloMat: THREE.MeshBasicMaterial;
  pipMat: THREE.MeshBasicMaterial;
  base: THREE.Color;
  near: number;
  seed: number;
}

function easeOutBack(t: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const u = t - 1;
  return 1 + c3 * u * u * u + c1 * u * u;
}

/** Open cylinder whose vertex colour fades from 1 (bottom) to ~0 (top): a sky beacon under additive blending. */
function buildBeamGeo(rTop: number, rBottom: number, height: number): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rTop, rBottom, height, 10, 6, true);
  const pos = g.getAttribute('position');
  const col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getY(i) + height / 2) / height; // 0 bottom .. 1 top
    const k = Math.pow(1 - t, 0.75);
    col[i * 3] = k;
    col[i * 3 + 1] = k;
    col[i * 3 + 2] = k;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

export class ArenaBuilder {
  readonly group = new THREE.Group();

  private readonly scene: THREE.Scene;
  private readonly disposables: { dispose(): void }[] = [];

  // animated textures
  private readonly wallrunTex: THREE.CanvasTexture[] = [];
  private readonly rampTex: THREE.CanvasTexture[] = [];

  // sky & city
  private readonly sky: THREE.Mesh;
  private readonly skyMat: THREE.ShaderMaterial;
  private readonly towerMat: THREE.ShaderMaterial;
  private readonly beacons: THREE.InstancedMesh;
  private readonly beaconBase: Float32Array;
  private readonly beaconPhase: Float32Array;
  private readonly skyRings: THREE.Mesh[] = [];

  // pads
  private readonly pads: PadViz[] = [];

  // pickups + Geometry-Dash style intangible air orbs
  private readonly pickups: PickupViz[] = [];
  private readonly airOrbs: OrbViz[] = [];

  // destructibles
  private readonly defs: readonly DestructibleDef[];
  private readonly groups: DestGroup[] = [];
  private readonly groupOf: Int16Array;
  private readonly slotOf: Int16Array;
  private readonly hpRatio: Float32Array;
  private readonly broken: Uint8Array;
  private readonly regen: Float32Array;
  private readonly flash: Float32Array;
  private readonly lastHp: Float32Array;
  private readonly dirty: Uint8Array;
  private readonly isCore: Uint8Array;

  // ---- progressive 2x2x2 sub-cube carving + wave-cascade crumble
  private readonly subMesh: THREE.InstancedMesh;
  /** per block: bit mask of surviving 2x2x2 sub-cubes (0xff = intact) */
  private readonly subMask: Uint8Array;
  /** per block: first subMesh slot of its 8-slot chunk, -1 = none (the single big instance is shown) */
  private readonly subAllocStart: Int32Array;
  /** per block: 0 none, 1 damaged (carved), 2 crumbling (cascade queued), 3 holographic regen */
  private readonly subMode: Uint8Array;
  private readonly chunkOwner = new Int16Array(SUB_CHUNKS).fill(-1);
  private readonly chunkFree = new Int16Array(SUB_CHUNKS);
  private chunkFreeTop = 0;
  private readonly chunkActive = new Int16Array(SUB_CHUNKS);
  private readonly chunkActiveIdx = new Int16Array(SUB_CHUNKS).fill(-1);
  private chunkActiveCount = 0;
  private readonly chunkDirtyM = new Uint8Array(SUB_CHUNKS);
  private readonly subHeat = new Float32Array(SUB_POOL);
  /** 1 = sub-cube sat on the slash cut face: keeps a pulsing molten ember glow */
  private readonly subHot = new Uint8Array(SUB_POOL);
  /** 1 = queued in the crumble cascade (bit still set in subMask until launched) */
  private readonly subPend = new Uint8Array(SUB_POOL);
  private subColDirty = false;
  private subMatDirty = false;
  private subDebrisCb: SubCubeDebrisCallback | null = null;
  /** true while resyncing a snapshot: carve silently (no debris burst on join) */
  private subSilent = false;

  // recent slash (origin / direction) for carving & cascade ordering
  private readonly cutO = new Float32Array(3);
  private readonly cutD = new Float32Array([0, 0, -1]);
  private cutKind = -1;
  private cutColor = 0xff7a1a;
  private cutTime = -999;

  // crumble cascade queue (struct-of-arrays, swap-remove)
  private cqCount = 0;
  private readonly cqX = new Float32Array(CRUMBLE_CAP);
  private readonly cqY = new Float32Array(CRUMBLE_CAP);
  private readonly cqZ = new Float32Array(CRUMBLE_CAP);
  private readonly cqSX = new Float32Array(CRUMBLE_CAP);
  private readonly cqSY = new Float32Array(CRUMBLE_CAP);
  private readonly cqSZ = new Float32Array(CRUMBLE_CAP);
  private readonly cqVX = new Float32Array(CRUMBLE_CAP);
  private readonly cqVY = new Float32Array(CRUMBLE_CAP);
  private readonly cqVZ = new Float32Array(CRUMBLE_CAP);
  private readonly cqCol = new Uint32Array(CRUMBLE_CAP);
  private readonly cqDelay = new Float32Array(CRUMBLE_CAP);
  private readonly cqSlot = new Int32Array(CRUMBLE_CAP);
  private readonly cqBlock = new Int16Array(CRUMBLE_CAP);
  // scratch for ordering the (<= 8) sub-cubes of one block
  private readonly scrDist = new Float32Array(8);
  private readonly scrBit = new Int8Array(8);

  private readonly tmpM = new THREE.Matrix4();
  private readonly tmpP = new THREE.Vector3();
  private readonly tmpS = new THREE.Vector3();
  private readonly tmpQ = new THREE.Quaternion();
  private time = 0;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY);
    const arena = getArenaData();

    // ---------- static solids + ramps (merged per material) ----------
    const buckets = new Map<string, { b: GeomBuilder; mat: THREE.Material }>();
    const lineBuckets = new Map<number, number[]>();
    const bucket = (key: string, mk: () => THREE.Material): GeomBuilder => {
      let e = buckets.get(key);
      if (!e) {
        e = { b: new GeomBuilder(), mat: mk() };
        buckets.set(key, e);
        this.disposables.push(e.mat);
      }
      return e.b;
    };
    const lines = (neon: number): number[] => {
      let l = lineBuckets.get(neon);
      if (!l) {
        l = [];
        lineBuckets.set(neon, l);
      }
      return l;
    };

    for (const s of arena.solids) {
      const top = s.y + s.hy;
      if (s.kind === 'floor') {
        const b = bucket('floor', () => {
          const t = getGridFloorTexture();
          return new THREE.MeshBasicMaterial({ map: t, vertexColors: true });
        });
        b.addBox(s.x, s.y, s.z, s.hx, s.hy, s.hz, { tu: 4, tv: 4, topY: top });
      } else if (s.kind === 'wallrun') {
        const b = bucket(`wr:${s.neonColor}`, () => {
          const t = getWallrunTexture(s.neonColor);
          this.wallrunTex.push(t);
          return new THREE.MeshBasicMaterial({ map: t, vertexColors: true });
        });
        b.addBox(s.x, s.y, s.z, s.hx, s.hy, s.hz, { tu: 8, tv: 4, topY: top });
        pushBoxEdges(lines(s.neonColor), s.x, s.y, s.z, s.hx, s.hy, s.hz);
      } else {
        const b = bucket(`cn:${s.neonColor}`, () => {
          const t = getConcreteTexture(s.neonColor);
          return new THREE.MeshBasicMaterial({ map: t, vertexColors: true });
        });
        b.addBox(s.x, s.y, s.z, s.hx, s.hy, s.hz, { tu: 4, tv: 4, topY: top });
        if (s.kind !== 'rail') pushBoxEdges(lines(s.neonColor), s.x, s.y, s.z, s.hx, s.hy, s.hz);
      }
    }

    for (const r of arena.ramps) this.addRamp(r, bucket, lines);

    for (const { b, mat } of buckets.values()) {
      const g = b.build();
      this.disposables.push(g);
      const m = new THREE.Mesh(g, mat);
      m.matrixAutoUpdate = false;
      this.group.add(m);
    }
    for (const [neon, arr] of lineBuckets) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const mat = new THREE.LineBasicMaterial({ color: neon });
      this.disposables.push(g, mat);
      const l = new THREE.LineSegments(g, mat);
      l.matrixAutoUpdate = false;
      l.frustumCulled = false;
      this.group.add(l);
    }

    // ---------- jump pads ----------
    this.buildPads(arena.jumpPads);

    // ---------- pickups + intangible air orbs ----------
    this.buildPickups(arena.pickups);
    this.buildAirOrbs(arena.airOrbs);

    // ---------- destructibles ----------
    this.defs = arena.destructibles;
    const nd = this.defs.length;
    this.groupOf = new Int16Array(nd);
    this.slotOf = new Int16Array(nd);
    this.hpRatio = new Float32Array(nd).fill(1);
    this.broken = new Uint8Array(nd);
    this.regen = new Float32Array(nd);
    this.flash = new Float32Array(nd);
    this.lastHp = new Float32Array(nd);
    this.dirty = new Uint8Array(nd).fill(1);
    this.isCore = new Uint8Array(nd);
    this.buildDestructibles();
    this.subMask = new Uint8Array(nd).fill(0xff);
    this.subAllocStart = new Int32Array(nd).fill(-1);
    this.subMode = new Uint8Array(nd);
    for (let c = 0; c < SUB_CHUNKS; c++) this.chunkFree[this.chunkFreeTop++] = SUB_CHUNKS - 1 - c;
    this.subMesh = this.buildSubMesh();

    // ---------- sky, city, ground ----------
    const sky = this.buildSky();
    this.sky = sky.mesh;
    this.skyMat = sky.mat;
    const city = this.buildSkyline();
    this.towerMat = city.towerMat;
    this.beacons = city.beacons;
    this.beaconBase = city.base;
    this.beaconPhase = city.phase;
    this.buildCityGround();
    this.buildSkyRings();

    scene.add(this.group);
    this.flushDestructibles(true);
  }

  // -------------------------------------------------------------------------
  // Ramps
  // -------------------------------------------------------------------------

  private addRamp(
    r: Ramp,
    bucket: (key: string, mk: () => THREE.Material) => GeomBuilder,
    lines: (neon: number) => number[]
  ): void {
    const top = bucket(`rt:${r.neonColor}`, () => {
      const t = getRampTexture(r.neonColor);
      this.rampTex.push(t);
      return new THREE.MeshBasicMaterial({ map: t, vertexColors: true });
    });
    const body = bucket(`cn:${r.neonColor}`, () => {
      const t = getConcreteTexture(r.neonColor);
      return new THREE.MeshBasicMaterial({ map: t, vertexColors: true });
    });

    const alongX = Math.abs(r.dirX) > Math.abs(r.dirZ);
    const minX = r.x - r.hx;
    const maxX = r.x + r.hx;
    const minZ = r.z - r.hz;
    const maxZ = r.z + r.hz;
    const sign = alongX ? (r.dirX >= 0 ? 1 : -1) : r.dirZ >= 0 ? 1 : -1;
    const spanAlong = alongX ? r.hx * 2 : r.hz * 2;
    const spanAcross = alongX ? r.hz * 2 : r.hx * 2;
    const rise = r.highY - r.lowY;
    const slopeLen = Math.hypot(spanAlong, rise);

    // t: 0 (low end) .. 1 (high end); s: 0..1 across
    const P = (t: number, s: number, y: number): number[] => {
      if (alongX) {
        const x = sign > 0 ? minX + t * spanAlong : maxX - t * spanAlong;
        return [x, y, minZ + s * spanAcross];
      }
      const z = sign > 0 ? minZ + t * spanAlong : maxZ - t * spanAlong;
      return [minX + s * spanAcross, y, z];
    };
    const dirHint: [number, number, number] = alongX ? [sign, 0, 0] : [0, 0, sign];
    const sideHint = (s: number): [number, number, number] => {
      const k = s === 0 ? -1 : 1;
      return alongX ? [0, 0, k] : [k, 0, 0];
    };

    const lo = r.lowY;
    const hi = r.highY;
    // top slope: chevrons point uphill (+v)
    top.addPoly(
      [P(0, 0, lo), P(0, 1, lo), P(1, 1, hi), P(1, 0, hi)],
      [
        [0, 0],
        [spanAcross / 4, 0],
        [spanAcross / 4, slopeLen / 4],
        [0, slopeLen / 4],
      ],
      [-dirHint[0] * 0.3 * (rise / slopeLen), 1, -dirHint[2] * 0.3 * (rise / slopeLen)],
      1.0
    );
    // back wall
    body.addPoly(
      [P(1, 0, lo), P(1, 1, lo), P(1, 1, hi), P(1, 0, hi)],
      [
        [0, 1 - rise / 4],
        [spanAcross / 4, 1 - rise / 4],
        [spanAcross / 4, 1],
        [0, 1],
      ],
      dirHint,
      0.78
    );
    // side triangles
    for (const s of [0, 1]) {
      body.addPoly(
        [P(0, s, lo), P(1, s, lo), P(1, s, hi)],
        [
          [0, 1 - rise / 4],
          [spanAlong / 4, 1 - rise / 4],
          [spanAlong / 4, 1],
        ],
        sideHint(s),
        0.66
      );
    }

    // glowing edge strips
    const l = lines(r.neonColor);
    const e = 0.02;
    const up = (p: number[]): number[] => [p[0], p[1] + e, p[2]];
    pushSeg(l, up(P(0, 0, lo)), up(P(0, 1, lo)));
    pushSeg(l, up(P(0, 0, lo)), up(P(1, 0, hi)));
    pushSeg(l, up(P(0, 1, lo)), up(P(1, 1, hi)));
    pushSeg(l, up(P(1, 0, hi)), up(P(1, 1, hi)));
    pushSeg(l, P(1, 0, lo), up(P(1, 0, hi)));
    pushSeg(l, P(1, 1, lo), up(P(1, 1, hi)));
  }

  // -------------------------------------------------------------------------
  // Jump pads
  // -------------------------------------------------------------------------

  private buildPads(pads: readonly JumpPad[]): void {
    const ringGeo = new THREE.RingGeometry(0.86, 1, 16);
    ringGeo.rotateX(-Math.PI / 2);
    this.disposables.push(ringGeo);
    for (const pad of pads) {
      const geo = new THREE.CylinderGeometry(pad.radius, pad.radius * 1.1, 0.24, 16);
      const side = new THREE.MeshBasicMaterial({ color: 0x00f5ff });
      const topMat = new THREE.MeshBasicMaterial({ map: getJumpPadTexture(0x39ff14) });
      const bottom = new THREE.MeshBasicMaterial({ color: 0x06060f });
      this.disposables.push(geo, side, topMat, bottom);
      const cyl = new THREE.Mesh(geo, [side, topMat, bottom]);
      cyl.position.set(pad.x, pad.y + 0.12, pad.z);
      cyl.matrixAutoUpdate = false;
      cyl.updateMatrix();
      this.group.add(cyl);

      const rings: THREE.Mesh[] = [];
      const ringMats: THREE.MeshBasicMaterial[] = [];
      for (let i = 0; i < 3; i++) {
        const mat = new THREE.MeshBasicMaterial({
          color: i === 1 ? 0xffe14a : 0x39ff9a,
          transparent: true,
          opacity: 0.8,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const m = new THREE.Mesh(ringGeo, mat);
        m.scale.set(pad.radius, 1, pad.radius);
        m.position.set(pad.x, pad.y + 0.3, pad.z);
        m.frustumCulled = false;
        this.group.add(m);
        this.disposables.push(mat);
        rings.push(m);
        ringMats.push(mat);
      }
      this.pads.push({ pad, rings, ringMats, topMat });
    }
  }

  // -------------------------------------------------------------------------
  // Map pickups (World Slash void orb, Shield crystal)
  // -------------------------------------------------------------------------

  private glowMat(color: number, opacity: number, wire = false): THREE.MeshBasicMaterial {
    const m = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      wireframe: wire,
      fog: false,
    });
    this.disposables.push(m);
    return m;
  }

  private buildPickups(defs: readonly PickupSpawn[]): void {
    const ico = new THREE.IcosahedronGeometry(1, 1);
    const octa = new THREE.OctahedronGeometry(1, 0);
    const torus = new THREE.TorusGeometry(1, 0.05, 5, 36);
    const box = new THREE.BoxGeometry(1, 1, 1);
    const wsBeam = buildBeamGeo(0.5, 1.0, 150);
    const wsBeamCore = buildBeamGeo(0.14, 0.26, 150);
    const shBeam = buildBeamGeo(0.22, 0.5, 9);
    this.disposables.push(ico, octa, torus, box, wsBeam, wsBeamCore, shBeam);

    for (const def of defs) {
      const isWs = def.kind === PickupKind.WorldSlash;
      const root = new THREE.Group();
      root.position.set(def.x, def.y, def.z);
      const live = new THREE.Group();
      const ghost = new THREE.Group();
      root.add(live, ghost);

      let glow: THREE.Mesh;
      let core: THREE.Mesh;
      let ringA: THREE.Mesh;
      let ringB: THREE.Mesh;
      const orbiters: THREE.Object3D[] = [];
      let beam: THREE.Mesh | null = null;
      let beamMat: THREE.MeshBasicMaterial | null = null;
      const glowMat = this.glowMat(isWs ? 0x9333ea : 0x00f5ff, isWs ? 0.6 : 0.62);
      let ghostMat: THREE.MeshBasicMaterial;
      let ghostRing: THREE.Mesh;

      if (isWs) {
        // perturbed void orb: dark core, glowing violet body, wire shell
        const coreMat = new THREE.MeshBasicMaterial({ color: 0x12031f, fog: false });
        const shellMat = this.glowMat(0xe879f9, 0.5, true);
        this.disposables.push(coreMat);
        core = new THREE.Mesh(ico, coreMat);
        core.scale.setScalar(0.62);
        glow = new THREE.Mesh(ico, glowMat);
        glow.scale.setScalar(1.0);
        const shell = new THREE.Mesh(ico, shellMat);
        shell.scale.setScalar(1.28);
        shell.userData.shell = true;
        live.add(core, glow, shell);
        orbiters.push(shell);
        // jagged void shards
        const shardMat = this.glowMat(0xc026d3, 0.92);
        for (let k = 0; k < 8; k++) {
          const sh = new THREE.Mesh(octa, shardMat);
          sh.scale.set(0.1, 0.34, 0.1);
          live.add(sh);
          orbiters.push(sh);
        }
        // counter-rotating magenta distortion rings
        const ringMatA = this.glowMat(0xf0abfc, 0.85);
        const ringMatB = this.glowMat(0xe91ed4, 0.75);
        ringA = new THREE.Mesh(torus, ringMatA);
        ringA.scale.setScalar(1.55);
        ringB = new THREE.Mesh(torus, ringMatB);
        ringB.scale.setScalar(2.05);
        live.add(ringA, ringB);
        // sky beacon visible across the whole map
        beamMat = new THREE.MeshBasicMaterial({
          color: 0xa855f7,
          vertexColors: true,
          transparent: true,
          opacity: 0.4,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
          fog: false,
        });
        const coreBeamMat = new THREE.MeshBasicMaterial({
          color: 0xf5d0fe,
          vertexColors: true,
          transparent: true,
          opacity: 0.55,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
          fog: false,
        });
        this.disposables.push(beamMat, coreBeamMat);
        beam = new THREE.Mesh(wsBeam, beamMat);
        beam.position.y = 75;
        beam.frustumCulled = false;
        beam.renderOrder = 2;
        const beamCore = new THREE.Mesh(wsBeamCore, coreBeamMat);
        beamCore.position.y = 75;
        beamCore.frustumCulled = false;
        beamCore.renderOrder = 2;
        live.add(beam, beamCore);
        ghostMat = this.glowMat(0xc026d3, 0.3, true);
        const gh = new THREE.Mesh(ico, ghostMat);
        gh.scale.setScalar(1.1);
        ghost.add(gh);
        ghostRing = new THREE.Mesh(torus, ghostMat);
        ghostRing.scale.setScalar(1.7);
        ghost.add(ghostRing);
      } else {
        // shield crystal: rotating cyan diamond with emerald heart + orbiting ring
        const heartMat = new THREE.MeshBasicMaterial({ color: 0x34d399, fog: false });
        this.disposables.push(heartMat);
        core = new THREE.Mesh(octa, heartMat);
        core.scale.set(0.26, 0.46, 0.26);
        glow = new THREE.Mesh(octa, glowMat);
        glow.scale.set(0.58, 0.92, 0.58);
        const edges = new THREE.LineSegments(
          new THREE.EdgesGeometry(octa),
          new THREE.LineBasicMaterial({ color: 0xbffcff, transparent: true, opacity: 0.95, fog: false })
        );
        edges.scale.set(0.6, 0.95, 0.6);
        this.disposables.push(edges.geometry, edges.material as THREE.Material);
        live.add(core, glow, edges);
        orbiters.push(edges);
        const ringMatA = this.glowMat(0x34d399, 0.8);
        ringA = new THREE.Mesh(torus, ringMatA);
        ringA.scale.setScalar(1.1);
        ringB = new THREE.Mesh(torus, this.glowMat(0x00f5ff, 0.55));
        ringB.scale.setScalar(1.35);
        live.add(ringA, ringB);
        const pipMat = this.glowMat(0xaffff0, 0.95);
        for (let k = 0; k < 4; k++) {
          const pip = new THREE.Mesh(box, pipMat);
          pip.scale.setScalar(0.11);
          live.add(pip);
          orbiters.push(pip);
        }
        beamMat = new THREE.MeshBasicMaterial({
          color: 0x34f5d8,
          vertexColors: true,
          transparent: true,
          opacity: 0.32,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
          fog: false,
        });
        this.disposables.push(beamMat);
        beam = new THREE.Mesh(shBeam, beamMat);
        beam.position.y = 4.5 - 0.6;
        beam.frustumCulled = false;
        live.add(beam);
        ghostMat = this.glowMat(0x00f5ff, 0.28, true);
        const gh = new THREE.Mesh(octa, ghostMat);
        gh.scale.set(0.65, 1.0, 0.65);
        ghost.add(gh);
        ghostRing = new THREE.Mesh(torus, ghostMat);
        ghostRing.scale.setScalar(1.1);
        ghost.add(ghostRing);
      }
      ringA.frustumCulled = false;
      ringB.frustumCulled = false;
      this.group.add(root);
      this.pickups.push({
        def,
        root,
        live,
        ghost,
        ghostMat,
        ghostRing,
        glow,
        core,
        ringA,
        ringB,
        orbiters,
        beamMat,
        beam,
        glowMat,
        active: true,
        pop: 1,
        seed: def.id * 1.93,
      });
    }
  }

  /** Pickup collected / respawned. Hides the orb while waiting (pulsing wireframe halo) and pops it back in smoothly. */
  updatePickup(id: number, active: boolean): void {
    const v = this.pickups[id];
    if (!v || v.def.id !== id) return;
    v.active = active;
  }

  /** Authoritative sync (join / full state): snaps without animation. */
  syncAllPickups(states: readonly boolean[]): void {
    const n = Math.min(states.length, this.pickups.length);
    for (let i = 0; i < n; i++) {
      const v = this.pickups[i];
      v.active = states[i];
      v.pop = states[i] ? 1 : 0;
    }
  }

  private updatePickups(dt: number, t: number): void {
    for (let i = 0; i < this.pickups.length; i++) {
      const v = this.pickups[i];
      const isWs = v.def.kind === PickupKind.WorldSlash;
      if (v.active) v.pop = Math.min(1, v.pop + dt * 2.6);
      else v.pop = Math.max(0, v.pop - dt * 9);
      const es = v.active ? easeOutBack(v.pop) : v.pop;
      const showLive = es > 0.004;
      v.live.visible = showLive;
      if (showLive) v.live.scale.setScalar(es);
      const ghostOn = v.pop < 0.999;
      v.ghost.visible = ghostOn;
      const s = v.seed;
      v.root.position.y = v.def.y + Math.sin(t * 1.5 + s) * 0.22;

      if (ghostOn) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 4.2 + s);
        v.ghostMat.opacity = (0.16 + 0.26 * pulse) * (1 - v.pop);
        v.ghost.rotation.y = t * 0.7;
        v.ghostRing.rotation.set(Math.PI / 2 + Math.sin(t * 1.3) * 0.3, 0, t * 1.1);
        const gs = 1 + 0.08 * pulse + (v.active ? v.pop * 0.5 : 0);
        v.ghost.scale.setScalar(gs);
      }
      if (!showLive) continue;

      if (isWs) {
        // perturbed void orb
        v.glow.scale.set(
          1.0 * (1 + 0.14 * Math.sin(t * 9 + s) + 0.05 * Math.sin(t * 23)),
          1.0 * (1 + 0.14 * Math.sin(t * 7.3 + s + 1.3) + 0.05 * Math.sin(t * 19)),
          1.0 * (1 + 0.14 * Math.sin(t * 8.1 + s + 2.1) + 0.05 * Math.sin(t * 29))
        );
        v.glow.rotation.set(t * 0.9, t * 1.3, t * 0.4);
        v.glowMat.opacity = 0.5 + 0.18 * Math.sin(t * 6 + s);
        v.core.rotation.set(-t * 1.1, t * 0.7, 0);
        v.core.scale.setScalar(0.62 * (1 + 0.07 * Math.sin(t * 13)));
        const shell = v.orbiters[0];
        shell.rotation.set(t * 0.5, -t * 0.8, t * 0.3);
        shell.scale.setScalar(1.28 + 0.1 * Math.sin(t * 5 + s));
        for (let k = 1; k < v.orbiters.length; k++) {
          const sh = v.orbiters[k];
          const a = t * (1.25 + k * 0.08) + k * 0.7854;
          const r = 1.55 + 0.28 * Math.sin(t * 3.1 + k) + 0.07 * Math.sin(t * 41 + k * 11);
          sh.position.set(
            Math.cos(a) * r + 0.05 * Math.sin(t * 37 + k),
            Math.sin(t * 1.9 + k * 1.3) * 0.7 + 0.06 * Math.sin(t * 43 + k * 5),
            Math.sin(a) * r + 0.05 * Math.cos(t * 31 + k)
          );
          sh.rotation.set(t * 3 + k, t * 2.2 + k * 2, k);
          const ss = 0.85 + 0.4 * Math.sin(t * 6 + k * 2);
          sh.scale.set(0.1 * ss, 0.34 * ss, 0.1 * ss);
        }
        v.ringA.rotation.set(1.15 + Math.sin(t * 0.7) * 0.25, 0, t * 1.5);
        v.ringB.rotation.set(0.45 + Math.sin(t * 0.9 + 1) * 0.3, t * 0.4, -t * 2.1);
        if (v.beamMat && v.beam) {
          v.beamMat.opacity = 0.34 + 0.14 * Math.sin(t * 3.2 + s);
          const bs = 1 + 0.12 * Math.sin(t * 5.3);
          v.beam.scale.set(bs, 1, bs);
        }
      } else {
        v.glow.rotation.y = t * 1.8;
        v.core.rotation.y = -t * 2.4;
        v.glowMat.opacity = 0.52 + 0.14 * Math.sin(t * 5 + s);
        const edge = v.orbiters[0];
        edge.rotation.y = t * 1.8;
        v.ringA.rotation.set(Math.PI / 2 + 0.35, t * 1.2, 0);
        v.ringB.rotation.set(Math.PI / 2 - 0.45, -t * 0.9, t * 0.5);
        for (let k = 1; k < v.orbiters.length; k++) {
          const a = t * 2.2 + (k - 1) * (Math.PI / 2);
          v.orbiters[k].position.set(Math.cos(a) * 1.1, Math.sin(t * 2 + k) * 0.15, Math.sin(a) * 1.1);
          v.orbiters[k].rotation.set(t * 2, t * 3, 0);
        }
        if (v.beamMat) v.beamMat.opacity = 0.26 + 0.1 * Math.sin(t * 4 + s);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Geometry-Dash style intangible air orbs (jump / dash / boost)
  // -------------------------------------------------------------------------

  private buildAirOrbs(defs: readonly AirOrb[]): void {
    const torus = new THREE.TorusGeometry(1, 0.06, 5, 32);
    const ico = new THREE.IcosahedronGeometry(1, 0);
    const box = new THREE.BoxGeometry(1, 1, 1);
    const cone = new THREE.ConeGeometry(0.5, 1, 4);
    this.disposables.push(torus, ico, box, cone);
    for (const def of defs) {
      const base = new THREE.Color(def.color);
      const mk = (op: number): THREE.MeshBasicMaterial => this.glowMat(def.color, op);
      const ringMat = mk(0.6);
      const coreMat = mk(0.95);
      const haloMat = mk(0.28);
      const pipMat = mk(0.95);
      const root = new THREE.Group();
      root.position.set(def.x, def.y, def.z);
      const boost = def.kind === 'boost';
      const ringA = new THREE.Mesh(torus, ringMat);
      const ringB = new THREE.Mesh(torus, ringMat);
      ringA.scale.setScalar((boost ? 1.5 : 1.25) * 1.18);
      ringB.scale.setScalar((boost ? 1.12 : 0.9) * 1.18);
      ringA.frustumCulled = false;
      ringB.frustumCulled = false;
      const core = new THREE.Mesh(ico, coreMat);
      core.scale.setScalar(0.34);
      const halo = new THREE.Mesh(ico, haloMat);
      halo.scale.setScalar(0.62);
      const pipPivot = new THREE.Group();
      const pips: THREE.Mesh[] = [];
      for (let k = 0; k < 4; k++) {
        const isArrow = def.kind === 'dash' && k === 0;
        const m = new THREE.Mesh(isArrow ? cone : box, pipMat);
        if (isArrow) {
          // directional arrow pip: nose tangent to the orbit (set per frame by the pivot rotation)
          m.scale.set(0.3, 0.46, 0.3);
          m.rotation.x = -Math.PI / 2;
        } else {
          m.scale.setScalar(boost ? 0.15 : 0.12);
        }
        m.position.set(boost ? 1.5 : 1.25, 0, 0);
        const holder = new THREE.Group();
        holder.rotation.y = (k / 4) * Math.PI * 2;
        holder.add(m);
        pipPivot.add(holder);
        pips.push(m);
      }
      root.add(ringA, ringB, halo, core, pipPivot);
      this.group.add(root);
      this.airOrbs.push({
        def,
        root,
        ringA,
        ringB,
        core,
        halo,
        pipPivot,
        pips,
        ringMat,
        coreMat,
        haloMat,
        pipMat,
        base,
        near: 0,
        seed: def.id * 0.77,
      });
    }
  }

  private updateAirOrbs(dt: number, t: number, cam: THREE.Vector3): void {
    const kn = 1 - Math.exp(-9 * dt);
    for (let i = 0; i < this.airOrbs.length; i++) {
      const v = this.airOrbs[i];
      const d = v.def;
      const dx = cam.x - d.x;
      const dy = cam.y - d.y;
      const dz = cam.z - d.z;
      const rr = d.radius + 0.6;
      const target = dx * dx + dy * dy + dz * dz <= rr * rr ? 1 : 0;
      v.near += (target - v.near) * kn;
      const n = v.near;
      const s = v.seed;
      const pulse = 0.5 + 0.5 * Math.sin(t * 4.5 + s);
      const sc = 1 + 0.26 * n + 0.04 * pulse;
      v.root.scale.setScalar(sc);
      v.root.position.y = d.y + Math.sin(t * 1.4 + s) * 0.12;
      const boost = d.kind === 'boost';
      const spin = boost ? 1.6 : 1.2;
      v.ringA.rotation.set(t * spin + s, t * 0.8, 0);
      v.ringB.rotation.set(Math.PI / 2 + Math.sin(t * 0.9 + s) * 0.4, -t * spin * 1.3, t * 0.7);
      v.core.rotation.set(t * 1.7, t * 2.3, 0);
      v.core.scale.setScalar(0.34 * (1 + 0.18 * pulse + 0.25 * n));
      v.halo.rotation.set(-t, t * 0.6, 0);
      v.halo.scale.setScalar(0.62 * (1 + 0.12 * pulse + 0.35 * n));
      v.pipPivot.rotation.set(Math.sin(t * 0.6 + s) * 0.35, t * (boost ? 2.2 : 1.7) * (v.def.kind === 'dash' ? 1 : -1), 0);
      v.ringMat.opacity = 0.5 + 0.12 * pulse + 0.38 * n;
      v.haloMat.opacity = 0.2 + 0.1 * pulse + 0.35 * n;
      v.coreMat.opacity = 0.8 + 0.2 * n;
      v.pipMat.opacity = 0.75 + 0.25 * n;
      const bright = 1 + 0.9 * n + 0.15 * pulse;
      v.coreMat.color.copy(v.base).lerp(this.tmpWhite, 0.25 + 0.5 * n).multiplyScalar(bright);
      v.ringMat.color.copy(v.base).multiplyScalar(1 + 0.6 * n);
    }
  }

  private readonly tmpWhite = new THREE.Color(1, 1, 1);

  // -------------------------------------------------------------------------
  // Destructibles
  // -------------------------------------------------------------------------

  private buildDestructibles(): void {
    const kinds: DestructibleKind[] = ['crate', 'glass', 'pillar', 'bridge', 'core', 'wall'];
    const mats = new Map<DestructibleKind, THREE.MeshBasicMaterial>();
    for (const k of kinds) {
      const tex = getDestructibleTexture(k);
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        vertexColors: true,
        transparent: k === 'glass',
        opacity: k === 'glass' ? 0.78 : 1,
        depthWrite: k !== 'glass',
      });
      mats.set(k, mat);
      this.disposables.push(mat);
    }

    const groupIndex = new Map<string, number>();
    const members: DestructibleDef[][] = [];
    for (const d of this.defs) {
      const key = `${d.kind}|${d.hx}|${d.hy}|${d.hz}`;
      let gi = groupIndex.get(key);
      if (gi === undefined) {
        gi = members.length;
        groupIndex.set(key, gi);
        members.push([]);
      }
      members[gi].push(d);
      this.groupOf[d.id] = gi;
      this.slotOf[d.id] = members[gi].length - 1;
      this.isCore[d.id] = d.kind === 'core' ? 1 : 0;
    }

    const white = new THREE.Color(1, 1, 1);
    for (const list of members) {
      const d0 = list[0];
      const tile =
        d0.kind === 'crate' || d0.kind === 'core' || d0.kind === 'wall'
          ? Math.max(d0.hx, d0.hz) * 2
          : d0.kind === 'glass'
            ? 2.4
            : d0.kind === 'bridge'
              ? 2.0
              : 1.7;
      const b = new GeomBuilder();
      b.addBox(0, 0, 0, d0.hx, d0.hy, d0.hz, { tu: tile, tv: tile, topY: d0.hy });
      const geo = b.build();
      this.disposables.push(geo);
      const mesh = new THREE.InstancedMesh(geo, mats.get(d0.kind) as THREE.MeshBasicMaterial, list.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, white);
      for (let i = 0; i < list.length; i++) mesh.setColorAt(i, white);
      if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.renderOrder = d0.kind === 'glass' ? 3 : 0;
      this.group.add(mesh);
      this.disposables.push(mesh);
      this.groups.push({ mesh, ids: list.map((d) => d.id), dirtyM: true, dirtyC: true });
    }
  }

  /** Live per-block broken flags (1 = broken); pass to raycastArenaSurface as its brokenMask. */
  get brokenMask(): Uint8Array {
    return this.broken;
  }

  updateDestructible(id: number, hp: number, maxHp: number, broken: boolean, regenPct: number): void {
    if (id < 0 || id >= this.defs.length) return;
    const dropped = hp < this.lastHp[id] - 0.01 && !broken;
    if (dropped) this.flash[id] = 1;
    const wasBroken = this.broken[id] === 1;
    this.lastHp[id] = hp;
    this.hpRatio[id] = maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 1;
    this.broken[id] = broken ? 1 : 0;
    this.regen[id] = broken ? Math.max(0, Math.min(1, regenPct)) : 0;
    this.dirty[id] = 1;
    this.stepSubCubes(id, wasBroken);
  }

  syncAllDestructibles(states: readonly { hp: number; broken: boolean }[]): void {
    const n = Math.min(states.length, this.defs.length);
    this.subSilent = true;
    for (let i = 0; i < n; i++) {
      const s = states[i];
      const maxHp = this.defs[i].maxHp;
      this.lastHp[i] = s.hp;
      this.hpRatio[i] = Math.max(0, Math.min(1, s.hp / maxHp));
      this.broken[i] = s.broken ? 1 : 0;
      this.regen[i] = 0;
      this.flash[i] = 0;
      this.dirty[i] = 1;
      // resync: drop any carved / crumbling sub-cube state, then re-carve already damaged blocks
      this.dropPendingCrumble(i);
      if (this.subAllocStart[i] >= 0) this.freeChunk(i);
      this.subMask[i] = 0xff;
      this.subMode[i] = 0;
      if (!s.broken && this.hpRatio[i] < 0.9999) this.stepSubCubes(i, false);
    }
    this.subSilent = false;
  }

  // -------------------------------------------------------------------------
  // Progressive 2x2x2 sub-cube carving
  // -------------------------------------------------------------------------

  /** Connect the sub-cube debris launcher (renderer -> VfxSystem.spawnSubCubeDebris). */
  setSubCubeDebrisCallback(cb: SubCubeDebrisCallback): void {
    this.subDebrisCb = cb;
  }

  /** Remember the latest slash so the next block damage carves right where the blade passed. */
  recordSlashCut(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, kind: number, colorHex: number): void {
    let l = Math.hypot(dx, dy, dz);
    if (l < 1e-4) {
      dx = 0;
      dy = 0;
      dz = -1;
      l = 1;
    }
    this.cutO[0] = ox;
    this.cutO[1] = oy;
    this.cutO[2] = oz;
    this.cutD[0] = dx / l;
    this.cutD[1] = dy / l;
    this.cutD[2] = dz / l;
    this.cutKind = kind;
    this.cutColor = colorHex;
    this.cutTime = this.time;
  }

  private buildSubMesh(): THREE.InstancedMesh {
    const b = new GeomBuilder();
    b.addBox(0, 0, 0, 0.5, 0.5, 0.5, { tu: 1, tv: 1, topY: 0.5 });
    const geo = b.build();
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true });
    const mesh = new THREE.InstancedMesh(geo, mat, SUB_POOL);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const black = new THREE.Color(0, 0, 0);
    for (let i = 0; i < SUB_POOL; i++) {
      mesh.setColorAt(i, black);
      this.tmpM.compose(this.tmpP.set(0, -999, 0), this.tmpQ.identity(), this.tmpS.set(0, 0, 0));
      mesh.setMatrixAt(i, this.tmpM);
    }
    if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.renderOrder = 0;
    this.group.add(mesh);
    this.disposables.push(geo, mat, mesh);
    return mesh;
  }

  private allocChunk(id: number): boolean {
    if (this.subAllocStart[id] >= 0) return true;
    if (this.chunkFreeTop === 0) return false;
    const c = this.chunkFree[--this.chunkFreeTop];
    this.chunkOwner[c] = id;
    this.subAllocStart[id] = c * 8;
    this.chunkActiveIdx[c] = this.chunkActiveCount;
    this.chunkActive[this.chunkActiveCount++] = c;
    this.chunkDirtyM[c] = 1;
    for (let k = 0; k < 8; k++) {
      this.subHeat[c * 8 + k] = 0;
      this.subHot[c * 8 + k] = 0;
      this.subPend[c * 8 + k] = 0;
    }
    return true;
  }

  private freeChunk(id: number): void {
    const start = this.subAllocStart[id];
    if (start < 0) return;
    const c = start >> 3;
    const colArr = this.subMesh.instanceColor?.array as Float32Array | undefined;
    this.tmpM.compose(this.tmpP.set(0, -999, 0), this.tmpQ.identity(), this.tmpS.set(0, 0, 0));
    for (let k = 0; k < 8; k++) {
      this.subMesh.setMatrixAt(start + k, this.tmpM);
      if (colArr) {
        colArr[(start + k) * 3] = 0;
        colArr[(start + k) * 3 + 1] = 0;
        colArr[(start + k) * 3 + 2] = 0;
      }
      this.subHeat[start + k] = 0;
      this.subHot[start + k] = 0;
      this.subPend[start + k] = 0;
    }
    this.subMatDirty = true;
    this.subColDirty = true;
    // swap-remove from the active list
    const ai = this.chunkActiveIdx[c];
    const last = this.chunkActive[--this.chunkActiveCount];
    this.chunkActive[ai] = last;
    this.chunkActiveIdx[last] = ai;
    this.chunkActiveIdx[c] = -1;
    this.chunkOwner[c] = -1;
    this.chunkFree[this.chunkFreeTop++] = c;
    this.subAllocStart[id] = -1;
    this.subMode[id] = 0;
    this.dirty[id] = 1;
  }

  /** Remove queued (not yet launched) cascade entries of a block without launching them. */
  private dropPendingCrumble(id: number): void {
    for (let i = this.cqCount - 1; i >= 0; i--) {
      if (this.cqBlock[i] === id) {
        this.subPend[this.cqSlot[i]] = 0;
        this.removeCrumble(i);
      }
    }
  }

  private removeCrumble(i: number): void {
    const l = --this.cqCount;
    if (i !== l) {
      this.cqX[i] = this.cqX[l];
      this.cqY[i] = this.cqY[l];
      this.cqZ[i] = this.cqZ[l];
      this.cqSX[i] = this.cqSX[l];
      this.cqSY[i] = this.cqSY[l];
      this.cqSZ[i] = this.cqSZ[l];
      this.cqVX[i] = this.cqVX[l];
      this.cqVY[i] = this.cqVY[l];
      this.cqVZ[i] = this.cqVZ[l];
      this.cqCol[i] = this.cqCol[l];
      this.cqDelay[i] = this.cqDelay[l];
      this.cqSlot[i] = this.cqSlot[l];
      this.cqBlock[i] = this.cqBlock[l];
    }
  }

  private hasFreshCut(): boolean {
    return this.cutTime > -900 && this.time - this.cutTime < 1.4;
  }

  /**
   * Resolve a cut ray for block `id` into `out` (ox,oy,oz,dx,dy,dz): the real recent slash when there is one,
   * otherwise a deterministic pseudo-slash through the block so damage still carves a believable jagged notch.
   */
  private cutFor(id: number, out: Float32Array): void {
    if (this.hasFreshCut()) {
      out[0] = this.cutO[0];
      out[1] = this.cutO[1];
      out[2] = this.cutO[2];
      out[3] = this.cutD[0];
      out[4] = this.cutD[1];
      out[5] = this.cutD[2];
      return;
    }
    const d = this.defs[id];
    const a = hash01(id * 3.1 + this.lastHp[id]) * Math.PI * 2;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const dy = (hash01(id * 7.7 + 1) - 0.5) * 0.8;
    const l = Math.hypot(dx, dy, dz);
    out[0] = d.x - (dx / l) * (d.hx + 2);
    out[1] = d.y - (dy / l) * (d.hy + 2);
    out[2] = d.z - (dz / l) * (d.hz + 2);
    out[3] = dx / l;
    out[4] = dy / l;
    out[5] = dz / l;
  }
  private readonly cutScratch = new Float32Array(6);

  /** distance of sub-cube `bit` of block `id` to the cut ray (ray starts at the origin). */
  private subDistToCut(id: number, bit: number, c: Float32Array): number {
    const d = this.defs[id];
    const px = d.x + ((bit & 1) !== 0 ? 0.5 : -0.5) * d.hx - c[0];
    const py = d.y + ((bit & 2) !== 0 ? 0.5 : -0.5) * d.hy - c[1];
    const pz = d.z + ((bit & 4) !== 0 ? 0.5 : -0.5) * d.hz - c[2];
    const t = px * c[3] + py * c[4] + pz * c[5];
    if (t <= 0) return Math.hypot(px, py, pz);
    return Math.hypot(px - c[3] * t, py - c[4] * t, pz - c[5] * t);
  }

  /** Sort the surviving sub-cubes of `id` by distance to the cut ray / cut origin into scrBit. Returns the count. */
  private sortSubCubes(id: number, mask: number, c: Float32Array, byRayDistance: boolean): number {
    let n = 0;
    const d = this.defs[id];
    for (let bit = 0; bit < 8; bit++) {
      if (((mask >> bit) & 1) === 0) continue;
      let dist: number;
      if (byRayDistance) {
        dist = this.subDistToCut(id, bit, c);
      } else {
        const px = d.x + ((bit & 1) !== 0 ? 0.5 : -0.5) * d.hx - c[0];
        const py = d.y + ((bit & 2) !== 0 ? 0.5 : -0.5) * d.hy - c[1];
        const pz = d.z + ((bit & 4) !== 0 ? 0.5 : -0.5) * d.hz - c[2];
        dist = Math.hypot(px, py, pz);
      }
      let j = n++;
      while (j > 0 && this.scrDist[j - 1] > dist) {
        this.scrDist[j] = this.scrDist[j - 1];
        this.scrBit[j] = this.scrBit[j - 1];
        j--;
      }
      this.scrDist[j] = dist;
      this.scrBit[j] = bit;
    }
    return n;
  }

  private debrisColor(id: number): number {
    return this.cutKind === AttackKind.WorldSlash && this.hasFreshCut() ? 0xc026d3 : this.defs[id].color;
  }

  /** Launch one sub-cube of block `id` as physical debris right now. */
  private launchSub(id: number, bit: number, hot: boolean, speedMul: number): void {
    const cb = this.subDebrisCb;
    if (!cb || this.subSilent) return;
    const d = this.defs[id];
    const sx = ((bit & 1) !== 0 ? 0.5 : -0.5) * d.hx;
    const sy = ((bit & 2) !== 0 ? 0.5 : -0.5) * d.hy;
    const sz = ((bit & 4) !== 0 ? 0.5 : -0.5) * d.hz;
    const fwd = this.hasFreshCut() ? 1 : 0.3;
    const sp = (3 + Math.random() * 4) * speedMul;
    cb(
      d.x + sx,
      d.y + sy,
      d.z + sz,
      d.hx,
      d.hy,
      d.hz,
      this.cutD[0] * sp * fwd + sx * 3.2 * speedMul + (Math.random() - 0.5) * 2,
      this.cutD[1] * sp * fwd + 2.5 + Math.random() * 4 * speedMul + sy * 2,
      this.cutD[2] * sp * fwd + sz * 3.2 * speedMul + (Math.random() - 0.5) * 2,
      this.debrisColor(id),
      hot
    );
  }

  /** Knock `n` sub-cubes out of a damaged block, closest to the slash first, and heat the cut face. */
  private carve(id: number, n: number): void {
    const c = this.cutScratch;
    this.cutFor(id, c);
    const mask = this.subMask[id];
    const cnt = this.sortSubCubes(id, mask, c, true);
    const take = Math.min(n, cnt);
    const start = this.subAllocStart[id];
    let m = mask;
    for (let k = 0; k < take; k++) {
      const bit = this.scrBit[k];
      m &= ~(1 << bit);
      this.launchSub(id, bit, true, 1);
      if (start >= 0) this.subHeat[start + bit] = 0;
    }
    this.subMask[id] = m;
    if (start >= 0) {
      const dd = this.defs[id];
      const reach = Math.max(dd.hx, dd.hy, dd.hz) * 0.75;
      for (let bit = 0; bit < 8; bit++) {
        if (((m >> bit) & 1) === 0) continue;
        if (this.subDistToCut(id, bit, c) < reach) {
          this.subHeat[start + bit] = 1;
          this.subHot[start + bit] = 1;
        }
      }
      this.chunkDirtyM[start >> 3] = 1;
    }
  }

  private stepSubCubes(id: number, wasBroken: boolean): void {
    if (this.isCore[id] === 1) return;
    const mode = this.subMode[id];
    if (this.broken[id] === 0) {
      const ratio = this.hpRatio[id];
      if (ratio >= 0.9999) {
        // fully restored: back to the single fast intact instance
        this.dropPendingCrumble(id);
        if (this.subAllocStart[id] >= 0) this.freeChunk(id);
        this.subMask[id] = 0xff;
        this.subMode[id] = 0;
        this.dirty[id] = 1;
        return;
      }
      // damaged: hide the big block, show its 2x2x2 sub-cubes and carve the cut notch
      if (mode === 3 || mode === 2) {
        this.dropPendingCrumble(id);
        this.subMask[id] = 0xff;
        const st = this.subAllocStart[id];
        if (st >= 0) for (let k = 0; k < 8; k++) this.subPend[st + k] = 0;
      }
      if (this.subAllocStart[id] < 0) {
        if (!this.allocChunk(id)) return; // pool exhausted: classic whole-block damage look
        this.subMask[id] = 0xff;
      }
      this.subMode[id] = 1;
      const keep = Math.max(1, Math.min(7, Math.ceil(ratio * 8)));
      const have = popcount8(this.subMask[id]);
      if (have > keep) {
        this.carve(id, Math.min(have - keep, 6));
      } else if (have < keep) {
        // healing: bring missing sub-cubes back
        let m = this.subMask[id];
        let add = keep - have;
        for (let r = 0; r < 8 && add > 0; r++) {
          const bit = REGEN_RANK.indexOf(r);
          if (((m >> bit) & 1) === 0) {
            m |= 1 << bit;
            add--;
          }
        }
        this.subMask[id] = m;
        this.chunkDirtyM[this.subAllocStart[id] >> 3] = 1;
      }
      return;
    }
    // ---- broken
    if (this.regen[id] > 0) {
      if (mode === 2) this.dropPendingCrumble(id);
      if (this.subAllocStart[id] < 0 && !this.allocChunk(id)) {
        this.subMode[id] = 0;
        return;
      }
      if (mode !== 3) this.chunkDirtyM[this.subAllocStart[id] >> 3] = 1;
      this.subMode[id] = 3;
      return;
    }
    if (mode === 2) return; // cascade already running
    if (mode === 3) {
      // regenerating hologram broken again: just drop it
      if (this.subAllocStart[id] >= 0) this.freeChunk(id);
      this.subMask[id] = 0;
      return;
    }
    if (mode === 0 && wasBroken) return; // already-broken block (resync): nothing to crumble
    this.startCrumble(id, mode === 1);
  }

  /** Full break: sub-cubes crumble outward from the slash origin in a rapid voxel cascade. */
  private startCrumble(id: number, hadChunk: boolean): void {
    const remaining = hadChunk ? popcount8(this.subMask[id]) : 8;
    const heavy = this.cqCount + remaining > CRUMBLE_CAP - 16 || this.chunkFreeTop < 4;
    if (heavy || (!hadChunk && !this.allocChunk(id))) {
      // massive obliteration (World Slash) or pool pressure: bypass delayed queueing, launch a couple of quick debris cubes
      const mask = hadChunk ? this.subMask[id] : 0xff;
      let launched = 0;
      for (let bit = 0; bit < 8 && launched < 2; bit++) {
        if (((mask >> bit) & 1) === 0) continue;
        if (hash01(id * 1.7 + bit) < 0.45) continue;
        this.launchSub(id, bit, false, 1.3);
        launched++;
      }
      if (this.subAllocStart[id] >= 0) this.freeChunk(id);
      this.subMask[id] = 0;
      this.subMode[id] = 0;
      return;
    }
    if (!hadChunk) this.subMask[id] = 0xff;
    const c = this.cutScratch;
    this.cutFor(id, c);
    const mask = this.subMask[id];
    const n = this.sortSubCubes(id, mask, c, false);
    const start = this.subAllocStart[id];
    const d = this.defs[id];
    const col = this.debrisColor(id);
    const fwd = this.hasFreshCut() ? 1 : 0.3;
    for (let k = 0; k < n; k++) {
      const bit = this.scrBit[k];
      const slot = start + bit;
      const q = this.cqCount++;
      const sx = ((bit & 1) !== 0 ? 0.5 : -0.5) * d.hx;
      const sy = ((bit & 2) !== 0 ? 0.5 : -0.5) * d.hy;
      const sz = ((bit & 4) !== 0 ? 0.5 : -0.5) * d.hz;
      const sp = 3.5 + Math.random() * 4;
      this.cqX[q] = d.x + sx;
      this.cqY[q] = d.y + sy;
      this.cqZ[q] = d.z + sz;
      this.cqSX[q] = d.hx;
      this.cqSY[q] = d.hy;
      this.cqSZ[q] = d.hz;
      this.cqVX[q] = this.cutD[0] * sp * fwd + sx * 3 + (Math.random() - 0.5) * 2;
      this.cqVY[q] = this.cutD[1] * sp * fwd + 2.5 + Math.random() * 4.5 + sy * 2;
      this.cqVZ[q] = this.cutD[2] * sp * fwd + sz * 3 + (Math.random() - 0.5) * 2;
      this.cqCol[q] = col;
      this.cqDelay[q] = 0.02 + (n > 1 ? (k / (n - 1)) * 0.14 : 0);
      this.cqSlot[q] = slot;
      this.cqBlock[q] = id;
      this.subPend[slot] = 1;
      this.subHeat[slot] = 1;
      this.subHot[slot] = 0;
    }
    this.subMode[id] = 2;
    this.chunkDirtyM[start >> 3] = 1;
  }

  private updateCrumble(dt: number): void {
    if (this.cqCount === 0) return;
    const cb = this.subDebrisCb;
    let budget = CRUMBLE_BUDGET;
    for (let i = this.cqCount - 1; i >= 0; i--) {
      this.cqDelay[i] -= dt;
      if (this.cqDelay[i] > 0 || budget <= 0) continue;
      budget--;
      const id = this.cqBlock[i];
      const slot = this.cqSlot[i];
      if (cb) {
        cb(
          this.cqX[i],
          this.cqY[i],
          this.cqZ[i],
          this.cqSX[i],
          this.cqSY[i],
          this.cqSZ[i],
          this.cqVX[i],
          this.cqVY[i],
          this.cqVZ[i],
          this.cqCol[i],
          true
        );
      }
      this.subMask[id] &= ~(1 << (slot & 7));
      this.subPend[slot] = 0;
      this.subHeat[slot] = 0;
      this.chunkDirtyM[slot >> 3] = 1;
      this.removeCrumble(i);
      if (this.subMask[id] === 0 && this.subMode[id] === 2) this.freeChunk(id);
    }
  }

  /** Write colours (and, when `writeM`, matrices) of one chunk's 8 sub-cubes. */
  private writeChunk(chunk: number, writeM: boolean, dt: number): void {
    const id = this.chunkOwner[chunk];
    const d = this.defs[id];
    const mode = this.subMode[id];
    const mask = this.subMask[id];
    const start = chunk * 8;
    const colArr = this.subMesh.instanceColor?.array as Float32Array | undefined;
    if (!colArr) return;
    const t = this.time;
    const f = this.flash[id];
    const regen = this.regen[id];
    const col = this.tmpColor.setHex(d.color);
    const cr = col.r;
    const cg = col.g;
    const cb = col.b;
    const fresh = this.hasFreshCut();
    const voidCut = this.cutKind === AttackKind.WorldSlash && fresh;
    // molten glow along the cut face: orange, nudged toward the attacker's colour, violet for World Slash
    this.tmpColor2.setHex(this.cutColor);
    const hotR = voidCut ? 1.1 : fresh ? 1.9 * 0.78 + this.tmpColor2.r * 0.5 : 1.9;
    const hotG = voidCut ? 0.25 : fresh ? 0.62 * 0.78 + this.tmpColor2.g * 0.3 : 0.62;
    const hotB = voidCut ? 1.6 : fresh ? 0.08 + this.tmpColor2.b * 0.3 : 0.08;
    const damage = 1 - this.hpRatio[id];
    for (let bit = 0; bit < 8; bit++) {
      const slot = start + bit;
      let vis = ((mask >> bit) & 1) === 1;
      let sc = 1;
      if (mode === 3) {
        const prog = regen * 8 - REGEN_RANK[bit];
        vis = prog > 0;
        sc = prog >= 1 ? 1 : easeOutBack(Math.max(0, prog));
      }
      const o = slot * 3;
      if (!vis) {
        if (writeM) {
          this.tmpM.compose(this.tmpP.set(0, -999, 0), this.tmpQ.identity(), this.tmpS.set(0, 0, 0));
          this.subMesh.setMatrixAt(slot, this.tmpM);
        }
        colArr[o] = 0;
        colArr[o + 1] = 0;
        colArr[o + 2] = 0;
        continue;
      }
      let heat = this.subHeat[slot];
      if (heat > 0) {
        const floor = this.subHot[slot] === 1 && mode === 1 ? 0.28 : 0;
        heat = Math.max(floor, heat - dt * (mode === 2 ? 0 : 0.75));
        this.subHeat[slot] = heat;
      }
      const pulse = 0.5 + 0.5 * Math.sin(t * (6 + damage * 9) + slot * 1.9);
      const tone = 0.62 + 0.3 * hash01(slot * 1.37);
      let r = cr * tone;
      let g = cg * tone;
      let b = cb * tone;
      if (mode === 3) {
        const fl = 0.6 + 0.4 * Math.sin(t * 22 + slot);
        r = 0.2 * fl;
        g = 1.0 * fl;
        b = 1.25 * fl;
      } else {
        const hv = heat * (this.subHot[slot] === 1 ? 0.7 + 0.5 * pulse : 1) + f * 0.4 + this.subPend[slot] * (0.4 + 0.4 * pulse);
        if (hv > 0.001) {
          const k = Math.min(1, hv);
          r = r * (1 - k * 0.6) + hv * hotR;
          g = g * (1 - k * 0.7) + hv * hotG;
          b = b * (1 - k * 0.8) + hv * hotB;
        }
        r += f * 0.7;
        g += f * 0.6;
        b += f * 0.6;
      }
      colArr[o] = r;
      colArr[o + 1] = g;
      colArr[o + 2] = b;
      if (writeM) {
        const sx = ((bit & 1) !== 0 ? 0.5 : -0.5) * d.hx;
        const sy = ((bit & 2) !== 0 ? 0.5 : -0.5) * d.hy;
        const sz = ((bit & 4) !== 0 ? 0.5 : -0.5) * d.hz;
        let jx = 0;
        let jy = 0;
        let jz = 0;
        if (f > 0.01 || this.subPend[slot] === 1) {
          const amt = f * 0.045 + this.subPend[slot] * 0.04;
          jx = Math.sin(t * 91 + slot * 7.1) * amt;
          jy = Math.sin(t * 77 + slot * 5.3) * amt * 0.5;
          jz = Math.cos(t * 83 + slot * 3.7) * amt;
        }
        this.tmpP.set(d.x + sx + jx, d.y + sy + jy, d.z + sz + jz);
        this.tmpS.set(d.hx * sc * 0.985, d.hy * sc * 0.985, d.hz * sc * 0.985);
        this.tmpM.compose(this.tmpP, this.tmpQ.identity(), this.tmpS);
        this.subMesh.setMatrixAt(slot, this.tmpM);
      }
    }
    this.subColDirty = true;
    if (writeM) this.subMatDirty = true;
  }

  private updateSubCubes(dt: number): void {
    this.updateCrumble(dt);
    for (let a = this.chunkActiveCount - 1; a >= 0; a--) {
      const c = this.chunkActive[a];
      const id = this.chunkOwner[c];
      if (id < 0) continue;
      const mode = this.subMode[id];
      const animM = this.chunkDirtyM[c] === 1 || this.flash[id] > 0 || mode === 3 || mode === 2;
      this.writeChunk(c, animM, dt);
      this.chunkDirtyM[c] = 0;
    }
    if (this.subMatDirty) {
      this.subMesh.instanceMatrix.needsUpdate = true;
      this.subMatDirty = false;
    }
    if (this.subColDirty && this.subMesh.instanceColor) {
      this.subMesh.instanceColor.needsUpdate = true;
      this.subColDirty = false;
    }
  }

  private applyBlock(id: number): void {
    const d = this.defs[id];
    const g = this.groups[this.groupOf[id]];
    const slot = this.slotOf[id];
    const broken = this.broken[id] === 1;
    const regen = this.regen[id];
    const t = this.time;

    if (this.subAllocStart[id] >= 0) {
      // the 2x2x2 sub-cubes own this block's visuals: hide the single big instance
      this.tmpP.set(d.x, d.y, d.z);
      this.tmpS.set(0, 0, 0);
      this.tmpM.compose(this.tmpP, this.tmpQ, this.tmpS);
      g.mesh.setMatrixAt(slot, this.tmpM);
      g.dirtyM = true;
      return;
    }

    let s = 1;
    let r = 1;
    let gc = 1;
    let b = 1;
    let shX = 0;
    let shY = 0;
    let shZ = 0;
    if (broken) {
      if (regen > 0) {
        // rising holographic re-materialisation
        s = 1 - Math.pow(1 - regen, 2.2);
        const fl = 0.6 + 0.4 * Math.sin(t * 22 + id);
        r = 0.45 * fl;
        gc = 1.5 * fl;
        b = 1.75 * fl;
      } else {
        s = 0;
      }
    } else {
      const dmg = 1 - this.hpRatio[id];
      const f = this.flash[id];
      if (d.kind === 'wall') {
        this.tmpColor.setHex(d.color);
        r = 0.8 + this.tmpColor.r * 0.48;
        gc = 0.8 + this.tmpColor.g * 0.48;
        b = 0.8 + this.tmpColor.b * 0.48;
      }
      r += dmg * 0.55 + f * 0.9;
      gc += -dmg * 0.38 + f * 0.7;
      b += -dmg * 0.42 + f * 0.7;
      if (dmg > 0.001) {
        // Physically chip/shrink damaged voxel cube + molten crack glow + shake
        s = Math.max(0.7, 1 - dmg * 0.16);
        const pulse = 0.5 + 0.5 * Math.sin(t * (5 + dmg * 11) + id * 2.3);
        const heat = dmg * (0.45 + 0.75 * pulse) + f * 0.35;
        r += heat * 0.95;
        gc += heat * 0.22 - dmg * 0.18;
        b -= heat * 0.28;
        if (f > 0.01) {
          shX = Math.sin(t * 91 + id * 7.1) * f * 0.045;
          shZ = Math.cos(t * 83 + id * 3.7) * f * 0.045;
          shY = Math.sin(t * 77 + id * 5.3) * f * 0.02;
        }
      }
      if (this.isCore[id] === 1) {
        const pulse = 0.78 + 0.42 * Math.sin(t * 7 + id * 1.7);
        const m = 0.5 + 0.5 * Math.sin(t * 9 + id);
        // magenta <-> amber unstable flicker
        r = (1.55 + 0.2 * m) * pulse + f * 0.5;
        gc = (0.55 + 0.7 * m) * pulse + f * 0.5;
        b = (1.2 - 0.85 * m) * pulse + f * 0.5;
      }
    }

    const sy = s;
    this.tmpP.set(d.x + shX, d.y - d.hy * (1 - sy) + shY, d.z + shZ);
    this.tmpS.set(s, sy, s);
    this.tmpM.compose(this.tmpP, this.tmpQ, this.tmpS);
    g.mesh.setMatrixAt(slot, this.tmpM);
    g.mesh.setColorAt(slot, this.tmpColor.setRGB(r, gc, b));
    g.dirtyM = true;
    g.dirtyC = true;
  }

  private readonly tmpColor = new THREE.Color();
  private readonly tmpColor2 = new THREE.Color();

  private flushDestructibles(all: boolean): void {
    for (let id = 0; id < this.defs.length; id++) {
      if (all || this.dirty[id]) {
        this.applyBlock(id);
        this.dirty[id] = 0;
      }
    }
    for (const g of this.groups) {
      if (g.dirtyM) {
        g.mesh.instanceMatrix.needsUpdate = true;
        g.dirtyM = false;
      }
      if (g.dirtyC && g.mesh.instanceColor) {
        g.mesh.instanceColor.needsUpdate = true;
        g.dirtyC = false;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Sky / skyline / ground
  // -------------------------------------------------------------------------

  private buildSky(): { mesh: THREE.Mesh; mat: THREE.ShaderMaterial } {
    const mat = new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uZenith: { value: new THREE.Color(0x050412) },
        uMid: { value: new THREE.Color(0x2b0f5c) },
        uHorizon: { value: new THREE.Color(0xc2208a) },
        uCyan: { value: new THREE.Color(0x00c8e8) },
        uFog: { value: new THREE.Color(FOG_COLOR) },
      },
    });
    const geo = new THREE.SphereGeometry(500, 32, 20);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = -1000;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.disposables.push(mat, geo);
    return { mesh, mat };
  }

  private buildSkyline(): {
    towerMat: THREE.ShaderMaterial;
    beacons: THREE.InstancedMesh;
    base: Float32Array;
    phase: Float32Array;
  } {
    const COUNT = 132;
    const towerMat = new THREE.ShaderMaterial({
      vertexShader: TOWER_VERT,
      fragmentShader: TOWER_FRAG,
      fog: true,
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib['fog'],
        { map: { value: getSkyscraperWindowTexture() }, uTime: { value: 0 } },
      ]),
    });
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const towers = new THREE.InstancedMesh(geo, towerMat, COUNT);
    const beaconGeo = new THREE.BoxGeometry(1, 1, 1);
    const beaconMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const beacons = new THREE.InstancedMesh(beaconGeo, beaconMat, COUNT);
    const base = new Float32Array(COUNT * 3);
    const phase = new Float32Array(COUNT);

    const rnd = mulberry(20260);
    const tints: [number, number, number][] = [
      [1, 1, 1],
      [0.75, 1.05, 1.25],
      [1.25, 0.8, 1.1],
      [1.15, 1.0, 0.75],
      [0.9, 0.9, 1.3],
    ];
    const beaconCols: [number, number, number][] = [
      [1.0, 0.16, 0.52],
      [0.0, 0.9, 1.0],
      [1.0, 0.72, 0.1],
      [1.0, 0.2, 0.2],
    ];
    const m = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const col = new THREE.Color();
    for (let i = 0; i < COUNT; i++) {
      const theta = (i / COUNT) * Math.PI * 2 + (rnd() - 0.5) * 0.05;
      const w = 10 + rnd() * 16;
      const d = 10 + rnd() * 16;
      const ring = i % 3;
      const extra = ring === 0 ? rnd() * 26 : ring === 1 ? 26 + rnd() * 64 : 90 + rnd() * 90;
      const c = Math.max(Math.abs(Math.cos(theta)), Math.abs(Math.sin(theta)));
      const R = (82 + Math.max(w, d) * 0.5 + extra) / c;
      const x = Math.cos(theta) * R;
      const z = Math.sin(theta) * R;
      const topY = 45 + rnd() * 50;
      const h = topY + 95;
      p.set(x, (topY - 95) * 0.5, z);
      s.set(w, h, d);
      m.compose(p, q, s);
      towers.setMatrixAt(i, m);
      const tn = tints[Math.floor(rnd() * tints.length)];
      const k = 0.8 + rnd() * 0.5;
      towers.setColorAt(i, col.setRGB(tn[0] * k, tn[1] * k, tn[2] * k));

      p.set(x, topY + 1.4, z);
      s.set(Math.min(w, d) * 0.12 + 0.8, 2.8, Math.min(w, d) * 0.12 + 0.8);
      m.compose(p, q, s);
      beacons.setMatrixAt(i, m);
      const bc = beaconCols[Math.floor(rnd() * beaconCols.length)];
      base[i * 3] = bc[0];
      base[i * 3 + 1] = bc[1];
      base[i * 3 + 2] = bc[2];
      phase[i] = rnd() * 6.28;
      beacons.setColorAt(i, col.setRGB(bc[0], bc[1], bc[2]));
    }
    towers.frustumCulled = false;
    beacons.frustumCulled = false;
    beacons.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    towers.matrixAutoUpdate = false;
    beacons.matrixAutoUpdate = false;
    this.group.add(towers, beacons);
    this.disposables.push(towerMat, geo, beaconGeo, beaconMat, towers, beacons);
    return { towerMat, beacons, base, phase };
  }

  private buildCityGround(): void {
    const tex = getCityGroundTexture();
    tex.repeat.set(1600 / 16, 1600 / 16);
    const geo = new THREE.PlaneGeometry(1600, 1600);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ map: tex });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(0, -70, 0);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.disposables.push(geo, mat);
  }

  private buildSkyRings(): void {
    const geo = new THREE.TorusGeometry(1, 0.035, 4, 28);
    this.disposables.push(geo);
    const defs: [number, number, number, number, number][] = [
      // radius, dist, height, angle, colour
      [26, 150, 78, 0.6, 0xff2a85],
      [18, 135, 62, 2.4, 0x00f5ff],
      [34, 190, 105, 3.9, 0xa855f7],
      [14, 120, 48, 5.2, 0xffb800],
      [22, 170, 90, 1.5, 0x39ff14],
    ];
    for (const [rad, dist, h, ang, color] of defs) {
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85 });
      this.disposables.push(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(Math.cos(ang) * dist, h, Math.sin(ang) * dist);
      mesh.scale.setScalar(rad);
      mesh.rotation.set(Math.PI / 2 - 0.4, 0, 0);
      mesh.userData.spin = 0.15 + rad * 0.004;
      mesh.userData.phase = ang;
      this.group.add(mesh);
      this.skyRings.push(mesh);
    }
  }

  // -------------------------------------------------------------------------
  // Per-frame
  // -------------------------------------------------------------------------

  update(dt: number, nowSec: number, camPos: THREE.Vector3): void {
    this.time = nowSec;
    this.sky.position.copy(camPos);
    this.skyMat.uniforms.uTime.value = nowSec;
    this.towerMat.uniforms.uTime.value = nowSec;

    // scrolling chevrons (wallrun billboards flow along +u, ramp arrows flow uphill)
    for (const t of this.wallrunTex) t.offset.x = -((nowSec * 0.35) % 1);
    for (const t of this.rampTex) t.offset.y = -((nowSec * 0.55) % 1);

    // pickups (void orb / shield crystal) + air orbs
    this.updatePickups(dt, nowSec);
    this.updateAirOrbs(dt, nowSec, camPos);

    // jump pads: pulsing top + rising holographic rings
    for (let i = 0; i < this.pads.length; i++) {
      const v = this.pads[i];
      const pulse = 0.78 + 0.22 * Math.sin(nowSec * 5 + i * 1.3);
      v.topMat.color.setRGB(pulse, pulse, pulse);
      for (let k = 0; k < 3; k++) {
        const ph = (nowSec * 0.95 + k / 3 + i * 0.17) % 1;
        const ring = v.rings[k];
        ring.position.y = v.pad.y + 0.3 + ph * 3.4;
        const sc = v.pad.radius * (1.05 - ph * 0.3);
        ring.scale.set(sc, 1, sc);
        v.ringMats[k].opacity = Math.pow(1 - ph, 1.4) * 0.9;
      }
    }

    // beacons blink
    const bi = this.beacons.instanceColor;
    if (bi) {
      const arr = bi.array as Float32Array;
      const n = this.beaconPhase.length;
      for (let i = 0; i < n; i++) {
        const k = 0.5 + 0.5 * Math.max(0, Math.sin(nowSec * 2.2 + this.beaconPhase[i]));
        arr[i * 3] = this.beaconBase[i * 3] * k;
        arr[i * 3 + 1] = this.beaconBase[i * 3 + 1] * k;
        arr[i * 3 + 2] = this.beaconBase[i * 3 + 2] * k;
      }
      bi.needsUpdate = true;
    }

    // sky rings drift
    for (const r of this.skyRings) {
      r.rotation.z += dt * (r.userData.spin as number);
      r.rotation.x = Math.PI / 2 - 0.4 + Math.sin(nowSec * 0.2 + (r.userData.phase as number)) * 0.15;
    }

    // destructibles: flash decay, cores pulse, regen flicker
    for (let id = 0; id < this.defs.length; id++) {
      if (this.flash[id] > 0) {
        this.flash[id] = Math.max(0, this.flash[id] - dt * 5);
        this.dirty[id] = 1;
      }
      if (this.subAllocStart[id] >= 0) continue; // sub-cubes animate in updateSubCubes()
      if (this.isCore[id] === 1 && this.broken[id] === 0) this.dirty[id] = 1;
      else if (this.broken[id] === 0 && this.hpRatio[id] < 1) this.dirty[id] = 1; // damaged: pulsing crack glow
      else if (this.broken[id] === 1 && this.regen[id] > 0) this.dirty[id] = 1;
    }
    this.flushDestructibles(false);
    this.updateSubCubes(dt);
  }

  dispose(): void {
    this.cqCount = 0;
    this.scene.remove(this.group);
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.scene.fog = null;
  }
}
