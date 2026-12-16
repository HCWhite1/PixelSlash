import {
  ARENA_HALF_EXTENT,
  PLAYER_RADIUS,
  PickupKind,
} from './constants.js';

export type SolidKind = 'floor' | 'wall' | 'wallrun' | 'platform' | 'pillar' | 'rail';
export type DestructibleKind = 'crate' | 'glass' | 'pillar' | 'bridge' | 'core' | 'wall';
export type AirOrbKind = 'jump' | 'dash' | 'boost';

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

export const CENTER_SPAWNS: readonly SpawnPoint[] = [
  { x: 0, y: 1.7, z: 6.5, yaw: 0 },
  { x: 0, y: 1.7, z: -6.5, yaw: Math.PI },
  { x: 6.5, y: 1.7, z: 0, yaw: Math.PI / 2 },
  { x: -6.5, y: 1.7, z: 0, yaw: -Math.PI / 2 },
];

export interface PickupSpawn {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly kind: PickupKind;
}

export interface AirOrb {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly kind: AirOrbKind;
  readonly color: number;
}

export interface ArenaData {
  readonly solids: readonly SolidBox[];
  readonly ramps: readonly Ramp[];
  readonly jumpPads: readonly JumpPad[];
  readonly destructibles: readonly DestructibleDef[];
  readonly spawns: readonly SpawnPoint[];
  readonly pickups: readonly PickupSpawn[];
  readonly airOrbs: readonly AirOrb[];
  readonly gridMin: number;
  readonly gridCellSize: number;
  readonly gridDim: number;
  readonly gridCellStart: Int32Array;
  readonly gridIndices: Int32Array;
  readonly adjNeighbors: Int32Array;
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
  const pickups: PickupSpawn[] = [];
  const airOrbs: AirOrb[] = [];

  let sId = 0;
  let rId = 0;
  let jId = 0;
  let dId = 0;
  let pId = 0;
  let oId = 0;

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

