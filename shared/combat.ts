import { ArenaData, Vec3Like, forEachDestructibleInXZ } from './arena.js';
import { AttackKind, CursorKit, PLAYER_HEIGHT, PLAYER_RADIUS } from './constants.js';

export interface AttackSpec {
  readonly kind: AttackKind;
  readonly cooldownMs: number;
  readonly baseDamage: number;
  readonly range: number;
  readonly coneDot: number;
  readonly radius: number;
  readonly knockbackHoriz: number;
  readonly knockbackUp: number;
  readonly blockDamage: number;
}

export const ATTACK_SPECS: Record<AttackKind, AttackSpec> = {
  [AttackKind.Slash1]: {
    kind: AttackKind.Slash1,
    cooldownMs: 210,
    baseDamage: 24,
    range: 4.8,
    coneDot: 0.42,
    radius: 1.5,
    knockbackHoriz: 8.5,
    knockbackUp: 3.5,
    blockDamage: 22,
  },
  [AttackKind.Slash2]: {
    kind: AttackKind.Slash2,
    cooldownMs: 210,
    baseDamage: 26,
    range: 5.0,
    coneDot: 0.42,
    radius: 1.6,
    knockbackHoriz: 9.0,
    knockbackUp: 3.5,
    blockDamage: 26,
  },
  [AttackKind.Slash3]: {
    kind: AttackKind.Slash3,
    cooldownMs: 320,
    baseDamage: 38,
    range: 5.8,
    coneDot: 0.34,
    radius: 2.0,
    knockbackHoriz: 14.5,
    knockbackUp: 6.5,
    blockDamage: 45,
  },
  [AttackKind.FlashWave]: {
    kind: AttackKind.FlashWave,
    cooldownMs: 360,
    baseDamage: 14, // scales sharply to 78 at full charge
    range: 28,
    coneDot: 0.9,
    radius: 1.75, // scales with charge
    knockbackHoriz: 14,
    knockbackUp: 5,
    blockDamage: 24,
  },
  [AttackKind.Uppercut]: {
    kind: AttackKind.Uppercut,
    cooldownMs: 2400,
    baseDamage: 44,
    range: 5.8,
    coneDot: 0.25,
    radius: 3.4,
    knockbackHoriz: 7,
    knockbackUp: 16.5,
    blockDamage: 55,
  },
  [AttackKind.FlashSlam]: {
    kind: AttackKind.FlashSlam,
    cooldownMs: 2600,
    baseDamage: 24, // scales sharply to 84 on high slam
    range: 0,
    coneDot: -1,
    radius: 7.2,
    knockbackHoriz: 18,
    knockbackUp: 12.5,
    blockDamage: 42,
  },
  [AttackKind.FlashNova]: {
    kind: AttackKind.FlashNova,
    cooldownMs: 2600,
    baseDamage: 38,
    range: 0,
    coneDot: -1,
    radius: 6.2,
    knockbackHoriz: 21,
    knockbackUp: 9.5,
    blockDamage: 65,
  },
  [AttackKind.WorldSlash]: {
    kind: AttackKind.WorldSlash,
    cooldownMs: 1000,
    baseDamage: 999,
    range: 165,
    coneDot: 0.95,
    radius: 6.8,
    knockbackHoriz: 32,
    knockbackUp: 16,
    blockDamage: 9999,
  },
  [AttackKind.LaserBeam]: {
    kind: AttackKind.LaserBeam,
    cooldownMs: 100,
    baseDamage: 4, // 40 DPS continuous beam at 10 Hz
    range: 30,
    coneDot: 0.96,
    radius: 0.55,
    knockbackHoriz: 1.6,
    knockbackUp: 0.35,
    blockDamage: 7,
  },
};

export function getAttackSpec(kind: number): AttackSpec {
  if (kind >= 0 && kind <= AttackKind.LaserBeam) {
    return ATTACK_SPECS[kind as AttackKind];
  }
  return ATTACK_SPECS[AttackKind.Slash1];
}

export function computeMomentumScale(speed: number): number {
  if (speed <= 14) return 1.0;
  const extra = Math.min(1.0, (speed - 14) / 36);
  return 1.0 + extra * 0.45;
}

