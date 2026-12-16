import {
  ARENA_HALF_EXTENT,
  PLAYER_RADIUS,
} from './constants.js';

export type SolidKind = 'floor' | 'wall' | 'wallrun' | 'platform' | 'pillar' | 'rail';
export type DestructibleKind = 'crate' | 'glass' | 'pillar' | 'bridge' | 'core';

export interface SolidBox {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly hx: number;
  readonly hy: number;
  readonly hz: number;
  readonly kind: SolidKind;
  readonly neonColor: number;
}

export interface Ramp {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly hx: number;
  readonly hy: number;
  readonly hz: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly lowY: number;
  readonly highY: number;
  readonly neonColor: number;
}

export interface JumpPad {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly boostY: number;
  readonly boostFwd: number;
}

export interface DestructibleDef {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly hx: number;
  readonly hy: number;
  readonly hz: number;
  readonly maxHp: number;
  readonly kind: DestructibleKind;
  readonly color: number;
}

export interface SpawnPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
}

export interface ArenaData {
  readonly solids: readonly SolidBox[];
  readonly ramps: readonly Ramp[];
  readonly jumpPads: readonly JumpPad[];
  readonly destructibles: readonly DestructibleDef[];
  readonly spawns: readonly SpawnPoint[];
}

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface CollisionResult {
  grounded: boolean;
  onRamp: boolean;
  rampNormalX: number;
  rampNormalY: number;
  rampNormalZ: number;
  hasWallContact: boolean;
  wallNormalX: number;
  wallNormalZ: number;
  wallPreferred: boolean;
  hitCeiling: boolean;
}

let cachedArena: ArenaData | null = null;