  // Convenience: specify min/max coordinates (order-independent)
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
    const x0 = Math.min(minX, maxX);
    const x1 = Math.max(minX, maxX);
    const y0 = Math.min(minY, maxY);
    const y1 = Math.max(minY, maxY);
    const z0 = Math.min(minZ, maxZ);
    const z1 = Math.max(minZ, maxZ);
    addBox(
      (x0 + x1) * 0.5,
      (y0 + y1) * 0.5,
      (z0 + z1) * 0.5,
      (x1 - x0) * 0.5,
      (y1 - y0) * 0.5,
      (z1 - z0) * 0.5,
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
    const x0 = Math.min(minX, maxX);
    const x1 = Math.max(minX, maxX);
    const z0 = Math.min(minZ, maxZ);
    const z1 = Math.max(minZ, maxZ);
    const cx = (x0 + x1) * 0.5;
    const cz = (z0 + z1) * 0.5;
    const hx = (x1 - x0) * 0.5;
    const hz = (z1 - z0) * 0.5;
    const hy = Math.abs(highY - lowY) * 0.5;
    ramps.push({
      id: rId++,
      x: cx,
      y: Math.min(lowY, highY) + hy,
      z: cz,
      hx,
      hy,
      hz,
      dirX,
      dirZ,
      lowY: Math.min(lowY, highY),
      highY: Math.max(lowY, highY),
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
    kind: DestructibleKind,
    customColor?: number
  ) => {
    const hpMap: Record<DestructibleKind, number> = {
      crate: 30,
      glass: 20,
      pillar: 65,
      bridge: 45,
      core: 25,
      wall: 55,
    };
    const colorMap: Record<DestructibleKind, number> = {
      crate: 0xffb800,
      glass: 0x00f5ff,
      pillar: 0xa855f7,
      bridge: 0x3b82f6,
      core: 0xff2a85,
      wall: 0x1e2b4d,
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
      color: customColor ?? colorMap[kind],
    });
  };

  const overlapsAnyRamp = (x: number, y: number, z: number, hx: number, hy: number, hz: number): boolean => {
    const hPad = 0.3;
    for (let i = 0; i < ramps.length; i++) {
      const r = ramps[i];
      if (
        Math.abs(x - r.x) < hx + r.hx + hPad &&
        Math.abs(z - r.z) < hz + r.hz + hPad &&
        y - hy < r.highY + 0.35 &&
        y + hy > r.lowY - 0.1
      ) {
        return true;
      }
    }
    return false;
  };

  const overlapsAnyDestructible = (x: number, y: number, z: number, hx: number, hy: number, hz: number): boolean => {
    for (let i = 0; i < destructibles.length; i++) {
      const d = destructibles[i];
      if (
        Math.abs(x - d.x) < hx + d.hx - 0.05 &&
        Math.abs(y - d.y) < hy + d.hy - 0.05 &&
        Math.abs(z - d.z) < hz + d.hz - 0.05
      ) {
        return true;
      }
    }
    return false;
  };

  const addVoxelVolume = (
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    cubeSize: number,
    kind: DestructibleKind,
    customColor?: number
  ) => {
    const x0 = Math.min(minX, maxX);
    const x1 = Math.max(minX, maxX);
    const y0 = Math.min(minY, maxY);
    const y1 = Math.max(minY, maxY);
    const z0 = Math.min(minZ, maxZ);
    const z1 = Math.max(minZ, maxZ);

    const nx = Math.max(1, Math.round((x1 - x0) / cubeSize));
    const ny = Math.max(1, Math.round((y1 - y0) / cubeSize));
    const nz = Math.max(1, Math.round((z1 - z0) / cubeSize));
    const sx = (x1 - x0) / nx;
    const sy = (y1 - y0) / ny;
    const sz = (z1 - z0) / nz;
    const hx = sx * 0.5;
    const hy = sy * 0.5;
    const hz = sz * 0.5;

    for (let iy = 0; iy < ny; iy++) {
      const cy = y0 + (iy + 0.5) * sy;
      for (let ix = 0; ix < nx; ix++) {
        const cx = x0 + (ix + 0.5) * sx;
        for (let iz = 0; iz < nz; iz++) {
          const cz = z0 + (iz + 0.5) * sz;
          if (overlapsAnyRamp(cx, cy, cz, hx, hy, hz)) continue;
          if (overlapsAnyDestructible(cx, cy, cz, hx, hy, hz)) continue;
          addDestructible(cx, cy, cz, hx, hy, hz, kind, customColor);
        }
      }
    }
  };

  // 1. Main Rooftop Floor (y = 0 top)
  addBoxMinMax(-ARENA_HALF_EXTENT, -2.5, -ARENA_HALF_EXTENT, ARENA_HALF_EXTENT, 0, ARENA_HALF_EXTENT, 'floor', 0x00f5ff);

  // Lower outer neon catwalks on 4 sides (recovery ledges / risky flanking routes)
  addBoxMinMax(-32, -3.5, -62, 32, -2.2, -57.5, 'platform', 0xff2a85);
  addBoxMinMax(-32, -3.5, 57.5, 32, -2.2, 62, 'platform', 0xff2a85);
  addBoxMinMax(-62, -3.5, -32, -57.5, -2.2, 32, 'platform', 0x00f5ff);
  addBoxMinMax(57.5, -3.5, -32, 62, -2.2, 32, 'platform', 0x00f5ff);

  // 2. Perimeter guardrails moved below into carvable 'wall' voxel cubes!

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

  // 5. Outer Perimeter Giant Holographic Billboards (soaring sky wallruns; inner walls are carvable voxel cubes!)
  addBoxMinMax(-22, 1.5, -55.5, 22, 13.5, -53.8, 'wallrun', 0x00f5ff);
  addBoxMinMax(-22, 1.5, 53.8, 22, 13.5, 55.5, 'wallrun', 0xff2a85);
  addBoxMinMax(-55.5, 1.5, -22, -53.8, 13.5, 22, 'wallrun', 0xa855f7);
  addBoxMinMax(53.8, 1.5, -22, 55.5, 13.5, 22, 'wallrun', 0x39ff14);

  // 6. 4 Corner Rooftop Towers (multi-tier structural decks; pillars & central column are carvable voxel cubes!)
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

  // 4 Mid-Ring Cardinal Overlook Decks (y = 6.5; support legs are carvable voxel pillars!)
  const midDecks: [number, number, number, number, number][] = [
    [0, -34, 7.5, 4.5, 0x00f5ff],
    [0, 34, 7.5, 4.5, 0xff2a85],
    [-34, 0, 4.5, 7.5, 0xa855f7],
    [34, 0, 4.5, 7.5, 0x39ff14],
  ];
  for (const [mx, mz, mhx, mhz, col] of midDecks) {
    addBox(mx, 6.1, mz, mhx, 0.45, mhz, 'platform', col);
  }

  // 2 High Launch Jump Pads near central plaza corners
  addPad(-14, 0, -14, 2.0, 21.5, 11);
  addPad(14, 0, 14, 2.0, 21.5, 11);

  // Mid-sky Floating Aerial Platforms (y = 16.5) & High Sky Wallrun Billboards (y = 14..21)
  const skyPlatforms: [number, number, number, number][] = [
    [-22, 16.5, 0, 0x00f5ff],
    [22, 16.5, 0, 0xff2a85],
    [0, 16.5, -22, 0xa855f7],
    [0, 16.5, 22, 0x39ff14],
  ];
  for (const [sx, sy, sz, col] of skyPlatforms) {
    addBox(sx, sy, sz, 2.3, 0.25, 2.3, 'platform', col);
  }
  addBoxMinMax(-18, 14.0, -13.8, -10, 21.0, -12.6, 'wallrun', 0x00f5ff);
  addBoxMinMax(10, 14.0, 12.6, 18, 21.0, 13.8, 'wallrun', 0xff2a85);
  addBoxMinMax(-13.8, 14.0, 10, -12.6, 21.0, 18, 'wallrun', 0xa855f7);
  addBoxMinMax(12.6, 14.0, -18, 13.8, 21.0, -10, 'wallrun', 0x39ff14);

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

  // B. Destructible Sky-Bridges connecting Corner Towers to Mid-Ring Overlook Decks (1.4m carvable voxel tiles, y = 6.25, clear of ramps!)
  // Along Z = ±31.5 between x = -27.9..-8.3 and x = 8.3..27.9
  for (const sz of [-31.5, 31.5]) {
    addVoxelVolume(-27.9, 5.9, sz - 2.1, -8.3, 6.6, sz + 2.1, 1.4, 'bridge');
    addVoxelVolume(8.3, 5.9, sz - 2.1, 27.9, 6.6, sz + 2.1, 1.4, 'bridge');
    // Explosive core in the middle of bridge flanks!
    addDestructible(-18, 7.4, sz, 0.8, 0.8, 0.8, 'core');
    addDestructible(18, 7.4, sz, 0.8, 0.8, 0.8, 'core');
  }
  // Along X = ±31.5 between z = -27.9..-8.3 and z = 8.3..27.9
  for (const sx of [-31.5, 31.5]) {
    addVoxelVolume(sx - 2.1, 5.9, -27.9, sx + 2.1, 6.6, -8.3, 1.4, 'bridge');
    addVoxelVolume(sx - 2.1, 5.9, 8.3, sx + 2.1, 6.6, 27.9, 1.4, 'bridge');
    addDestructible(sx, 7.4, -18, 0.8, 0.8, 0.8, 'core');
    addDestructible(sx, 7.4, 18, 0.8, 0.8, 0.8, 'core');
  }

  // C. High-altitude Sky-Bridge Cross over Central Halo (1.3m carvable voxel tiles, y = 12.1)
  for (const sign of [-1, 1]) {
    for (let k = 8; k <= 28; k += 4) {
      addVoxelVolume(
        sign * k - 1.95,
        11.75,
        sign * k - 1.95,
        sign * k + 1.95,
        12.45,
        sign * k + 1.95,
        1.4,
        'bridge'
      );
    }
  }

  // D. Carvable 1.4m Voxel Decor: Inner Neon Walls, Tower Columns, Support Pillars, Guardrails, Glass & Crates
  const VOXEL = 1.4;

  // D1. 8 Inner Neon Wallrun Walls (subdivided into 11x4 = 44 cubes each -> wallrun on them AND carve holes through them!)
  const innerWalls: [number, number, number, number, number, number, number][] = [
    [-21.5, 0, -27.3, -20.1, 5.6, -11.9, 0x00f5ff],
    [20.1, 0, -27.3, 21.5, 5.6, -11.9, 0xff2a85],
    [-21.5, 0, 11.9, -20.1, 5.6, 27.3, 0xff2a85],
    [20.1, 0, 11.9, 21.5, 5.6, 27.3, 0x00f5ff],
    [-27.3, 0, -21.5, -11.9, 5.6, -20.1, 0xa855f7],
    [11.9, 0, -21.5, 27.3, 5.6, -20.1, 0x39ff14],
    [-27.3, 0, 20.1, -11.9, 5.6, 21.5, 0x39ff14],
    [11.9, 0, 20.1, 27.3, 5.6, 21.5, 0xa855f7],
  ];
  for (const [x0, y0, z0, x1, y1, z1, col] of innerWalls) {
    addVoxelVolume(x0, y0, z0, x1, y1, z1, VOXEL, 'wall', col);
  }

  // D2. 4 Corner Tower Central Columns (2x4x2 cubes) & 16 Corner Support Pillars (1x4x1 cubes)
  for (const [cx, cz, col] of corners) {
    addVoxelVolume(cx - 1.4, 6.5, cz - 1.4, cx + 1.4, 12.1, cz + 1.4, VOXEL, 'wall', col);
    for (const ox of [-8.5, 8.5]) {
      for (const oz of [-8.5, 8.5]) {
        addVoxelVolume(cx + ox - 0.7, 0, cz + oz - 0.7, cx + ox + 0.7, 5.6, cz + oz + 0.7, VOXEL, 'pillar');
      }
    }
  }

  // D3. 8 Mid-Deck Support Legs (1x4x1 voxel pillars)
  for (const [mx, mz, mhx, mhz] of midDecks) {
    addVoxelVolume(mx - mhx * 0.7 - 0.7, 0, mz - mhz * 0.7 - 0.7, mx - mhx * 0.7 + 0.7, 5.6, mz - mhz * 0.7 + 0.7, VOXEL, 'pillar');
    addVoxelVolume(mx + mhx * 0.7 - 0.7, 0, mz + mhz * 0.7 - 0.7, mx + mhx * 0.7 + 0.7, 5.6, mz + mhz * 0.7 + 0.7, VOXEL, 'pillar');
  }

  // D4. 8 Perimeter Safety Rail Battlements (14x1x1 carvable cubes — punch enemies straight into the void!)
  const railVoxelSegs: [number, number, number, number][] = [
    [-53.2, -57.4, -33.6, -56.0],
    [33.6, -57.4, 53.2, -56.0],
    [-53.2, 56.0, -33.6, 57.4],
    [33.6, 56.0, 53.2, 57.4],
    [-57.4, -53.2, -56.0, -33.6],
    [-57.4, 33.6, -56.0, 53.2],
    [56.0, -53.2, 57.4, -33.6],
    [56.0, 33.6, 57.4, 53.2],
  ];
  for (const [x0, z0, x1, z1] of railVoxelSegs) {
    addVoxelVolume(x0, 0, z0, x1, 1.4, z1, VOXEL, 'wall', 0xff2a85);
  }

  // D5. Glass Barrier Walls (Corner decks + open off-ramp ground lanes, 3x2x1 voxel glass)
  const glassVolumes: [number, number, number, number, number, number][] = [
    [-29.4, 0, -12.7, -25.2, 2.8, -11.3],
    [25.2, 0, 11.3, 29.4, 2.8, 12.7],
    [-12.7, 0, 25.2, -11.3, 2.8, 29.4],
    [11.3, 0, -29.4, 12.7, 2.8, -25.2],
    [-40.1, 6.5, -31.7, -35.9, 9.3, -30.3],
    [35.9, 6.5, -31.7, 40.1, 9.3, -30.3],
    [-40.1, 6.5, 30.3, -35.9, 9.3, 31.7],
    [35.9, 6.5, 30.3, 40.1, 9.3, 31.7],
    [-31.7, 6.5, -40.1, -30.3, 9.3, -35.9],
    [30.3, 6.5, -40.1, 31.7, 9.3, -35.9],
    [-31.7, 6.5, 35.9, -30.3, 9.3, 40.1],
    [30.3, 6.5, 35.9, 31.7, 9.3, 40.1],
  ];
  for (const [x0, y0, z0, x1, y1, z1] of glassVolumes) {
    addVoxelVolume(x0, y0, z0, x1, y1, z1, VOXEL, 'glass');
  }

  // D6. Open-Lane Destructible Voxel Pillars (1x3x1 cubes, clear of ramps & jump pads)
  const lanePillarCols: [number, number][] = [
    [-12, 12],
    [12, -12],
    [-30, -24],
    [30, -24],
    [-30, 24],
    [30, 24],
    [-24, -30],
    [24, 30],
  ];
  for (const [px, pz] of lanePillarCols) {
    addVoxelVolume(px - 0.7, 0, pz - 0.7, px + 0.7, 4.2, pz + 0.7, VOXEL, 'pillar');
  }

  // D7. Cargo Crates & Explosive Energy Cores (1.4m cubes, verified clear of ramps)
  const cratePositions: [number, number, number][] = [
    [-7, 2.3, -7],
    [7, 2.3, -7],
    [-7, 2.3, 7],
    [7, 2.3, 7],
    [-16, 0.7, 10],
    [-16, 2.1, 10],
    [16, 0.7, -10],
    [16, 2.1, -10],
    [10, 0.7, 16],
    [-10, 0.7, -16],
    [-28, 0.7, -10],
    [-28, 0.7, 10],
    [28, 0.7, -10],
    [28, 0.7, 10],
    [-10, 0.7, -28],
    [10, 0.7, -28],
    [-10, 0.7, 28],
    [10, 0.7, 28],
    [-46, 0.7, -20],
    [-46, 0.7, 20],
    [46, 0.7, -20],
    [46, 0.7, 20],
    [-20, 0.7, -46],
    [20, 0.7, -46],
    [-20, 0.7, 46],
    [20, 0.7, 46],
    [-20, 0.7, -6],
    [-20, 0.7, 6],
    [20, 0.7, -6],
    [20, 0.7, 6],
    [-6, 0.7, -20],
    [6, 0.7, -20],
    [-6, 0.7, 20],
    [6, 0.7, 20],
    [-3, 7.2, -34],
    [3, 7.2, -34],
    [-3, 7.2, 34],
    [3, 7.2, 34],
  ];
  for (const [cx, cy, cz] of cratePositions) {
    if (!overlapsAnyRamp(cx, cy, cz, 0.7, 0.7, 0.7)) {
      addDestructible(cx, cy, cz, 0.7, 0.7, 0.7, 'crate');
    }
  }

  const extraCores: [number, number, number][] = [
    [-26, 0.85, -26],
    [26, 0.85, -26],
    [-26, 0.85, 26],
    [26, 0.85, 26],
    [0, 7.4, -34],
    [0, 7.4, 34],
    [-18, 0.85, -11],
    [18, 0.85, -11],
    [-18, 0.85, 11],
    [18, 0.85, 11],
  ];
  for (const [ex, ey, ez] of extraCores) {
    if (!overlapsAnyRamp(ex, ey, ez, 0.85, 0.85, 0.85)) {
      addDestructible(ex, ey, ez, 0.85, 0.85, 0.85, 'core');
    }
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

  // 8. Map Pickup Drops (World Slash Orb on high central halo shrine + 4 Shield +150HP drops)
  const addPickup = (x: number, y: number, z: number, radius: number, kind: PickupKind) => {
    pickups.push({ id: pId++, x, y, z, radius, kind });
  };
  addPickup(0, 15.6, 0, 2.1, PickupKind.WorldSlash);
  addPickup(0, 7.6, -36.5, 1.8, PickupKind.Shield);
  addPickup(0, 7.6, 36.5, 1.8, PickupKind.Shield);
  addPickup(-36.5, 7.6, 0, 1.8, PickupKind.Shield);
  addPickup(36.5, 7.6, 0, 1.8, PickupKind.Shield);

  // 9. Intangible Geometry-Dash Style Aerial Orbs (generous 5.4m reach + accessible ascent chains)
  const addAirOrb = (x: number, y: number, z: number, kind: AirOrbKind, radius = 5.4) => {
    const color = kind === 'jump' ? 0xffe600 : kind === 'dash' ? 0x00f5ff : 0xff2a85;
    airOrbs.push({ id: oId++, x, y, z, radius, kind, color });
  };
  // Inner radial ascent orbs (easily reachable with a jump/dash from plaza/dais/ramps)
  addAirOrb(-11, 5.2, 0, 'jump');
  addAirOrb(11, 5.2, 0, 'jump');
  addAirOrb(0, 5.2, -11, 'jump');
  addAirOrb(0, 5.2, 11, 'jump');

  // Open diagonal courtyard jump entry orbs (clear of inner wallrun lanes)
  addAirOrb(-28, 5.2, -28, 'jump');
  addAirOrb(28, 5.2, -28, 'jump');
  addAirOrb(-28, 5.2, 28, 'jump');
  addAirOrb(28, 5.2, 28, 'jump');

  addAirOrb(-11, 11.2, 0, 'dash');
  addAirOrb(11, 11.2, 0, 'dash');
  addAirOrb(0, 11.2, -11, 'dash');
  addAirOrb(0, 11.2, 11, 'dash');

  // Diagonal sky-chain orbs linking corner decks to central high halo
  addAirOrb(-26, 10.5, -26, 'boost');
  addAirOrb(26, 10.5, -26, 'boost');
  addAirOrb(-26, 10.5, 26, 'boost');
  addAirOrb(26, 10.5, 26, 'boost');

  addAirOrb(-15, 16.5, -15, 'dash');
  addAirOrb(15, 16.5, -15, 'dash');
  addAirOrb(-15, 16.5, 15, 'dash');
  addAirOrb(15, 16.5, 15, 'dash');

  // Outer perimeter skyway ring orbs (chaining above wallrun billboards!)
  addAirOrb(-30, 9.0, -35, 'jump');
  addAirOrb(30, 9.0, -35, 'jump');
  addAirOrb(-30, 9.0, 35, 'jump');
  addAirOrb(30, 9.0, 35, 'jump');
  addAirOrb(0, 19.0, -14, 'boost');
  addAirOrb(0, 19.0, 14, 'boost');

  // Build zero-allocation 2D XZ spatial hash grid over destructibles (-64..+64, 4m cells)
  const gridMin = -64;
  const gridCellSize = 4;
  const gridDim = 32;
  const cellCount = gridDim * gridDim;
  const counts = new Int32Array(cellCount);
  const toCell = (v: number) => Math.max(0, Math.min(gridDim - 1, Math.floor((v - gridMin) / gridCellSize)));

  for (let i = 0; i < destructibles.length; i++) {
    const d = destructibles[i];
    const cx0 = toCell(d.x - d.hx);
    const cx1 = toCell(d.x + d.hx);
    const cz0 = toCell(d.z - d.hz);
    const cz1 = toCell(d.z + d.hz);
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        counts[cz * gridDim + cx]++;
      }
    }
  }