export function isLmbSlashKind(kind: AttackKind): boolean {
  return kind === AttackKind.Slash1 || kind === AttackKind.Slash2 || kind === AttackKind.Slash3;
}

export function getKitDamageMultiplier(kind: AttackKind, kit?: CursorKit): number {
  if (!kit) return 1.0;
  if (isLmbSlashKind(kind)) return kit.lmbDamageMult;
  if (kind === AttackKind.FlashWave) return kit.rmbDamageMult;
  return 1.0;
}

export function getKitRangeMultiplier(kind: AttackKind, kit?: CursorKit): number {
  if (!kit) return 1.0;
  if (isLmbSlashKind(kind)) return kit.lmbRangeMult;
  return 1.0;
}

export function computeAttackDamage(
  kind: AttackKind,
  speed: number,
  charge = 0,
  kit?: CursorKit
): number {
  const spec = getAttackSpec(kind);
  const clampedCharge = Math.max(0, Math.min(1, charge));
  const kitMult = getKitDamageMultiplier(kind, kit);
  if (kind === AttackKind.LaserBeam) {
    return Math.max(1, Math.round(spec.baseDamage * kitMult));
  }
  let dmg = spec.baseDamage;
  if (kind === AttackKind.FlashWave) {
    dmg = spec.baseDamage + 64 * Math.pow(clampedCharge, 1.5);
  } else if (kind === AttackKind.FlashSlam) {
    dmg = spec.baseDamage + 60 * Math.pow(clampedCharge, 1.35);
  }
  return Math.max(1, Math.round(dmg * computeMomentumScale(speed) * kitMult));
}

export function evaluateMeleeArcHit(
  origin: Vec3Like,
  dir: Vec3Like,
  range: number,
  coneDot: number,
  targetPos: Vec3Like,
  targetRadius = PLAYER_RADIUS,
  targetHeight = PLAYER_HEIGHT
): boolean {
  // Check closest point on target vertical capsule [y, y + height] to origin
  const cy = Math.max(targetPos.y, Math.min(targetPos.y + targetHeight, origin.y));
  const dx = targetPos.x - origin.x;
  const dy = cy - origin.y;
  const dz = targetPos.z - origin.z;
  const distSq = dx * dx + dy * dy + dz * dz;
  const effRange = range + targetRadius;
  if (distSq > effRange * effRange) return false;
  if (distSq < (targetRadius + 0.6) * (targetRadius + 0.6)) return true;

  const dist = Math.sqrt(distSq);
  const dot = (dx * dir.x + dy * dir.y + dz * dir.z) / dist;
  return dot >= coneDot;
}

export function evaluateSphereAoE(
  center: Vec3Like,
  radius: number,
  targetPos: Vec3Like,
  targetRadius = PLAYER_RADIUS,
  targetHeight = PLAYER_HEIGHT
): number {
  const cy = Math.max(targetPos.y, Math.min(targetPos.y + targetHeight, center.y));
  const dx = targetPos.x - center.x;
  const dy = cy - center.y;
  const dz = targetPos.z - center.z;
  const maxR = radius + targetRadius;
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq > maxR * maxR) return 0;
  const dist = Math.sqrt(distSq);
  return Math.max(0.35, 1 - (dist / maxR) * 0.65);
}

export function evaluateFlashWaveCapsule(
  origin: Vec3Like,
  dir: Vec3Like,
  length: number,
  radius: number,
  targetPos: Vec3Like,
  targetRadius = PLAYER_RADIUS,
  targetHeight = PLAYER_HEIGHT
): boolean {
  const dirLen = Math.hypot(dir.x, dir.y, dir.z) || 1;
  const nx = dir.x / dirLen;
  const ny = dir.y / dirLen;
  const nz = dir.z / dirLen;

  const targetCenterY = targetPos.y + targetHeight * 0.5;
  const vx = targetPos.x - origin.x;
  const vy = targetCenterY - origin.y;
  const vz = targetPos.z - origin.z;

  const proj = Math.max(0, Math.min(length, vx * nx + vy * ny + vz * nz));
  const cx = origin.x + nx * proj;
  const cy = origin.y + ny * proj;
  const cz = origin.z + nz * proj;

  const clampedY = Math.max(targetPos.y, Math.min(targetPos.y + targetHeight, cy));
  const dx = targetPos.x - cx;
  const dy = clampedY - cy;
  const dz = targetPos.z - cz;
  const hitR = radius + targetRadius;
  return dx * dx + dy * dy + dz * dz <= hitR * hitR;
}