function buildArenaData(): ArenaData {
  const solids: SolidBox[] = [];
  const ramps: Ramp[] = [];
  const jumpPads: JumpPad[] = [];
  const destructibles: DestructibleDef[] = [];

  let sId = 0;
  let rId = 0;
  let jId = 0;
  let dId = 0;

  const addBox = (
    x: number,
    y: number,
    z: number,
    hx: number,
    hy: number,
    hz: number,
    kind: SolidKind,
    neonColor = 0x00f5ff
  ) => {
    solids.push({ id: sId++, x, y, z, hx, hy, hz, kind, neonColor });
  };

  // Convenience: specify min/max coordinates
  const addBoxMinMax = (
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    kind: SolidKind,
    neonColor = 0x00f5ff
  ) => {
    addBox(
      (minX + maxX) * 0.5,
      (minY + maxY) * 0.5,
      (minZ + maxZ) * 0.5,
      (maxX - minX) * 0.5,
      (maxY - minY) * 0.5,
      (maxZ - minZ) * 0.5,
      kind,
      neonColor
    );
  };

  const addRamp = (
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    lowY: number,
    highY: number,
    dirX: number,
    dirZ: number,
    neonColor = 0x00f5ff
  ) => {
    const cx = (minX + maxX) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const hx = (maxX - minX) * 0.5;
    const hz = (maxZ - minZ) * 0.5;
    const hy = (highY - lowY) * 0.5;
    ramps.push({
      id: rId++,
      x: cx,
      y: lowY + hy,
      z: cz,
      hx,
      hy,
      hz,
      dirX,
      dirZ,
      lowY,
      highY,
      neonColor,
    });
  };

  const addPad = (x: number, y: number, z: number, radius = 2.1, boostY = 21, boostFwd = 10) => {
    jumpPads.push({ id: jId++, x, y, z, radius, boostY, boostFwd });
  };

  const addDestructible = (
    x: number,
    y: number,
    z: number,
    hx: number,
    hy: number,
    hz: number,
    kind: DestructibleKind
  ) => {
    const hpMap: Record<DestructibleKind, number> = {
      crate: 40,
      glass: 25,
      pillar: 70,
      bridge: 55,
      core: 30,
    };
    const colorMap: Record<DestructibleKind, number> = {
      crate: 0xffb800,
      glass: 0x00f5ff,
      pillar: 0xa855f7,
      bridge: 0x3b82f6,
      core: 0xff2a85,
    };
    destructibles.push({
      id: dId++,
      x,
      y,
      z,
      hx,
      hy,
      hz,
      maxHp: hpMap[kind],
      kind,
      color: colorMap[kind],
    });
  };

  // 1. Main Rooftop Floor (y = 0 top)
  addBoxMinMax(-ARENA_HALF_EXTENT, -2.5, -ARENA_HALF_EXTENT, ARENA_HALF_EXTENT, 0, ARENA_HALF_EXTENT, 'floor', 0x00f5ff);

  // Lower outer neon catwalks on 4 sides (recovery ledges / risky flanking routes)
  addBoxMinMax(-32, -3.5, -62, 32, -2.2, -57.5, 'platform', 0xff2a85);
  addBoxMinMax(-32, -3.5, 57.5, 32, -2.2, 62, 'platform', 0xff2a85);
  addBoxMinMax(-62, -3.5, -32, -57.5, -2.2, 32, 'platform', 0x00f5ff);
  addBoxMinMax(57.5, -3.5, -32, 62, -2.2, 32, 'platform', 0x00f5ff);

  // 2. Low perimeter safety rails with generous gaps for knockback kills & sky-dives
  const railSegments: [number, number, number, number][] = [
    [-56, -57.6, -24, -56.6],
    [24, -57.6, 56, -56.6],
    [-56, 56.6, -24, 57.6],
    [24, 56.6, 56, 57.6],
    [-57.6, -56, -56.6, -24],
    [-57.6, 24, -56.6, 56],
    [56.6, -56, 57.6, -24],
    [56.6, 24, 57.6, 56],
  ];
  for (const [x1, z1, x2, z2] of railSegments) {
    addBoxMinMax(x1, 0, z1, x2, 1.3, z2, 'rail', 0xff2a85);
  }

  // 3. Central Cyber Plaza Dais (y = 0..1.6) + 4 inward skatepark ramps
  addBoxMinMax(-9, 0, -9, 9, 1.6, 9, 'platform', 0x00f5ff);
  // Central floating Pixel Halo Ring platform high above plaza (y = 11.5..12.3)
  addBoxMinMax(-5.5, 11.5, -5.5, 5.5, 12.3, 5.5, 'platform', 0xff2a85);

  // 4 Ramps onto Central Dais
  addRamp(-4.5, 9, 4.5, 16, 0, 1.6, 0, -1, 0x00f5ff); // South -> North up
  addRamp(-4.5, -16, 4.5, -9, 0, 1.6, 0, 1, 0x00f5ff); // North -> South up
  addRamp(9, -4.5, 16, 4.5, 0, 1.6, -1, 0, 0x00f5ff); // East -> West up
  addRamp(-16, -4.5, -9, 4.5, 0, 1.6, 1, 0, 0x00f5ff); // West -> East up

  // 4. Outer Skatepark Launch Ramps (launch outward/diagonal toward wallrun billboards & corner towers)
  addRamp(-26, -4, -18, 4, 0, 3.8, -1, 0, 0x39ff14);
  addRamp(18, -4, 26, 4, 0, 3.8, 1, 0, 0x39ff14);
  addRamp(-4, -26, 4, -18, 0, 3.8, 0, -1, 0x39ff14);
  addRamp(-4, 18, 4, 26, 0, 3.8, 0, 1, 0x39ff14);

  // 4 Diagonal-feel outer quarter ramps near perimeter aiming back inward
  addRamp(-48, -5, -40, 5, 0, 4.2, 1, 0, 0xffb800);
  addRamp(40, -5, 48, 5, 0, 4.2, -1, 0, 0xffb800);
  addRamp(-5, -48, 5, -40, 0, 4.2, 0, 1, 0xffb800);
  addRamp(-5, 40, 5, 48, 0, 4.2, 0, -1, 0xffb800);

  // 5. Wallrun Neon Billboards (long vertical panels for chaining wallruns across the arena!)
  // Inner cardinal wallrun channels
  addBoxMinMax(-21.5, 1.0, -28, -20.1, 8.5, -12, 'wallrun', 0x00f5ff);
  addBoxMinMax(20.1, 1.0, -28, 21.5, 8.5, -12, 'wallrun', 0xff2a85);
  addBoxMinMax(-21.5, 1.0, 12, -20.1, 8.5, 28, 'wallrun', 0xff2a85);
  addBoxMinMax(20.1, 1.0, 12, 21.5, 8.5, 28, 'wallrun', 0x00f5ff);

  addBoxMinMax(-28, 1.0, -21.5, -12, 8.5, -20.1, 'wallrun', 0xa855f7);
  addBoxMinMax(12, 1.0, -21.5, 28, 8.5, -20.1, 'wallrun', 0x39ff14);
  addBoxMinMax(-28, 1.0, 20.1, -12, 8.5, 21.5, 'wallrun', 0x39ff14);
  addBoxMinMax(12, 1.0, 20.1, 28, 8.5, 21.5, 'wallrun', 0xa855f7);

  // Outer perimeter giant holographic billboards (soaring sky wallruns!)
  addBoxMinMax(-22, 1.5, -55.5, 22, 13.5, -53.8, 'wallrun', 0x00f5ff);
  addBoxMinMax(-22, 1.5, 53.8, 22, 13.5, 55.5, 'wallrun', 0xff2a85);
  addBoxMinMax(-55.5, 1.5, -22, -53.8, 13.5, 22, 'wallrun', 0xa855f7);
  addBoxMinMax(53.8, 1.5, -22, 55.5, 13.5, 22, 'wallrun', 0x39ff14);

  // 6. 4 Corner Rooftop Towers (multi-tier decks at y=6.5 and y=13, plus structural pillars)
  const corners: [number, number, number][] = [
    [-38, -38, 0x00f5ff],
    [38, -38, 0xff2a85],
    [-38, 38, 0xa855f7],
    [38, 38, 0x39ff14],
  ];
  for (const [cx, cz, col] of corners) {
    // Mid deck (y = 5.6..6.5)
    addBoxMinMax(cx - 10, 5.6, cz - 10, cx + 10, 6.5, cz + 10, 'platform', col);
    // Upper tower deck (y = 12.2..13.0)
    addBoxMinMax(cx - 5.5, 12.2, cz - 5.5, cx + 5.5, 13.0, cz + 5.5, 'platform', col);
    // 4 Corner support pillars holding up decks
    for (const ox of [-8.5, 8.5]) {
      for (const oz of [-8.5, 8.5]) {
        addBoxMinMax(cx + ox - 0.9, 0, cz + oz - 0.9, cx + ox + 0.9, 5.6, cz + oz + 0.9, 'pillar', col);
      }
    }
    // Central tower column up to top deck
    addBoxMinMax(cx - 1.5, 6.5, cz - 1.5, cx + 1.5, 12.2, cz + 1.5, 'wall', col);

    // Ramp leading up from outer flank toward corner mid-deck
    const signX = cx < 0 ? 1 : -1;
    const signZ = cz < 0 ? 1 : -1;
    // Ramp along X into mid deck
    addRamp(
      cx + signX * 10,
      cz - 3.5,
      cx + signX * 22,
      cz + 3.5,
      0,
      6.5,
      -signX,
      0,
      col
    );
    // Wallrun fin outside the corner
    addBoxMinMax(
      cx + (cx < 0 ? -15 : 13.5),
      2,
      cz - 9,
      cx + (cx < 0 ? -13.5 : 15),
      13.5,
      cz + 9,
      'wallrun',
      col
    );
    // Jump pad near corner base to boost onto upper deck or central halo
    addPad(cx + signX * 5.5, 0, cz + signZ * 12.5, 2.2, 22, 9);
  }

  // 4 Mid-Ring Cardinal Overlook Decks (y = 6.5)
  const midDecks: [number, number, number, number, number][] = [
    [0, -34, 7.5, 4.5, 0x00f5ff],
    [0, 34, 7.5, 4.5, 0xff2a85],
    [-34, 0, 4.5, 7.5, 0xa855f7],
    [34, 0, 4.5, 7.5, 0x39ff14],
  ];
  for (const [mx, mz, mhx, mhz, col] of midDecks) {
    addBox(mx, 6.1, mz, mhx, 0.45, mhz, 'platform', col);
    // 2 support legs
    addBox(mx - mhx * 0.7, 2.8, mz - mhz * 0.7, 0.75, 2.8, 0.75, 'pillar', col);
    addBox(mx + mhx * 0.7, 2.8, mz + mhz * 0.7, 0.75, 2.8, 0.75, 'pillar', col);
  }

  // 2 High Launch Jump Pads near central plaza corners
  addPad(-14, 0, -14, 2.0, 21.5, 11);
  addPad(14, 0, 14, 2.0, 21.5, 11);

  // =========================================================================
  // DESTRUCTIBLE VOXEL STRUCTURES (~150 blocks, IDs 0..N-1)
  // =========================================================================

  // A. Central Floating Voxel Cursor Monument (above central dais, y = 2.6..9.4)
  // Pixel cursor arrow silhouette floating over center + explosive core inside!
  const monumentBlocks: [number, number, number, DestructibleKind][] = [
    [0, 5.0, 0, 'core'],
    [-1.4, 4.0, 0, 'glass'],
    [1.4, 4.0, 0, 'glass'],
    [0, 4.0, -1.4, 'glass'],
    [0, 4.0, 1.4, 'glass'],
    [-2.4, 6.2, 0, 'bridge'],
    [2.4, 6.2, 0, 'bridge'],
    [0, 6.2, -2.4, 'bridge'],
    [0, 6.2, 2.4, 'bridge'],
    [0, 7.8, 0, 'core'],
    [-1.4, 7.8, 0, 'pillar'],
    [1.4, 7.8, 0, 'pillar'],
    [0, 13.3, 0, 'core'], // On top of central halo!
  ];
  for (const [bx, by, bz, kind] of monumentBlocks) {
    const isCore = kind === 'core';
    addDestructible(bx, by, bz, isCore ? 0.85 : 0.7, isCore ? 0.85 : 0.7, isCore ? 0.85 : 0.7, kind);
  }

  // B. Destructible Sky-Bridges connecting Corner Towers to Mid-Ring Overlook Decks (y = 6.25)
  // Along Z = ±35 between x = -28..-8 and x = 8..28
  for (const sz of [-35, 35]) {
    for (let x = -26; x <= -10; x += 4) {
      addDestructible(x, 6.25, sz, 1.9, 0.35, 2.1, 'bridge');
    }
    for (let x = 10; x <= 26; x += 4) {
      addDestructible(x, 6.25, sz, 1.9, 0.35, 2.1, 'bridge');
    }
    // Explosive core in the middle of bridge flanks!
    addDestructible(-18, 7.4, sz, 0.8, 0.8, 0.8, 'core');
    addDestructible(18, 7.4, sz, 0.8, 0.8, 0.8, 'core');
  }
  // Along X = ±35 between z = -28..-8 and z = 8..28
  for (const sx of [-35, 35]) {
    for (let z = -26; z <= -10; z += 4) {
      addDestructible(sx, 6.25, z, 2.1, 0.35, 1.9, 'bridge');
    }
    for (let z = 10; z <= 26; z += 4) {
      addDestructible(sx, 6.25, z, 2.1, 0.35, 1.9, 'bridge');
    }
    addDestructible(sx, 7.4, -18, 0.8, 0.8, 0.8, 'core');
    addDestructible(sx, 7.4, 18, 0.8, 0.8, 0.8, 'core');
  }

  // C. High-altitude Sky-Bridge Cross over Central Halo (y = 12.1)
  for (const sign of [-1, 1]) {
    for (let k = 8; k <= 28; k += 4) {
      addDestructible(sign * k, 12.1, sign * k, 1.8, 0.35, 1.8, 'bridge');
    }
  }

  // D. Plaza & Ring Destructible Cargo Crates, Glass Barriers & Pillars
  const cratePositions: [number, number, number][] = [
    [-7, 2.4, -7],
    [7, 2.4, -7],
    [-7, 2.4, 7],
    [7, 2.4, 7],
    [-16, 0.9, 10],
    [-16, 2.6, 10],
    [16, 0.9, -10],
    [16, 2.6, -10],
    [10, 0.9, 16],
    [-10, 0.9, -16],
    [-28, 0.9, -10],
    [-28, 0.9, 10],
    [28, 0.9, -10],
    [28, 0.9, 10],
    [-10, 0.9, -28],
    [10, 0.9, -28],
    [-10, 0.9, 28],
    [10, 0.9, 28],
    [-46, 0.9, -20],
    [-46, 0.9, 20],
    [46, 0.9, -20],
    [46, 0.9, 20],
    [-20, 0.9, -46],
    [20, 0.9, -46],
    [-20, 0.9, 46],
    [20, 0.9, 46],
  ];
  for (const [cx, cy, cz] of cratePositions) {
    addDestructible(cx, cy, cz, 0.9, 0.9, 0.9, 'crate');
  }

  // Glass Shield Walls on Mid-Ring & Corner Decks (super fun to shatter through during dashes!)
  const glassWalls: [number, number, number, number, number, number][] = [
    [-25, 1.75, 0, 0.3, 1.75, 2.5],
    [25, 1.75, 0, 0.3, 1.75, 2.5],
    [0, 1.75, -25, 2.5, 1.75, 0.3],
    [0, 1.75, 25, 2.5, 1.75, 0.3],
    [-38, 8.2, -31, 2.8, 1.6, 0.3],
    [38, 8.2, -31, 2.8, 1.6, 0.3],
    [-38, 8.2, 31, 2.8, 1.6, 0.3],
    [38, 8.2, 31, 2.8, 1.6, 0.3],
    [-31, 8.2, -38, 0.3, 1.6, 2.8],
    [31, 8.2, -38, 0.3, 1.6, 2.8],
    [-31, 8.2, 38, 0.3, 1.6, 2.8],
    [31, 8.2, 38, 0.3, 1.6, 2.8],
  ];
  for (const [gx, gy, gz, hx, hy, hz] of glassWalls) {
    addDestructible(gx, gy, gz, hx, hy, hz, 'glass');
  }

  // Destructible Neon Pillars on outer ring + explosive cores beside crates
  const pillarPositions: [number, number, number][] = [
    [-13, 2.2, 0],
    [13, 2.2, 0],
    [0, 2.2, -13],
    [0, 2.2, 13],
    [-30, 2.2, -24],
    [30, 2.2, -24],
    [-30, 2.2, 24],
    [30, 2.2, 24],
    [-24, 2.2, -30],
    [24, 2.2, -30],
    [-24, 2.2, 30],
    [24, 2.2, 30],
  ];
  for (const [px, py, pz] of pillarPositions) {
    addDestructible(px, py, pz, 0.85, 2.2, 0.85, 'pillar');
  }

  // Extra ground-level Explosive Energy Cores near high-traffic routes
  const extraCores: [number, number, number][] = [
    [-26, 1.0, -26],
    [26, 1.0, -26],
    [-26, 1.0, 26],
    [26, 1.0, 26],
    [0, 7.6, -34],
    [0, 7.6, 34],
  ];
  for (const [ex, ey, ez] of extraCores) {
    addDestructible(ex, ey, ez, 0.85, 0.85, 0.85, 'core');
  }

  // 7. 12 Well-Spaced Spawn Points facing toward center
  const rawSpawns: [number, number, number][] = [
    [-51, 0.2, -51],
    [51, 0.2, -51],
    [-51, 0.2, 51],
    [51, 0.2, 51],
    [0, 0.2, -49],
    [0, 0.2, 49],
    [-49, 0.2, 0],
    [49, 0.2, 0],
    [-33.5, 6.6, -33.5],
    [33.5, 6.6, -33.5],
    [-33.5, 6.6, 33.5],
    [33.5, 6.6, 33.5],
  ];
  const spawns: SpawnPoint[] = rawSpawns.map(([x, y, z]) => ({
    x,
    y,
    z,
    // Look toward (0, y, 0): forward vector is (-sin(yaw), 0, -cos(yaw))
    yaw: Math.atan2(x, z),
  }));

  return { solids, ramps, jumpPads, destructibles, spawns };
}

