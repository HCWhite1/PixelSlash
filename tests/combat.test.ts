import { describe, expect, it } from 'vitest';
import { getArenaData } from '../shared/arena.js';
import {
  ATTACK_SPECS,
  computeAttackDamage,
  computeBlockDamage,
  computeMomentumScale,
  evaluateDestructibleHits,
  evaluateFlashWaveCapsule,
  evaluateMeleeArcHit,
  evaluateSphereAoE,
  getAttackSpec,
} from '../shared/combat.js';
import { AttackKind, MAX_HARD_SPEED, PLAYER_RADIUS } from '../shared/constants.js';

const arena = getArenaData();
const origin = { x: 0, y: 1.5, z: 0 };
const fwd = { x: 0, y: 0, z: -1 };

describe('combat: specs & damage', () => {
  it('has a spec for every attack kind; unknown kinds fall back to Slash1', () => {
    for (let k = AttackKind.Slash1; k <= AttackKind.FlashNova; k++) {
      expect(getAttackSpec(k).kind).toBe(k);
      expect(ATTACK_SPECS[k as AttackKind].cooldownMs).toBeGreaterThan(0);
    }
    expect(getAttackSpec(99)).toBe(ATTACK_SPECS[AttackKind.Slash1]);
    expect(getAttackSpec(-1)).toBe(ATTACK_SPECS[AttackKind.Slash1]);
  });

  it('momentum scale is flat up to 14 m/s, then ramps to 1.45x and caps', () => {
    expect(computeMomentumScale(0)).toBe(1);
    expect(computeMomentumScale(14)).toBe(1);
    expect(computeMomentumScale(32)).toBeCloseTo(1.225, 6);
    expect(computeMomentumScale(50)).toBeCloseTo(1.45, 6);
    expect(computeMomentumScale(MAX_HARD_SPEED)).toBeCloseTo(1.45, 6);
    let prev = 0;
    for (let s = 0; s <= 60; s += 2) {
      const m = computeMomentumScale(s);
      expect(m).toBeGreaterThanOrEqual(prev);
      prev = m;
    }
  });

  it('damage scales with momentum', () => {
    const still = computeAttackDamage(AttackKind.Slash1, 0);
    const fast = computeAttackDamage(AttackKind.Slash1, 50);
    expect(still).toBe(ATTACK_SPECS[AttackKind.Slash1].baseDamage);
    expect(fast).toBe(Math.round(still * 1.45));
    expect(computeAttackDamage(AttackKind.Slash3, 30)).toBeGreaterThan(computeAttackDamage(AttackKind.Slash3, 10));
  });

  it('charge scales FlashWave & FlashSlam sharply vs tap/barely-charged; charge is clamped', () => {
    const w0 = computeAttackDamage(AttackKind.FlashWave, 0, 0);
    const wLight = computeAttackDamage(AttackKind.FlashWave, 0, 0.2);
    const w1 = computeAttackDamage(AttackKind.FlashWave, 0, 1);
    expect(w0).toBe(14);
    expect(wLight).toBeLessThan(25);
    expect(w1).toBe(78);
    expect(computeAttackDamage(AttackKind.FlashWave, 0, 5)).toBe(w1);
    expect(computeAttackDamage(AttackKind.FlashSlam, 0, 0)).toBe(24);
    expect(computeAttackDamage(AttackKind.FlashSlam, 0, 1)).toBe(84);
    expect(computeAttackDamage(AttackKind.Slash2, 0, 1)).toBe(computeAttackDamage(AttackKind.Slash2, 0, 0));
  });
});