  const gridCellStart = new Int32Array(cellCount + 1);
  let totalRefs = 0;
  for (let c = 0; c < cellCount; c++) {
    gridCellStart[c] = totalRefs;
    totalRefs += counts[c];
  }
  gridCellStart[cellCount] = totalRefs;

  const gridIndices = new Int32Array(totalRefs);
  const offsets = new Int32Array(cellCount);
  for (let i = 0; i < destructibles.length; i++) {
    const d = destructibles[i];
    const cx0 = toCell(d.x - d.hx);
    const cx1 = toCell(d.x + d.hx);
    const cz0 = toCell(d.z - d.hz);
    const cz1 = toCell(d.z + d.hz);
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = cz * gridDim + cx;
        gridIndices[gridCellStart[cell] + offsets[cell]++] = d.id;
      }
    }
  }

  // Precompute [ +X, -X, +Z, -Z ] touching neighbor destructible IDs for seamless voxel wallruns
  const adjNeighbors = new Int32Array(destructibles.length * 4).fill(-1);
  for (let i = 0; i < destructibles.length; i++) {
    const d = destructibles[i];
    const cx0 = toCell(d.x - d.hx - 0.15);
    const cx1 = toCell(d.x + d.hx + 0.15);
    const cz0 = toCell(d.z - d.hz - 0.15);
    const cz1 = toCell(d.z + d.hz + 0.15);
    const base = i * 4;
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = cz * gridDim + cx;
        const start = gridCellStart[cell];
        const end = gridCellStart[cell + 1];
        for (let k = start; k < end; k++) {
          const j = gridIndices[k];
          if (j === i) continue;
          const o = destructibles[j];
          const coversY = o.y - o.hy <= d.y - d.hy + 0.05 && o.y + o.hy >= d.y + d.hy - 0.05;
          if (!coversY) continue;
          const coversZ = o.z - o.hz <= d.z - d.hz + 0.05 && o.z + o.hz >= d.z + d.hz - 0.05;
          if (coversZ) {
            if (Math.abs(d.x + d.hx - (o.x - o.hx)) < 0.08) adjNeighbors[base] = j;
            else if (Math.abs(d.x - d.hx - (o.x + o.hx)) < 0.08) adjNeighbors[base + 1] = j;
          }
          const coversX = o.x - o.hx <= d.x - d.hx + 0.05 && o.x + o.hx >= d.x + d.hx - 0.05;
          if (coversX) {
            if (Math.abs(d.z + d.hz - (o.z - o.hz)) < 0.08) adjNeighbors[base + 2] = j;
            else if (Math.abs(d.z - d.hz - (o.z + o.hz)) < 0.08) adjNeighbors[base + 3] = j;
          }
        }
      }
    }
  }

  return {
    solids,
    ramps,
    jumpPads,
    destructibles,
    spawns,
    pickups,
    airOrbs,
    gridMin,
    gridCellSize,
    gridDim,
    gridCellStart,
    gridIndices,
    adjNeighbors,
  };
}

