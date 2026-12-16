import * as THREE from 'three';
import { ARENA_HALF_EXTENT, AttackKind, CORE_EXPLOSION_RADIUS } from '../../../shared/constants.js';
import type { AttackVfxPayload } from '../types.js';
import { getShockRingTexture, getSlashTexture } from './pixelTextures.js';

/**
 * Pooled combat / movement VFX. Everything is pre-allocated up front:
 * no geometry, material, Vector3 or array allocation happens during gameplay.
 */

const ARC_POOL = 14;
const WAVE_POOL = 6;
const SHOCK_POOL = 8;
const VOXEL_POOL = 512;
const VOXEL_GRAVITY = 26;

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

const Z_AXIS = new THREE.Vector3(0, 0, 1);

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
  private waveHead = 0;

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
  private vHead = 0;
  private voxDirty = false;
  private voxColDirty = false;

  // scratch
  private readonly q = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly euler = new THREE.Euler();
  private readonly m4 = new THREE.Matrix4();
  private readonly col = new THREE.Color();
  private readonly zeroScale = new THREE.Vector3(0, 0, 0);

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    const slashTex = getSlashTexture();
    const ringTex = getShockRingTexture();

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
    this.arcMat[i].color.copy(this.tint(colorHex, 0.4));
    this.arcMat[i].opacity = 0;
    mesh.visible = delay <= 0;
    mesh.scale.setScalar(scale * 0.8);
    mesh.position.set(this.arcBase[i * 3], this.arcBase[i * 3 + 1], this.arcBase[i * 3 + 2]);
  }

  private spawnWave(ox: number, oy: number, oz: number, fx: number, fy: number, fz: number, charge: number, colorHex: number): void {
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
    this.waveScale[i] = 1.25 * (1 + charge * 0.9);
    this.waveLife[i] = 0.45;
    this.waveMax[i] = 0.45;
    this.col.setHex(colorHex);
    this.waveColor[i * 3] = this.col.r;
    this.waveColor[i * 3 + 1] = this.col.g;
    this.waveColor[i * 3 + 2] = this.col.b;
    this.waveMat[i].color.copy(this.tint(colorHex, 0.35));
    this.waveMat[i].opacity = 1;
    mesh.scale.setScalar(this.waveScale[i]);
    mesh.position.set(this.wavePos[i * 3], this.wavePos[i * 3 + 1], this.wavePos[i * 3 + 2]);
    mesh.visible = true;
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
    b: number
  ): void {
    const i = this.vHead;
    this.vHead = (this.vHead + 1) % VOXEL_POOL;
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

  spawnAttack(p: AttackVfxPayload): void {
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
        break;
      case AttackKind.FlashWave:
        this.spawnWave(ox, oy, oz, fx, fy, fz, ch, c);
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, 0, false, 0, 0, 0.9, 0.2, c, 0, 1.6);
        break;
      case AttackKind.Uppercut:
        this.spawnArc(ox, oy - 0.8, oz, fx, 0, fz, 0, true, -0.4, 2.8, 1.4, 0.3, c, 0, 1.7);
        this.spawnArc(ox, oy - 0.8, oz, fx, 0, fz, 0, true, -0.8, 2.4, 1.0, 0.3, c, 0.05, 1.5);
        this.burst(ox + fx * 1.5, oy - 0.9, oz + fz * 1.5, 14, 6, 6, c, 0.4, 0.12);
        break;
      case AttackKind.FlashSlam: {
        const gy = oy - 0.35;
        this.spawnShock(ox, gy, oz, 7.8 * (1 + ch * 0.2), 0.5, c, true);
        this.spawnShock(ox, gy + 0.05, oz, 4.2, 0.32, 0xffffff, false);
        this.burst(ox, gy + 0.2, oz, 34, 13, 5, c, 0.6, 0.18);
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
        break;
      }
      default:
        this.spawnArc(ox, oy - 0.1, oz, fx, fy, fz, -0.5, false, -1.9, 1.9, 1.0, 0.26, c, 0, 2.1);
        break;
    }
  }

  spawnBlockBreak(x: number, y: number, z: number, hx: number, hy: number, hz: number, colorHex: number, isCore: boolean): void {
    const vol = hx * hy * hz * 8;
    const n = Math.max(8, Math.min(30, Math.round(vol * 4 + 8)));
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
        0.8 + Math.random() * 0.8,
        0.16 + Math.random() * 0.2,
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
    } else {
      this.burst(x, y, z, 6, 4, 2, 0xffffff, 0.35, 0.1);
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

  spawnHit(x: number, y: number, z: number, colorHex: number, isKill: boolean): void {
    if (isKill) {
      this.burst(x, y, z, 30, 11, 5, colorHex, 0.7, 0.16);
      this.burst(x, y, z, 12, 8, 4, 0xffffff, 0.5, 0.12);
      this.spawnShock(x, y, z, 3.4, 0.36, colorHex, true);
    } else {
      this.burst(x, y, z, 10, 7, 2.5, colorHex, 0.4, 0.11);
      this.burst(x, y, z, 4, 5, 2, 0xffffff, 0.3, 0.09);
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
      const speed = 70;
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
  }

  dispose(): void {
    this.scene.remove(this.root);
    this.crescentGeo.dispose();
    this.waveGeo.dispose();
    this.ringGeo.dispose();
    this.domeGeo.dispose();
    this.voxelGeo.dispose();
    for (const m of this.arcMat) m.dispose();
    for (const m of this.waveMat) m.dispose();
    for (const m of this.shRingMat) m.dispose();
    for (const m of this.shDomeMat) m.dispose();
    (this.voxels.material as THREE.Material).dispose();
    this.voxels.dispose();
  }
}