describe('combat: melee cone (Slash1/2/3)', () => {
  const kinds = [AttackKind.Slash1, AttackKind.Slash2, AttackKind.Slash3];

  it('hits a target straight ahead within range', () => {
    for (const k of kinds) {
      const spec = ATTACK_SPECS[k];
      const target = { x: 0, y: 0, z: -(spec.range - 0.5) };
      expect(evaluateMeleeArcHit(origin, fwd, spec.range, spec.coneDot, target)).toBe(true);
    }
  });

  it('misses beyond range + target radius', () => {
    for (const k of kinds) {
      const spec = ATTACK_SPECS[k];
      const target = { x: 0, y: 0, z: -(spec.range + PLAYER_RADIUS + 0.2) };
      expect(evaluateMeleeArcHit(origin, fwd, spec.range, spec.coneDot, target)).toBe(false);
    }
  });

  it('misses targets behind or far outside the cone', () => {
    for (const k of kinds) {
      const spec = ATTACK_SPECS[k];
      expect(evaluateMeleeArcHit(origin, fwd, spec.range, spec.coneDot, { x: 0, y: 0, z: 3 })).toBe(false);
      expect(evaluateMeleeArcHit(origin, fwd, spec.range, spec.coneDot, { x: 3.5, y: 0, z: -0.5 })).toBe(false);
    }
  });

  it('wider Slash3 cone catches an angle that Slash1 misses', () => {
    // angle with cos between 0.34 (Slash3) and 0.42 (Slash1)
    const angle = Math.acos(0.38);
    const d = 3.5;
    const target = { x: Math.sin(angle) * d, y: 1.5 - 0.9, z: -Math.cos(angle) * d };
    // target capsule closest y == origin y, so the dot is purely horizontal
    const s1 = ATTACK_SPECS[AttackKind.Slash1];
    const s3 = ATTACK_SPECS[AttackKind.Slash3];
    expect(evaluateMeleeArcHit(origin, fwd, s1.range, s1.coneDot, target)).toBe(false);
    expect(evaluateMeleeArcHit(origin, fwd, s3.range, s3.coneDot, target)).toBe(true);
  });

  it('point-blank targets always hit regardless of facing', () => {
    const spec = ATTACK_SPECS[AttackKind.Slash1];
    expect(evaluateMeleeArcHit(origin, fwd, spec.range, spec.coneDot, { x: 0, y: 0, z: 0.8 })).toBe(true);
  });

  it('uses the vertical capsule: hits a target standing below/above eye level', () => {
    const spec = ATTACK_SPECS[AttackKind.Slash1];
    const below = { x: 0, y: -1.2, z: -3 }; // capsule spans -1.2..0.65, closest y = 0.65
    expect(evaluateMeleeArcHit(origin, { x: 0, y: -0.25, z: -0.97 }, spec.range, spec.coneDot, below)).toBe(true);
  });
});

describe('combat: FlashWave capsule', () => {
  const spec = ATTACK_SPECS[AttackKind.FlashWave];

  it('hits along the beam and misses off-axis / behind / past the end', () => {
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius, { x: 0, y: 0.6, z: -20 })).toBe(true);
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius, { x: 1.9, y: 0.6, z: -12 })).toBe(true);
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius, { x: 4, y: 0.6, z: -12 })).toBe(false);
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius, { x: 0, y: 0.6, z: 6 })).toBe(false);
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius, { x: 0, y: 0.6, z: -(spec.range + 4) })).toBe(false);
  });

  it('unnormalized direction vectors behave like normalized ones', () => {
    const t = { x: 0.5, y: 0.6, z: -15 };
    expect(evaluateFlashWaveCapsule(origin, { x: 0, y: 0, z: -7 }, spec.range, spec.radius, t)).toBe(
      evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius, t)
    );
  });

  it('larger radius (charge) widens the beam', () => {
    const t = { x: 3, y: 0.6, z: -10 };
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius * 0.9, t)).toBe(false);
    expect(evaluateFlashWaveCapsule(origin, fwd, spec.range, spec.radius * 1.75, t)).toBe(true);
  });
});