export function getArenaData(): ArenaData {
  if (!cachedArena) {
    cachedArena = buildArenaData();
  }
  return cachedArena;
}

export function getRampSurfaceY(ramp: Ramp, px: number, pz: number): number {
  const minX = ramp.x - ramp.hx;
  const maxX = ramp.x + ramp.hx;
  const minZ = ramp.z - ramp.hz;
  const maxZ = ramp.z + ramp.hz;

  let t = 0;
  if (Math.abs(ramp.dirX) > Math.abs(ramp.dirZ)) {
    const span = maxX - minX || 1;
    t = ramp.dirX > 0 ? (px - minX) / span : (maxX - px) / span;
  } else {
    const span = maxZ - minZ || 1;
    t = ramp.dirZ > 0 ? (pz - minZ) / span : (maxZ - pz) / span;
  }
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return ramp.lowY + t * (ramp.highY - ramp.lowY);
}

export function checkJumpPads(pos: Vec3Like, radius = PLAYER_RADIUS): JumpPad | null {
  const { jumpPads } = getArenaData();
  for (let i = 0; i < jumpPads.length; i++) {
    const pad = jumpPads[i];
    const dx = pos.x - pad.x;
    const dz = pos.z - pad.z;
    const dy = Math.abs(pos.y - pad.y);
    const maxR = pad.radius + radius * 0.5;
    if (dy <= 1.25 && dx * dx + dz * dz <= maxR * maxR) {
      return pad;
    }
  }
  return null;
}