function pointToBoxDistSq(
  px: number,
  py: number,
  pz: number,
  bx: number,
  by: number,
  bz: number,
  hx: number,
  hy: number,
  hz: number
): number {
  const dx = Math.max(0, Math.abs(px - bx) - hx);
  const dy = Math.max(0, Math.abs(py - by) - hy);
  const dz = Math.max(0, Math.abs(pz - bz) - hz);
  return dx * dx + dy * dy + dz * dz;
}

export function computeBlockDamage(kind: AttackKind, charge = 0, damageMult = 1): number {
  if (kind === AttackKind.WorldSlash) return 9999;
  const spec = getAttackSpec(kind);
  const c = Math.max(0, Math.min(1, charge));
  if (kind === AttackKind.FlashWave) {
    return Math.max(1, Math.round((spec.blockDamage + 106 * Math.pow(c, 1.35)) * damageMult));
  }
  if (kind === AttackKind.FlashSlam) {
    return Math.max(1, Math.round((spec.blockDamage + 98 * Math.pow(c, 1.35)) * damageMult));
  }
  return Math.max(1, Math.round(spec.blockDamage * damageMult));
}

export function evaluateWorldSlashCorridor(
  origin: Vec3Like,
  dir: Vec3Like,
  length = 165,
  radius = 6.8,
  targetPos: Vec3Like,
  targetRadius = PLAYER_RADIUS,
  targetHeight = PLAYER_HEIGHT
): boolean {
  return evaluateFlashWaveCapsule(origin, dir, length, radius, targetPos, targetRadius, targetHeight);
}

function isWithinSlashPlane(
  origin: Vec3Like,
  dir: Vec3Like,
  rollRad: number,
  slabPad: number,
  d: { x: number; y: number; z: number; hx: number; hy: number; hz: number }
): boolean {
  const dirLen = Math.hypot(dir.x, dir.y, dir.z);
  const fx = dirLen > 1e-4 ? dir.x / dirLen : 0;
  const fy = dirLen > 1e-4 ? dir.y / dirLen : 0;
  const fz = dirLen > 1e-4 ? dir.z / dirLen : -1;

  // Camera right = normalize(dir x (0, 1, 0)) = (-fz, 0, fx)
  let rx = -fz;
  let ry = 0;
  let rz = fx;
  const rLen = Math.hypot(rx, rz);
  if (rLen < 1e-4) {
    rx = 1;
    ry = 0;
    rz = 0;
  } else {
    rx /= rLen;
    rz /= rLen;
  }

  // Camera up = right x dir
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  const s = Math.sin(rollRad);
  const c = Math.cos(rollRad);
  const nx = -s * rx + c * ux;
  const ny = -s * ry + c * uy;
  const nz = -s * rz + c * uz;

  const proj = Math.abs(nx) * d.hx + Math.abs(ny) * d.hy + Math.abs(nz) * d.hz;
  const dist = Math.abs((d.x - origin.x) * nx + (d.y - origin.y) * ny + (d.z - origin.z) * nz);
  return dist <= proj + slabPad;
}

