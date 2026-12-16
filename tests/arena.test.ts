import { describe, expect, it } from 'vitest';
import {
  checkAirOrbs,
  checkJumpPads,
  getArenaData,
  getRampSurfaceY,
  isWithinArenaBounds,
  raycastArenaSurface,
  resolvePlayerCollisions,
} from '../shared/arena.js';
import { ARENA_HALF_EXTENT, PLAYER_HEIGHT, PLAYER_RADIUS } from '../shared/constants.js';
import { computeSafeSpawns, spawnOverlapsGeometry } from '../server/gameServer.js';

const arena = getArenaData();

function overlapsSolid(x: number, y: number, z: number): string[] {
  const hits: string[] = [];
  for (const b of arena.solids) {
    if (
      Math.abs(x - b.x) < b.hx + PLAYER_RADIUS &&
      Math.abs(z - b.z) < b.hz + PLAYER_RADIUS &&
      y < b.y + b.hy &&
      y + PLAYER_HEIGHT > b.y - b.hy
    ) {
      hits.push(`${b.kind}#${b.id}`);
    }
  }
  return hits;
}

function supportBelow(x: number, y: number, z: number): number | null {
  let best: number | null = null;
  for (const b of arena.solids) {
    const top = b.y + b.hy;
    if (Math.abs(x - b.x) <= b.hx && Math.abs(z - b.z) <= b.hz && top <= y + 1e-6) {
      if (best === null || top > best) best = top;
    }
  }
  return best;
}

describe('arena: data integrity', () => {
  it('is cached (same object every call)', () => {
    expect(getArenaData()).toBe(arena);
  });

  it('has the expected building blocks', () => {
    expect(arena.solids.length).toBeGreaterThanOrEqual(30);
    expect(arena.ramps.length).toBeGreaterThanOrEqual(12);
    expect(arena.jumpPads.length).toBeGreaterThanOrEqual(4);
    expect(arena.spawns).toHaveLength(12);
    expect(arena.destructibles.length).toBeGreaterThan(250);
    expect(arena.destructibles.filter((d) => d.kind === 'wall').length).toBeGreaterThan(100);
    expect(arena.destructibles.length).toBeLessThan(256 * 256);
  });

  it('solid / ramp / pad ids are contiguous', () => {
    arena.solids.forEach((s, i) => expect(s.id).toBe(i));
    arena.ramps.forEach((r, i) => expect(r.id).toBe(i));
    arena.jumpPads.forEach((p, i) => expect(p.id).toBe(i));
  });

  it('destructible ids are contiguous 0..N-1 with sane hp & extents', () => {
    arena.destructibles.forEach((d, i) => {
      expect(d.id).toBe(i);
      expect(d.maxHp).toBeGreaterThan(0);
      expect(d.maxHp).toBeLessThanOrEqual(255); // fits the uint8 wire format
      expect(d.hx).toBeGreaterThan(0);
      expect(d.hy).toBeGreaterThan(0);
      expect(d.hz).toBeGreaterThan(0);
      expect(isWithinArenaBounds(d.x, d.y, d.z)).toBe(true);
    });
  });

  it('contains explosive cores, including a chainable core stack', () => {
    const cores = arena.destructibles.filter((d) => d.kind === 'core');
    expect(cores.length).toBeGreaterThanOrEqual(8);
    // At least one pair of cores close enough to chain-react.
    const chainable = cores.some((a) =>
      cores.some((b) => a !== b && Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) < 6.5)
    );
    expect(chainable).toBe(true);
  });

  it('all solids have positive extents and stay near the play space', () => {
    for (const s of arena.solids) {
      expect(s.hx).toBeGreaterThan(0);
      expect(s.hy).toBeGreaterThan(0);
      expect(s.hz).toBeGreaterThan(0);
      expect(Math.abs(s.x)).toBeLessThanOrEqual(ARENA_HALF_EXTENT + 12);
      expect(Math.abs(s.z)).toBeLessThanOrEqual(ARENA_HALF_EXTENT + 12);
    }
  });
});