export function isWithinArenaBounds(x: number, y: number, z: number): boolean {
  return (
    Math.abs(x) <= ARENA_HALF_EXTENT + 12 &&
    Math.abs(z) <= ARENA_HALF_EXTENT + 12 &&
    y >= -20 &&
    y <= 60
  );
}

function resolveBoxAABB(
  pos: Vec3Like,
  vel: Vec3Like,
  radius: number,
  height: number,
  bx: number,
  by: number,
  bz: number,
  hx: number,
  hy: number,
  hz: number,
  out: CollisionResult
): void {
  const dx = pos.x - bx;
  const px = hx + radius - Math.abs(dx);
  if (px <= 0) return;

  const dz = pos.z - bz;
  const pz = hz + radius - Math.abs(dz);
  if (pz <= 0) return;

  const boxTop = by + hy;
  const boxBottom = by - hy;
  const playerTop = pos.y + height;

  // Keep grounded contact stable on flat tops without flickering frame-to-frame
  if (pos.y >= boxTop - 0.001 && pos.y <= boxTop + 0.015 && vel.y <= 0.05) {
    pos.y = boxTop;
    if (vel.y < 0) vel.y = 0;
    out.grounded = true;
    return;
  }

  if (pos.y >= boxTop || playerTop <= boxBottom) return;

  const penTop = boxTop - pos.y;
  const penBottom = playerTop - boxBottom;
  const py = penTop < penBottom ? penTop : penBottom;

  // Step-up grace for low curbs / platforms when moving horizontally
  if (penTop > 0 && penTop <= 0.36 && vel.y <= 3 && (px < py || pz < py)) {
    pos.y = boxTop;
    if (vel.y < 0) vel.y = 0;
    out.grounded = true;
    return;
  }

  if (py <= px && py <= pz) {
    if (penTop <= penBottom) {
      pos.y = boxTop;
      if (vel.y < 0) vel.y = 0;
      out.grounded = true;
    } else {
      pos.y = boxBottom - height;
      if (vel.y > 0) vel.y = 0;
      out.hitCeiling = true;
    }
  } else if (px < pz) {
    const sign = dx >= 0 ? 1 : -1;
    pos.x += sign * px;
    if (vel.x * sign < 0) vel.x = 0;
  } else {
    const sign = dz >= 0 ? 1 : -1;
    pos.z += sign * pz;
    if (vel.z * sign < 0) vel.z = 0;
  }
}