export function evaluateDestructibleHits(
  kind: AttackKind,
  origin: Vec3Like,
  dir: Vec3Like,
  charge: number,
  speed: number,
  arena: ArenaData,
  brokenMask: Uint8Array | readonly boolean[],
  rangeMult = 1
): number[] {
  const spec = getAttackSpec(kind);
  const clampedCharge = Math.max(0, Math.min(1, charge));
  const reachMult = 1 + Math.min(0.25, Math.max(0, (speed - 14) / 40) * 0.25);
  const hits: number[] = [];

  if (kind === AttackKind.WorldSlash) {
    for (let i = 0; i < arena.destructibles.length; i++) {
      if (brokenMask[i]) continue;
      const d = arena.destructibles[i];
      const boxRadius = Math.max(d.hx, d.hy, d.hz);
      if (
        evaluateWorldSlashCorridor(
          origin,
          dir,
          spec.range,
          spec.radius,
          { x: d.x, y: d.y - d.hy, z: d.z },
          boxRadius,
          d.hy * 2
        )
      ) {
        hits.push(d.id);
      }
    }
    return hits;
  }

  if (kind === AttackKind.LaserBeam) {
    const maxDist = spec.range * Math.max(0.1, rangeMult);
    let bestId = -1;
    let bestDistSq = Infinity;
    for (let i = 0; i < arena.destructibles.length; i++) {
      if (brokenMask[i]) continue;
      const d = arena.destructibles[i];
      const boxRadius = Math.max(d.hx, d.hy, d.hz);
      if (
        evaluateFlashWaveCapsule(
          origin,
          dir,
          maxDist,
          0.38,
          { x: d.x, y: d.y - d.hy, z: d.z },
          boxRadius,
          d.hy * 2
        )
      ) {
        const dx = d.x - origin.x;
        const dy = d.y - origin.y;
        const dz = d.z - origin.z;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestId = d.id;
        }
      }
    }
    if (bestId >= 0) hits.push(bestId);
    return hits;
  }

  if (kind === AttackKind.FlashWave) {
    const len = spec.range * (0.7 + clampedCharge * 0.75);
    const rad = 0.45 + Math.pow(clampedCharge, 1.35) * 1.95;
    for (let i = 0; i < arena.destructibles.length; i++) {
      if (brokenMask[i]) continue;
      const d = arena.destructibles[i];
      const boxRadius = Math.max(d.hx, d.hy, d.hz);
      if (
        evaluateFlashWaveCapsule(
          origin,
          dir,
          len,
          rad,
          { x: d.x, y: d.y - d.hy, z: d.z },
          boxRadius,
          d.hy * 2
        )
      ) {
        hits.push(d.id);
      }
    }
    return hits;
  }

  if (kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova) {
    const r = spec.radius * (kind === AttackKind.FlashSlam ? 1 + clampedCharge * 0.4 : 1);
    forEachDestructibleInXZ(
      arena,
      origin.x - r - 2,
      origin.x + r + 2,
      origin.z - r - 2,
      origin.z + r + 2,
      (id) => {
        if (brokenMask[id]) return;
        const d = arena.destructibles[id];
        const distSq = pointToBoxDistSq(origin.x, origin.y, origin.z, d.x, d.y, d.z, d.hx, d.hy, d.hz);
        if (distSq <= r * r) hits.push(d.id);
      }
    );
    return hits;
  }

  // Tight surgical slash-plane carving along M1/M2/M3/Uppercut cut lines
  const isLightSlash = kind === AttackKind.Slash1 || kind === AttackKind.Slash2;
  const range = (isLightSlash ? spec.range * 0.92 : spec.range) * reachMult * rangeMult;
  const coneDot = isLightSlash ? 0.68 : spec.coneDot;
  const padRadius = isLightSlash ? 0.12 : 0.32;

  forEachDestructibleInXZ(
    arena,
    origin.x - range - 2,
    origin.x + range + 2,
    origin.z - range - 2,
    origin.z + range + 2,
    (id) => {
      if (brokenMask[id]) return;
      const d = arena.destructibles[id];
      const boxRadius = Math.max(d.hx, d.hz) + padRadius;
      if (
        !evaluateMeleeArcHit(
          origin,
          dir,
          range,
          coneDot,
          { x: d.x, y: d.y - d.hy, z: d.z },
          boxRadius,
          d.hy * 2
        )
      ) {
        return;
      }

      if (kind === AttackKind.Slash1) {
        if (!isWithinSlashPlane(origin, dir, -0.55, 0.48, d)) return;
      } else if (kind === AttackKind.Slash2) {
        if (!isWithinSlashPlane(origin, dir, 0.55, 0.48, d)) return;
      } else if (kind === AttackKind.Slash3) {
        if (
          !isWithinSlashPlane(origin, dir, -0.65, 0.55, d) &&
          !isWithinSlashPlane(origin, dir, 0.65, 0.55, d)
        ) {
          return;
        }
      } else if (kind === AttackKind.Uppercut) {
        if (!isWithinSlashPlane(origin, dir, Math.PI * 0.5, 0.72, d)) return;
      }

      hits.push(d.id);
    }
  );

  return hits;
}
