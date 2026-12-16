import { ArenaData, Vec3Like, forEachDestructibleInXZ } from './arena.js';
import { AttackKind, PLAYER_HEIGHT, PLAYER_RADIUS } from './constants.js';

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
};

export function getAttackSpec(kind: number): AttackSpec {
  if (kind >= 0 && kind <= AttackKind.WorldSlash) {
    return ATTACK_SPECS[kind as AttackKind];
  }
  return ATTACK_SPECS[AttackKind.Slash1];
}

export function computeMomentumScale(speed: number): number {
  if (speed <= 14) return 1.0;
  const extra = Math.min(1.0, (speed - 14) / 36);
  return 1.0 + extra * 0.45;
}

export function computeAttackDamage(
  kind: AttackKind,
  speed: number,
  charge = 0
): number {
  const spec = getAttackSpec(kind);
  const clampedCharge = Math.max(0, Math.min(1, charge));
  let dmg = spec.baseDamage;
  if (kind === AttackKind.FlashWave) {
    dmg = spec.baseDamage + 64 * Math.pow(clampedCharge, 1.5);
  } else if (kind === AttackKind.FlashSlam) {
    dmg = spec.baseDamage + 60 * Math.pow(clampedCharge, 1.35);
  }
  return Math.round(dmg * computeMomentumScale(speed));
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

export function evaluateDestructibleHits(
  kind: AttackKind,
  origin: Vec3Like,
  dir: Vec3Like,
  charge: number,
  speed: number,
  arena: ArenaData,
  brokenMask: Uint8Array | readonly boolean[]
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

  if (kind === AttackKind.FlashWave) {
    const len = spec.range * (0.7 + clampedCharge * 0.75);
    const rad = 0.85 + clampedCharge * 1.95;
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

  // Tight M1 carving for Slash1/Slash2, wider sweep for Slash3/Uppercut
  const range = (kind === AttackKind.Slash1 || kind === AttackKind.Slash2 ? spec.range * 0.92 : spec.range) * reachMult;
  const coneDot = kind === AttackKind.Slash1 || kind === AttackKind.Slash2 ? 0.68 : spec.coneDot;
  const padRadius = kind === AttackKind.Slash1 || kind === AttackKind.Slash2 ? 0.12 : 0.35;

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
        evaluateMeleeArcHit(
          origin,
          dir,
          range,
          coneDot,
          { x: d.x, y: d.y - d.hy, z: d.z },
          boxRadius,
          d.hy * 2
        )
      ) {
        hits.push(d.id);
      }
    }
  );

  return hits;
}