describe('arena: spawns', () => {
  it('every spawn is in bounds, above a surface and faces the centre', () => {
    for (const s of arena.spawns) {
      expect(isWithinArenaBounds(s.x, s.y, s.z)).toBe(true);
      const top = supportBelow(s.x, s.y, s.z);
      expect(top).not.toBeNull();
      expect(s.y - (top as number)).toBeLessThan(1);
      // forward (-sin yaw, -cos yaw) points toward the origin
      const fx = -Math.sin(s.yaw);
      const fz = -Math.cos(s.yaw);
      const len = Math.hypot(s.x, s.z);
      expect(fx * (-s.x / len) + fz * (-s.z / len)).toBeGreaterThan(0.99);
    }
  });

  it('raw spawn data: all 12 spawns are clear of solids and destructibles', () => {
    for (const s of arena.spawns) {
      expect(overlapsSolid(s.x, s.y, s.z), `spawn ${s.x},${s.z}`).toEqual([]);
      expect(spawnOverlapsGeometry(s.x, s.y, s.z)).toBe(false);
    }
  });

  it('server safe spawns (12) are clear of all solid & destructible overlap', () => {
    const safe = computeSafeSpawns();
    expect(safe).toHaveLength(12);
    safe.forEach((s, i) => {
      const raw = arena.spawns[i];
      expect(overlapsSolid(s.x, s.y, s.z), `safe spawn ${i}`).toEqual([]);
      expect(spawnOverlapsGeometry(s.x, s.y, s.z)).toBe(false);
      expect(Math.hypot(s.x - raw.x, s.z - raw.z)).toBeLessThan(5);
      expect(s.y).toBe(raw.y);
      const top = supportBelow(s.x, s.y, s.z);
      expect(top).not.toBeNull();
      expect(s.y - (top as number)).toBeLessThan(1);
    });
  });

  it('safe spawns resolve to a stable standing position (no pushout)', () => {
    for (const s of computeSafeSpawns()) {
      const pos = { x: s.x, y: s.y, z: s.z };
      const vel = { x: 0, y: -1, z: 0 };
      // Drop to the surface, then make sure collisions keep us in place.
      for (let i = 0; i < 30; i++) {
        pos.y += vel.y / 60;
        vel.y -= 32 / 60;
        resolvePlayerCollisions(pos, vel, PLAYER_RADIUS, PLAYER_HEIGHT);
      }
      expect(Math.hypot(pos.x - s.x, pos.z - s.z)).toBeLessThan(0.05);
      expect(Math.abs(pos.y - s.y)).toBeLessThanOrEqual(0.5 + 1e-6);
    }
  });
});

describe('arena: ramps', () => {
  it('getRampSurfaceY runs smoothly and monotonically from lowY to highY', () => {
    for (const r of arena.ramps) {
      const alongX = Math.abs(r.dirX) > Math.abs(r.dirZ);
      const sign = alongX ? Math.sign(r.dirX) : Math.sign(r.dirZ);
      const span = (alongX ? r.hx : r.hz) * 2;
      let prev = -Infinity;
      const N = 40;
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        const offset = (t - 0.5) * span * sign;
        const px = alongX ? r.x + offset : r.x;
        const pz = alongX ? r.z : r.z + offset;
        const y = getRampSurfaceY(r, px, pz);
        expect(y).toBeGreaterThanOrEqual(prev - 1e-9);
        if (i > 0) expect(y - prev).toBeLessThanOrEqual(((r.highY - r.lowY) / N) * 1.0001);
        prev = y;
        if (i === 0) expect(y).toBeCloseTo(r.lowY, 6);
        if (i === N) expect(y).toBeCloseTo(r.highY, 6);
      }
      // Clamped outside the footprint
      const far = alongX ? r.x + sign * span * 3 : r.x;
      const farZ = alongX ? r.z : r.z + sign * span * 3;
      expect(getRampSurfaceY(r, far, farZ)).toBeCloseTo(r.highY, 6);
    }
  });

  it('a player on a ramp is snapped to its surface and grounded', () => {
    const r = arena.ramps[0];
    const pos = { x: r.x, y: getRampSurfaceY(r, r.x, r.z) + 0.1, z: r.z };
    const vel = { x: 0, y: -2, z: 0 };
    const col = resolvePlayerCollisions(pos, vel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(col.grounded).toBe(true);
    expect(col.onRamp).toBe(true);
    expect(pos.y).toBeCloseTo(getRampSurfaceY(r, pos.x, pos.z), 6);
    expect(col.rampNormalY).toBeGreaterThan(0.5);
    expect(vel.y).toBe(0);
  });
});