export function resolvePlayerCollisions(
  pos: Vec3Like,
  vel: Vec3Like,
  radius: number,
  height: number,
  brokenMask?: Uint8Array | readonly boolean[]
): CollisionResult {
  const arena = getArenaData();
  const out: CollisionResult = {
    grounded: false,
    onRamp: false,
    rampNormalX: 0,
    rampNormalY: 1,
    rampNormalZ: 0,
    hasWallContact: false,
    wallNormalX: 0,
    wallNormalZ: 0,
    wallPreferred: false,
    hitCeiling: false,
  };

  // 2 passes for crisp corner resolution
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < arena.solids.length; i++) {
      const b = arena.solids[i];
      resolveBoxAABB(pos, vel, radius, height, b.x, b.y, b.z, b.hx, b.hy, b.hz, out);
    }

    for (let i = 0; i < arena.destructibles.length; i++) {
      if (brokenMask && brokenMask[i]) continue;
      const d = arena.destructibles[i];
      resolveBoxAABB(pos, vel, radius, height, d.x, d.y, d.z, d.hx, d.hy, d.hz, out);
    }

    // Ramps
    for (let i = 0; i < arena.ramps.length; i++) {
      const r = arena.ramps[i];
      const pad = radius * 0.45;
      if (
        pos.x < r.x - r.hx - pad ||
        pos.x > r.x + r.hx + pad ||
        pos.z < r.z - r.hz - pad ||
        pos.z > r.z + r.hz + pad
      ) {
        continue;
      }

      const surfaceY = getRampSurfaceY(r, pos.x, pos.z);
      if (pos.y <= surfaceY + 0.16 && pos.y >= r.lowY - 0.6 && vel.y <= 5.5) {
        pos.y = surfaceY;
        if (vel.y < 0) vel.y = 0;
        out.grounded = true;
        out.onRamp = true;

        const runSpan = Math.abs(r.dirX) > Math.abs(r.dirZ) ? r.hx * 2 : r.hz * 2;
        const rise = r.highY - r.lowY;
        const len = Math.hypot(rise, runSpan) || 1;
        out.rampNormalX = (-r.dirX * rise) / len;
        out.rampNormalY = runSpan / len;
        out.rampNormalZ = (-r.dirZ * rise) / len;
      } else if (pos.y < surfaceY - 0.35 && pos.y + height > r.lowY) {
        // Side / back wall push-out if walking under/into tall end of ramp
        resolveBoxAABB(
          pos,
          vel,
          radius,
          height,
          r.x,
          (r.lowY + surfaceY) * 0.5,
          r.z,
          r.hx,
          Math.max(0.1, (surfaceY - r.lowY) * 0.5),
          r.hz,
          out
        );
      }
    }
  }

  // Wallrun contact detection when airborne (or near tall walls)
  const probeExpand = radius + 0.34;
  let bestDist = Infinity;
  for (let i = 0; i < arena.solids.length; i++) {
    const b = arena.solids[i];
    if (b.kind === 'floor' || b.kind === 'rail') continue;
    // Must be reasonably tall to wallrun on
    if (b.hy < 1.2) continue;
    const boxTop = b.y + b.hy;
    const boxBottom = b.y - b.hy;
    if (pos.y + height * 0.7 < boxBottom || pos.y + 0.25 > boxTop) continue;

    const dx = pos.x - b.x;
    const dz = pos.z - b.z;
    const px = b.hx + probeExpand - Math.abs(dx);
    const pz = b.hz + probeExpand - Math.abs(dz);
    if (px <= 0 || pz <= 0) continue;

    let nx = 0;
    let nz = 0;
    let dist = 0;
    if (px < pz) {
      nx = dx >= 0 ? 1 : -1;
      dist = Math.abs(dx) - b.hx;
    } else {
      nz = dz >= 0 ? 1 : -1;
      dist = Math.abs(dz) - b.hz;
    }

    const isPreferred = b.kind === 'wallrun';
    // Prefer dedicated wallrun surfaces or closer wall
    const score = dist - (isPreferred ? 0.25 : 0);
    if (score < bestDist) {
      bestDist = score;
      out.hasWallContact = true;
      out.wallNormalX = nx;
      out.wallNormalZ = nz;
      out.wallPreferred = isPreferred;
    }
  }

  return out;
}