describe('combat: sphere AoE (FlashSlam / FlashNova)', () => {
  for (const kind of [AttackKind.FlashSlam, AttackKind.FlashNova]) {
    const spec = ATTACK_SPECS[kind];
    it(`kind ${kind}: full strength at centre, falloff with distance, zero outside`, () => {
      const center = { x: 0, y: 0.5, z: 0 };
      const at = (d: number) => evaluateSphereAoE(center, spec.radius, { x: d, y: 0, z: 0 });
      expect(at(0)).toBeCloseTo(1, 6);
      let prev = 1;
      for (let d = 0.5; d < spec.radius + PLAYER_RADIUS; d += 0.5) {
        const f = at(d);
        expect(f).toBeLessThanOrEqual(prev + 1e-9);
        expect(f).toBeGreaterThanOrEqual(0.35);
        prev = f;
      }
      expect(at(spec.radius + PLAYER_RADIUS + 0.1)).toBe(0);
    });
  }

  it('applies vertical distance (high targets escape a ground slam)', () => {
    const spec = ATTACK_SPECS[AttackKind.FlashSlam];
    expect(evaluateSphereAoE({ x: 0, y: 0, z: 0 }, spec.radius, { x: 0, y: spec.radius + 2, z: 0 })).toBe(0);
  });
});