describe('arena: collisions', () => {
  it('pushes a player out of a solid wallrun panel along the shallowest axis', () => {
    const panel = arena.solids.find((s) => s.kind === 'wallrun')!;
    const pos = { x: panel.x + panel.hx + PLAYER_RADIUS - 0.2, y: panel.y, z: panel.z };
    const vel = { x: -5, y: 0, z: 0 };
    resolvePlayerCollisions(pos, vel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(pos.x).toBeGreaterThanOrEqual(panel.x + panel.hx + PLAYER_RADIUS - 1e-6);
    expect(pos.z).toBeCloseTo(panel.z, 6);
    expect(vel.x).toBe(0);
  });

  it('lands on the floor and reports grounded', () => {
    const pos = { x: 10, y: -0.2, z: -44 };
    const vel = { x: 0, y: -5, z: 0 };
    const col = resolvePlayerCollisions(pos, vel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(col.grounded).toBe(true);
    expect(pos.y).toBe(0);
    expect(vel.y).toBe(0);
  });

  it('detects wall contact next to a wallrun billboard', () => {
    const pos = { x: -19.4, y: 3, z: -15 };
    const vel = { x: 0, y: 0, z: -15 };
    const col = resolvePlayerCollisions(pos, vel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(col.hasWallContact).toBe(true);
    expect(col.wallNormalX).toBe(1);
    expect(col.wallPreferred).toBe(true);
  });

  it('unbroken destructibles collide; broken ones are passable', () => {
    const crateIdx = arena.destructibles.findIndex(
      (d) =>
        d.kind === 'crate' &&
        d.y < 1.5 &&
        !arena.destructibles.some((o) => o.id !== d.id && Math.abs(o.x - d.x) < 1.5 && Math.abs(o.z - d.z) < 1.5)
    );
    const crate = arena.destructibles[crateIdx];
    const mask = new Uint8Array(arena.destructibles.length);

    // Walk into the crate's side.
    const start = () => ({ x: crate.x + crate.hx + PLAYER_RADIUS - 0.25, y: 0, z: crate.z });
    const p1 = start();
    const v1 = { x: -6, y: 0, z: 0 };
    resolvePlayerCollisions(p1, v1, PLAYER_RADIUS, PLAYER_HEIGHT, mask);
    expect(p1.x).toBeGreaterThanOrEqual(crate.x + crate.hx + PLAYER_RADIUS - 1e-6);

    mask[crateIdx] = 1;
    const p2 = start();
    const v2 = { x: -6, y: 0, z: 0 };
    resolvePlayerCollisions(p2, v2, PLAYER_RADIUS, PLAYER_HEIGHT, mask);
    expect(p2.x).toBeCloseTo(crate.x + crate.hx + PLAYER_RADIUS - 0.25, 6);
    expect(v2.x).toBe(-6);

    // boolean[] masks are accepted as well
    const boolMask: boolean[] = new Array(arena.destructibles.length).fill(false);
    boolMask[crateIdx] = true;
    const p3 = start();
    resolvePlayerCollisions(p3, { x: -6, y: 0, z: 0 }, PLAYER_RADIUS, PLAYER_HEIGHT, boolMask);
    expect(p3.x).toBeCloseTo(p2.x, 6);
  });

  it('a broken sky-bridge segment lets players fall through', () => {
    const bridgeIdx = arena.destructibles.findIndex((d) => d.kind === 'bridge' && d.y > 5 && d.y < 7);
    const b = arena.destructibles[bridgeIdx];
    const top = b.y + b.hy;
    const mask = new Uint8Array(arena.destructibles.length);

    const p1 = { x: b.x, y: top - 0.1, z: b.z };
    const c1 = resolvePlayerCollisions(p1, { x: 0, y: -3, z: 0 }, PLAYER_RADIUS, PLAYER_HEIGHT, mask);
    expect(c1.grounded).toBe(true);
    expect(p1.y).toBeCloseTo(top, 6);

    mask[bridgeIdx] = 1;
    const p2 = { x: b.x, y: top - 0.1, z: b.z };
    const c2 = resolvePlayerCollisions(p2, { x: 0, y: -3, z: 0 }, PLAYER_RADIUS, PLAYER_HEIGHT, mask);
    expect(c2.grounded).toBe(false);
    expect(p2.y).toBeCloseTo(top - 0.1, 6);
  });
});

describe('arena: jump pads & bounds', () => {
  it('checkJumpPads finds pads only within radius & height tolerance', () => {
    const pad = arena.jumpPads[0];
    expect(checkJumpPads({ x: pad.x, y: pad.y, z: pad.z })).toBe(pad);
    expect(checkJumpPads({ x: pad.x + pad.radius + 2, y: pad.y, z: pad.z })).toBeNull();
    expect(checkJumpPads({ x: pad.x, y: pad.y + 3, z: pad.z })).toBeNull();
  });

  it('isWithinArenaBounds', () => {
    expect(isWithinArenaBounds(0, 0, 0)).toBe(true);
    expect(isWithinArenaBounds(ARENA_HALF_EXTENT + 13, 0, 0)).toBe(false);
    expect(isWithinArenaBounds(0, -25, 0)).toBe(false);
    expect(isWithinArenaBounds(0, 70, 0)).toBe(false);
  });

  it('raycastArenaSurface hits floors, wallrun billboards, ramps, and skips broken destructibles', () => {
    const floorHit = raycastArenaSurface({ x: 12, y: 5, z: -44 }, { x: 0, y: -1, z: 0 }, 20);
    expect(floorHit).not.toBeNull();
    expect(floorHit!.destructibleId).toBe(-1);
    expect(floorHit!.y).toBeCloseTo(0, 4);
    expect(floorHit!.ny).toBeCloseTo(1, 4);

    // Outer giant billboard at x in [-55.5, -53.8], z in [-22, 22] -> static solid (destructibleId === -1)
    const wallHit = raycastArenaSurface({ x: -46, y: 5, z: 0 }, { x: -1, y: 0, z: 0 }, 15);
    expect(wallHit).not.toBeNull();
    expect(wallHit!.destructibleId).toBe(-1);
    expect(wallHit!.x).toBeCloseTo(-53.8, 3);
    expect(wallHit!.nx).toBeCloseTo(1, 4);

    // Inner carvable neon voxel wall at x in [-21.5, -20.1], z in [-24.5, -14.7] -> destructible
    const voxelWallHit = raycastArenaSurface({ x: -15, y: 4, z: -20 }, { x: -1, y: 0, z: 0 }, 15);
    expect(voxelWallHit).not.toBeNull();
    expect(voxelWallHit!.destructibleId).toBeGreaterThanOrEqual(0);
    expect(voxelWallHit!.x).toBeCloseTo(-20.1, 3);
    expect(voxelWallHit!.nx).toBeCloseTo(1, 4);

    // Ramp check
    const r = arena.ramps[0];
    const rampHit = raycastArenaSurface({ x: r.x, y: r.highY + 0.4, z: r.z }, { x: 0, y: -1, z: 0 }, 5);
    expect(rampHit).not.toBeNull();
    expect(rampHit!.y).toBeCloseTo(getRampSurfaceY(r, r.x, r.z), 2);
    expect(rampHit!.ny).toBeGreaterThan(0.5);

    // Destructible block raycast vs brokenMask
    const crateIdx = arena.destructibles.findIndex((d) => d.kind === 'crate' && d.y < 1.5);
    const crate = arena.destructibles[crateIdx];
    const mask = new Uint8Array(arena.destructibles.length);
    const hit1 = raycastArenaSurface({ x: crate.x + 5, y: crate.y, z: crate.z }, { x: -1, y: 0, z: 0 }, 12, mask);
    expect(hit1?.destructibleId).toBe(crate.id);

    mask[crateIdx] = 1;
    const hit2 = raycastArenaSurface({ x: crate.x + 5, y: crate.y, z: crate.z }, { x: -1, y: 0, z: 0 }, 12, mask);
    expect(hit2?.destructibleId ?? -1).not.toBe(crate.id);
  });

  it('includes World Slash + Shield pickups and generous Geometry Dash air orbs', () => {
    expect(arena.pickups.length).toBeGreaterThanOrEqual(5);
    expect(arena.pickups.filter((p) => p.kind === 0)).toHaveLength(1);
    expect(arena.pickups.filter((p) => p.kind === 1).length).toBeGreaterThanOrEqual(4);
    expect(arena.airOrbs.length).toBeGreaterThanOrEqual(16);
    for (const o of arena.airOrbs) {
      expect(o.radius).toBeGreaterThanOrEqual(5.0);
    }

    const orb0 = arena.airOrbs[0];
    expect(checkAirOrbs({ x: orb0.x, y: orb0.y, z: orb0.z })).toBe(orb0);
    expect(checkAirOrbs({ x: orb0.x, y: orb0.y + 40, z: orb0.z })).toBeNull();
  });

  it('zero destructible blocks intersect any ramp AABB', () => {
    for (const d of arena.destructibles) {
      for (const r of arena.ramps) {
        const horizOverlap = Math.abs(d.x - r.x) < d.hx + r.hx && Math.abs(d.z - r.z) < d.hz + r.hz;
        const vertOverlap = d.y - d.hy < r.highY && d.y + d.hy > r.lowY;
        expect(horizOverlap && vertOverlap, `destructible #${d.id} overlaps ramp #${r.id}`).toBe(false);
      }
    }
  });

  it('detects wallrun contact on intact inner voxel walls and loses contact once carved away', () => {
    const pos = { x: -19.65, y: 3.0, z: -15.5 };
    const vel = { x: 0, y: 0, z: -10 };
    const mask = new Uint8Array(arena.destructibles.length);

    const intact = resolvePlayerCollisions(pos, vel, PLAYER_RADIUS, PLAYER_HEIGHT, mask);
    expect(intact.hasWallContact).toBe(true);
    expect(intact.wallNormalX).toBe(1);
    expect(intact.wallPreferred).toBe(true);

    // Break nearby inner wall cubes around x=-20.8, z=-15.5 (away from z=-20.8 perpendicular intersection)
    for (const d of arena.destructibles) {
      if (d.kind === 'wall' && Math.abs(d.x - -20.8) < 1 && Math.abs(d.z - -15.5) < 3) {
        mask[d.id] = 1;
      }
    }
    const carved = resolvePlayerCollisions({ ...pos }, { ...vel }, PLAYER_RADIUS, PLAYER_HEIGHT, mask);
    expect(carved.hasWallContact).toBe(false);
  });

  it('all solids, destructibles, and ramps have strictly positive half-extents', () => {
    for (const s of arena.solids) {
      expect(s.hx).toBeGreaterThan(0);
      expect(s.hy).toBeGreaterThan(0);
      expect(s.hz).toBeGreaterThan(0);
    }
    for (const d of arena.destructibles) {
      expect(d.hx).toBeGreaterThan(0);
      expect(d.hy).toBeGreaterThan(0);
      expect(d.hz).toBeGreaterThan(0);
    }
    for (const r of arena.ramps) {
      expect(r.hx).toBeGreaterThan(0);
      expect(r.hy).toBeGreaterThan(0);
      expect(r.hz).toBeGreaterThan(0);
    }
  });

  it('blocks players horizontally on ramp back/side walls without teleporting to the top', () => {
    // 1. Tall back wall of outer launch ramp (x in [18, 26], highY = 3.8 at x = 26)
    const backPos = { x: 26.2, y: 0, z: 0 };
    const backVel = { x: -10, y: 0, z: 0 };
    resolvePlayerCollisions(backPos, backVel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(backPos.y).toBeCloseTo(0, 4);
    expect(backPos.x).toBeGreaterThanOrEqual(26 + PLAYER_RADIUS - 1e-4);
    expect(backVel.x).toBe(0);

    // 2. Side wall under West corner ramp (x in [-28, -16], z in [-41.5, -34.5])
    const westSidePos = { x: -22, y: 0, z: -34.2 };
    const westSideVel = { x: 0, y: 0, z: -10 };
    resolvePlayerCollisions(westSidePos, westSideVel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(westSidePos.y).toBeCloseTo(0, 4);
    expect(westSidePos.z).toBeGreaterThanOrEqual(-34.5 + PLAYER_RADIUS - 1e-4);
    expect(westSideVel.z).toBe(0);

    // 3. Side wall under East corner ramp (x in [16, 28], z in [-41.5, -34.5] - previously had hx = -6)
    const eastSidePos = { x: 22, y: 0, z: -34.2 };
    const eastSideVel = { x: 0, y: 0, z: -10 };
    resolvePlayerCollisions(eastSidePos, eastSideVel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(eastSidePos.y).toBeCloseTo(0, 4);
    expect(eastSidePos.z).toBeGreaterThanOrEqual(-34.5 + PLAYER_RADIUS - 1e-4);
    expect(eastSideVel.z).toBe(0);
  });

  it('smoothly climbs both West and East corner ramps from the low end', () => {
    const westClimbPos = { x: -16.5, y: 0, z: -38 };
    const westClimbVel = { x: -8, y: 0, z: 0 };
    const westRes = resolvePlayerCollisions(westClimbPos, westClimbVel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(westRes.onRamp).toBe(true);
    expect(westClimbPos.y).toBeGreaterThan(0.2);

    const eastClimbPos = { x: 16.5, y: 0, z: -38 };
    const eastClimbVel = { x: 8, y: 0, z: 0 };
    const eastRes = resolvePlayerCollisions(eastClimbPos, eastClimbVel, PLAYER_RADIUS, PLAYER_HEIGHT);
    expect(eastRes.onRamp).toBe(true);
    expect(eastClimbPos.y).toBeGreaterThan(0.2);
  });

  it('subdivides destructible sky-bridges into carvable <= 1.6m voxel tiles clear of ramps', () => {
    const bridges = arena.destructibles.filter((d) => d.kind === 'bridge');
    expect(bridges.length).toBeGreaterThanOrEqual(100);
    for (const b of bridges) {
      expect(b.hx * 2).toBeLessThanOrEqual(1.61);
      expect(b.hz * 2).toBeLessThanOrEqual(1.61);
      expect(b.hx).toBeGreaterThan(PLAYER_RADIUS);
      expect(b.hz).toBeGreaterThan(PLAYER_RADIUS);
    }
  });
});