let visitStamp = new Uint32Array(1024);
let visitGen = 1;

export function forEachDestructibleInXZ(
  arena: ArenaData,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  fn: (id: number) => void
): void {
  if (visitStamp.length < arena.destructibles.length) {
    visitStamp = new Uint32Array(arena.destructibles.length + 256);
  }
  visitGen = (visitGen + 1) >>> 0;
  if (visitGen === 0) {
    visitStamp.fill(0);
    visitGen = 1;
  }

  const { gridMin, gridCellSize, gridDim, gridCellStart, gridIndices } = arena;
  const cx0 = Math.max(0, Math.min(gridDim - 1, Math.floor((minX - gridMin) / gridCellSize)));
  const cx1 = Math.max(0, Math.min(gridDim - 1, Math.floor((maxX - gridMin) / gridCellSize)));
  const cz0 = Math.max(0, Math.min(gridDim - 1, Math.floor((minZ - gridMin) / gridCellSize)));
  const cz1 = Math.max(0, Math.min(gridDim - 1, Math.floor((maxZ - gridMin) / gridCellSize)));

  for (let cz = cz0; cz <= cz1; cz++) {
    const rowBase = cz * gridDim;
    for (let cx = cx0; cx <= cx1; cx++) {
      const cell = rowBase + cx;
      const start = gridCellStart[cell];
      const end = gridCellStart[cell + 1];
      for (let idx = start; idx < end; idx++) {
        const id = gridIndices[idx];
        if (visitStamp[id] !== visitGen) {
          visitStamp[id] = visitGen;
          fn(id);
        }
      }
    }
  }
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

export function checkAirOrbs(pos: Vec3Like, radius = PLAYER_RADIUS): AirOrb | null {
  const { airOrbs } = getArenaData();
  let best: AirOrb | null = null;
  let bestDistSq = Infinity;
  for (let i = 0; i < airOrbs.length; i++) {
    const orb = airOrbs[i];
    const dx = pos.x - orb.x;
    const dy = pos.y - orb.y;
    const dz = pos.z - orb.z;
    const maxR = orb.radius + radius;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 <= maxR * maxR && d2 < bestDistSq) {
      bestDistSq = d2;
      best = orb;
    }
  }
  return best;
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
  out: CollisionResult,
  ignorePosX = false,
  ignoreNegX = false,
  ignorePosZ = false,
  ignoreNegZ = false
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

  const signX = dx >= 0 ? 1 : -1;
  const signZ = dz >= 0 ? 1 : -1;
  const xBlocked = (signX > 0 && ignorePosX) || (signX < 0 && ignoreNegX);
  const zBlocked = (signZ > 0 && ignorePosZ) || (signZ < 0 && ignoreNegZ);
  const effPx = xBlocked && !zBlocked ? Infinity : px;
  const effPz = zBlocked && !xBlocked ? Infinity : pz;

  // Step-up grace for low curbs / platforms when moving horizontally
  if (penTop > 0 && penTop <= 0.36 && vel.y <= 3 && (effPx < py || effPz < py)) {
    pos.y = boxTop;
    if (vel.y < 0) vel.y = 0;
    out.grounded = true;
    return;
  }

  if (py <= effPx && py <= effPz) {
    if (penTop <= penBottom) {
      pos.y = boxTop;
      if (vel.y < 0) vel.y = 0;
      out.grounded = true;
    } else {
      pos.y = boxBottom - height;
      if (vel.y > 0) vel.y = 0;
      out.hitCeiling = true;
    }
  } else if (effPx < effPz) {
    pos.x += signX * px;
    if (vel.x * signX < 0) vel.x = 0;
  } else {
    pos.z += signZ * pz;
    if (vel.z * signZ < 0) vel.z = 0;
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

    forEachDestructibleInXZ(arena, pos.x - radius - 1.5, pos.x + radius + 1.5, pos.z - radius - 1.5, pos.z + radius + 1.5, (id) => {
      if (brokenMask && brokenMask[id]) return;
      const d = arena.destructibles[id];
      const base = id * 4;
      const nPX = arena.adjNeighbors[base];
      const nNX = arena.adjNeighbors[base + 1];
      const nPZ = arena.adjNeighbors[base + 2];
      const nNZ = arena.adjNeighbors[base + 3];
      resolveBoxAABB(
        pos,
        vel,
        radius,
        height,
        d.x,
        d.y,
        d.z,
        d.hx,
        d.hy,
        d.hz,
        out,
        nPX >= 0 && (!brokenMask || !brokenMask[nPX]),
        nNX >= 0 && (!brokenMask || !brokenMask[nNX]),
        nPZ >= 0 && (!brokenMask || !brokenMask[nPZ]),
        nNZ >= 0 && (!brokenMask || !brokenMask[nNZ])
      );
    });

    // Ramps (solid wedge: ride slope from top/low end, solid horizontal push-out on side/back walls)
    const RAMP_MAX_STEP_UP = 0.52;
    for (let i = 0; i < arena.ramps.length; i++) {
      const r = arena.ramps[i];
      const dx = pos.x - r.x;
      const dz = pos.z - r.z;
      const px = r.hx + radius - Math.abs(dx);
      if (px <= 0) continue;
      const pz = r.hz + radius - Math.abs(dz);
      if (pz <= 0) continue;

      const surfaceY = getRampSurfaceY(r, pos.x, pos.z);
      if (pos.y + height <= r.lowY || pos.y > surfaceY + 0.2) {
        continue;
      }

      const pad = radius * 0.45;
      const onFootprint = Math.abs(dx) <= r.hx + pad && Math.abs(dz) <= r.hz + pad;

      if (onFootprint && pos.y >= surfaceY - RAMP_MAX_STEP_UP && pos.y <= surfaceY + 0.2 && vel.y <= 5.5) {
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
      } else if (pos.y < surfaceY - RAMP_MAX_STEP_UP && pos.y + height > r.lowY) {
        // Strictly horizontal push-out against the solid vertical side/back walls under the ramp
        if (px < pz) {
          const sign = dx >= 0 ? 1 : -1;
          pos.x += sign * px;
          if (vel.x * sign < 0) vel.x = 0;
        } else {
          const sign = dz >= 0 ? 1 : -1;
          pos.z += sign * pz;
          if (vel.z * sign < 0) vel.z = 0;
        }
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

  // Also detect wallrun contacts along intact carvable voxel walls/pillars
  forEachDestructibleInXZ(
    arena,
    pos.x - probeExpand - 1.5,
    pos.x + probeExpand + 1.5,
    pos.z - probeExpand - 1.5,
    pos.z + probeExpand + 1.5,
    (id) => {
      if (brokenMask && brokenMask[id]) return;
      const d = arena.destructibles[id];
      if (d.kind !== 'wall' && d.kind !== 'pillar') return;
      const boxTop = d.y + d.hy;
      const boxBottom = d.y - d.hy;
      if (pos.y + height * 0.7 < boxBottom || pos.y + 0.25 > boxTop) return;

      const dx = pos.x - d.x;
      const dz = pos.z - d.z;
      const px = d.hx + probeExpand - Math.abs(dx);
      const pz = d.hz + probeExpand - Math.abs(dz);
      if (px <= 0 || pz <= 0) return;

      let nx = 0;
      let nz = 0;
      let dist = 0;
      if (px < pz) {
        nx = dx >= 0 ? 1 : -1;
        dist = Math.abs(dx) - d.hx;
      } else {
        nz = dz >= 0 ? 1 : -1;
        dist = Math.abs(dz) - d.hz;
      }

      const isPreferred = d.kind === 'wall';
      const score = dist - (isPreferred ? 0.25 : 0);
      if (score < bestDist) {
        bestDist = score;
        out.hasWallContact = true;
        out.wallNormalX = nx;
        out.wallNormalZ = nz;
        out.wallPreferred = isPreferred;
      }
    }
  );

  return out;
}

export interface SurfaceRayHit {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  dist: number;
  destructibleId: number;
}

function rayAABBHit(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  bx: number,
  by: number,
  bz: number,
  hx: number,
  hy: number,
  hz: number,
  maxDist: number
): { dist: number; nx: number; ny: number; nz: number } | null {
  let tmin = 0.04;
  let tmax = maxDist;
  let nx = 0;
  let ny = 0;
  let nz = 0;

  // X slab
  const minX = bx - hx;
  const maxX = bx + hx;
  if (Math.abs(dx) < 1e-8) {
    if (ox < minX || ox > maxX) return null;
  } else {
    const inv = 1 / dx;
    let t1 = (minX - ox) * inv;
    let t2 = (maxX - ox) * inv;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = s;
      ny = 0;
      nz = 0;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  // Y slab
  const minY = by - hy;
  const maxY = by + hy;
  if (Math.abs(dy) < 1e-8) {
    if (oy < minY || oy > maxY) return null;
  } else {
    const inv = 1 / dy;
    let t1 = (minY - oy) * inv;
    let t2 = (maxY - oy) * inv;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = 0;
      ny = s;
      nz = 0;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  // Z slab
  const minZ = bz - hz;
  const maxZ = bz + hz;
  if (Math.abs(dz) < 1e-8) {
    if (oz < minZ || oz > maxZ) return null;
  } else {
    const inv = 1 / dz;
    let t1 = (minZ - oz) * inv;
    let t2 = (maxZ - oz) * inv;
    let s = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      s = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = 0;
      ny = 0;
      nz = s;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  if (nx === 0 && ny === 0 && nz === 0) return null;
  return { dist: tmin, nx, ny, nz };
}

export function raycastArenaSurface(
  origin: Vec3Like,
  dir: Vec3Like,
  maxDist: number,
  brokenMask?: Uint8Array | readonly boolean[]
): SurfaceRayHit | null {
  const len = Math.hypot(dir.x, dir.y, dir.z);
  if (len < 1e-6 || maxDist <= 0.05) return null;
  const dx = dir.x / len;
  const dy = dir.y / len;
  const dz = dir.z / len;

  const arena = getArenaData();
  let bestDist = maxDist;
  let bestHit: SurfaceRayHit | null = null;

  for (let i = 0; i < arena.solids.length; i++) {
    const b = arena.solids[i];
    const h = rayAABBHit(origin.x, origin.y, origin.z, dx, dy, dz, b.x, b.y, b.z, b.hx, b.hy, b.hz, bestDist);
    if (h && h.dist < bestDist) {
      bestDist = h.dist;
      bestHit = {
        x: origin.x + dx * h.dist,
        y: origin.y + dy * h.dist,
        z: origin.z + dz * h.dist,
        nx: h.nx,
        ny: h.ny,
        nz: h.nz,
        dist: h.dist,
        destructibleId: -1,
      };
    }
  }

  for (let i = 0; i < arena.destructibles.length; i++) {
    if (brokenMask && brokenMask[i]) continue;
    const d = arena.destructibles[i];
    const h = rayAABBHit(origin.x, origin.y, origin.z, dx, dy, dz, d.x, d.y, d.z, d.hx, d.hy, d.hz, bestDist);
    if (h && h.dist < bestDist) {
      bestDist = h.dist;
      bestHit = {
        x: origin.x + dx * h.dist,
        y: origin.y + dy * h.dist,
        z: origin.z + dz * h.dist,
        nx: h.nx,
        ny: h.ny,
        nz: h.nz,
        dist: h.dist,
        destructibleId: d.id,
      };
    }
  }

  // Ramp sloped surfaces
  for (let i = 0; i < arena.ramps.length; i++) {
    const r = arena.ramps[i];
    const boxCheck = rayAABBHit(origin.x, origin.y, origin.z, dx, dy, dz, r.x, r.y, r.z, r.hx, r.hy, r.hz, bestDist);
    if (!boxCheck) continue;

    const alongX = Math.abs(r.dirX) > Math.abs(r.dirZ);
    const span = (alongX ? r.hx : r.hz) * 2;
    const rise = r.highY - r.lowY;
    const nLen = Math.hypot(rise, span) || 1;
    const rnx = (-r.dirX * rise) / nLen;
    const rny = span / nLen;
    const rnz = (-r.dirZ * rise) / nLen;

    const denom = dx * rnx + dy * rny + dz * rnz;
    if (Math.abs(denom) > 1e-6) {
      const p0x = r.x;
      const p0y = (r.lowY + r.highY) * 0.5;
      const p0z = r.z;
      const t = ((p0x - origin.x) * rnx + (p0y - origin.y) * rny + (p0z - origin.z) * rnz) / denom;
      if (t >= 0.04 && t < bestDist) {
        const hx = origin.x + dx * t;
        const hz = origin.z + dz * t;
        if (Math.abs(hx - r.x) <= r.hx + 0.05 && Math.abs(hz - r.z) <= r.hz + 0.05) {
          bestDist = t;
          bestHit = {
            x: hx,
            y: origin.y + dy * t,
            z: hz,
            nx: rnx,
            ny: rny,
            nz: rnz,
            dist: t,
            destructibleId: -1,
          };
          continue;
        }
      }
    }
    if (boxCheck.dist < bestDist) {
      const bHitX = origin.x + dx * boxCheck.dist;
      const bHitY = origin.y + dy * boxCheck.dist;
      const bHitZ = origin.z + dz * boxCheck.dist;
      if (bHitY <= getRampSurfaceY(r, bHitX, bHitZ) + 0.08) {
        bestDist = boxCheck.dist;
        bestHit = {
          x: bHitX,
          y: bHitY,
          z: bHitZ,
          nx: boxCheck.nx,
          ny: boxCheck.ny,
          nz: boxCheck.nz,
          dist: boxCheck.dist,
          destructibleId: -1,
        };
      }
    }
  }

  return bestHit;
}