describe('combat: destructible hits', () => {
  const core0 = arena.destructibles[0]; // monument core above the dais
  const mask = () => new Uint8Array(arena.destructibles.length);

  it('melee slash hits the block in front and skips broken blocks', () => {
    const crate = arena.destructibles.find((d) => d.kind === 'crate' && d.y < 1.5)!;
    const o = { x: crate.x + 2.5, y: 1.5, z: crate.z };
    const dir = { x: -1, y: 0, z: 0 };
    const m = mask();
    const hits = evaluateDestructibleHits(AttackKind.Slash1, o, dir, 0, 0, arena, m);
    expect(hits).toContain(crate.id);

    m[crate.id] = 1;
    expect(evaluateDestructibleHits(AttackKind.Slash1, o, dir, 0, 0, arena, m)).not.toContain(crate.id);

    // Facing away: miss
    expect(evaluateDestructibleHits(AttackKind.Slash1, o, { x: 1, y: 0, z: 0 }, 0, 0, arena, mask())).not.toContain(
      crate.id
    );
  });

  it('FlashNova hits every unbroken block within its radius (and only those)', () => {
    const center = { x: core0.x, y: core0.y, z: core0.z };
    const hits = evaluateDestructibleHits(AttackKind.FlashNova, center, fwd, 0, 0, arena, mask());
    expect(hits).toContain(core0.id);
    const r = ATTACK_SPECS[AttackKind.FlashNova].radius;
    for (const d of arena.destructibles) {
      const dx = Math.max(0, Math.abs(center.x - d.x) - d.hx);
      const dy = Math.max(0, Math.abs(center.y - d.y) - d.hy);
      const dz = Math.max(0, Math.abs(center.z - d.z) - d.hz);
      expect(hits.includes(d.id)).toBe(dx * dx + dy * dy + dz * dz <= r * r);
    }
  });

  it('FlashSlam radius grows with charge', () => {
    const center = { x: core0.x, y: core0.y - 6.5, z: core0.z };
    const weak = evaluateDestructibleHits(AttackKind.FlashSlam, center, fwd, 0, 0, arena, mask());
    const strong = evaluateDestructibleHits(AttackKind.FlashSlam, center, fwd, 1, 0, arena, mask());
    expect(strong.length).toBeGreaterThan(weak.length);
    for (const id of weak) expect(strong).toContain(id);
  });

  it('FlashWave reaches distant blocks down the beam', () => {
    const crate = arena.destructibles.find((d) => d.kind === 'crate' && d.y < 1.5)!;
    const o = { x: crate.x + 15, y: crate.y, z: crate.z };
    const hits = evaluateDestructibleHits(AttackKind.FlashWave, o, { x: -1, y: 0, z: 0 }, 0.5, 0, arena, mask());
    expect(hits).toContain(crate.id);
  });

  it('a fully broken mask yields no hits', () => {
    const all = new Uint8Array(arena.destructibles.length).fill(1);
    const center = { x: core0.x, y: core0.y, z: core0.z };
    expect(evaluateDestructibleHits(AttackKind.FlashNova, center, fwd, 1, 50, arena, all)).toEqual([]);
  });

  it('scales block damage (M1 small < charged RMB heavy < World Slash obliteration) and carves wide swath', () => {
    const m1Dmg = computeBlockDamage(AttackKind.Slash1, 0);
    const waveTapDmg = computeBlockDamage(AttackKind.FlashWave, 0);
    const waveChargedDmg = computeBlockDamage(AttackKind.FlashWave, 1);
    const worldDmg = computeBlockDamage(AttackKind.WorldSlash, 1);
    expect(m1Dmg).toBeLessThan(waveChargedDmg);
    expect(waveTapDmg).toBeLessThan(waveChargedDmg);
    expect(waveChargedDmg).toBeLessThan(worldDmg);

    const worldHits = evaluateDestructibleHits(
      AttackKind.WorldSlash,
      { x: -50, y: 1.5, z: -20 },
      { x: 1, y: 0, z: 0 },
      1,
      0,
      arena,
      mask()
    );
    expect(worldHits.length).toBeGreaterThanOrEqual(15);
  });

  it('Slash1 and Slash2 carve opposite localized diagonal slices along a voxel wall', () => {
    const o = { x: -17.5, y: 2.1, z: -19.6 };
    const dir = { x: -1, y: 0, z: 0 };
    const m = mask();

    const hits1 = evaluateDestructibleHits(AttackKind.Slash1, o, dir, 0, 0, arena, m);
    const hits2 = evaluateDestructibleHits(AttackKind.Slash2, o, dir, 0, 0, arena, m);

    const findBlock = (x: number, y: number, z: number) =>
      arena.destructibles.find(
        (d) => Math.abs(d.x - x) < 0.2 && Math.abs(d.y - y) < 0.2 && Math.abs(d.z - z) < 0.2
      )!;

    const centerBlock = findBlock(-20.8, 2.1, -19.6);
    const topCenterOffPlane = findBlock(-20.8, 4.9, -19.6);
    const diag1 = findBlock(-20.8, 0.7, -21.0);
    const diag1Top = findBlock(-20.8, 4.9, -16.8);
    const diag2 = findBlock(-20.8, 0.7, -18.2);
    const diag2Top = findBlock(-20.8, 4.9, -22.4);

    expect(hits1).toContain(centerBlock.id);
    expect(hits2).toContain(centerBlock.id);
    expect(hits1).not.toContain(topCenterOffPlane.id);
    expect(hits2).not.toContain(topCenterOffPlane.id);
    expect(hits1).toContain(diag1.id);
    expect(hits1).toContain(diag1Top.id);
    expect(hits1).not.toContain(diag2.id);
    expect(hits1).not.toContain(diag2Top.id);
    expect(hits2).toContain(diag2.id);
    expect(hits2).toContain(diag2Top.id);
    expect(hits2).not.toContain(diag1.id);
    expect(hits2).not.toContain(diag1Top.id);
  });

  it('uncharged FlashWave carves a narrow surgical slot compared to a fully charged wave', () => {
    const o = { x: -12.0, y: 2.1, z: -19.6 };
    const dir = { x: -1, y: 0, z: 0 };
    const m = mask();

    const tapHits = evaluateDestructibleHits(AttackKind.FlashWave, o, dir, 0, 0, arena, m);
    const fullHits = evaluateDestructibleHits(AttackKind.FlashWave, o, dir, 1, 0, arena, m);

    expect(tapHits.length).toBeGreaterThanOrEqual(1);
    expect(tapHits.length).toBeLessThanOrEqual(6);
    expect(fullHits.length).toBeGreaterThan(tapHits.length * 2);
  });
});
