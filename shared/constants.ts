export const SERVER_TICK_HZ = 20;
export const SERVER_TICK_MS = 1000 / SERVER_TICK_HZ;
export const PHYSICS_FIXED_DT = 1 / 120;
export const MAX_PLAYERS = 64;
export const MIN_POPULATED_ACTORS = 4;

export const PLAYER_RADIUS = 0.55;
export const PLAYER_HEIGHT = 1.85;
export const SLIDE_HEIGHT = 0.9;
export const EYE_HEIGHT_STAND = 1.55;
export const EYE_HEIGHT_SLIDE = 0.72;

export const BASE_SPEED = 14;
export const GROUND_ACCEL = 180;
export const GROUND_FRICTION = 8.5;
export const AIR_ACCEL = 36;
export const AIR_STRAFE_ACCEL = 115;
export const AIR_STRAFE_WISH_CAP = 3.2;

export const SLIDE_FRICTION = 0.95;
export const SLIDE_BOOST = 1.24;
export const SLIDE_MIN_SPEED = 8.5;
export const SLIDE_SLOPE_ACCEL = 26;
export const BHOP_GRACE_S = 0.12;
export const MAX_HARD_SPEED = 58;

export const GRAVITY = 32;
export const JUMP_SPEED = 12.2;

export const DASH_SPEED = 30;
export const DASH_BONUS = 11;
export const DASH_DURATION_S = 0.16;
export const DASH_CHARGES = 3;
export const DASH_RECHARGE_S = 1.15;

export const WALLRUN_GRAVITY_SCALE = 0.16;
export const WALLRUN_MIN_SPEED = 8.0;
export const WALLRUN_MIN_HEIGHT = 0.7;
export const WALLRUN_STICK_FORCE = 8.0;
export const WALLRUN_SPEED_GAIN = 4.5;
export const WALLKICK_UP = 11.8;
export const WALLKICK_OUT = 13.5;
export const WALLKICK_FWD_MULT = 1.18;

export const UPPERCUT_VY = 17.5;
export const SLAM_VY = -35;
export const SLAM_BOUNCE_WINDOW = 0.18;
export const SLAM_BOUNCE_BONUS = 14;
export const VOID_FALL_Y = -18;

export const MAX_HP = 100;
export const MAX_OVERHEALTH_HP = 250;
export const SHIELD_BONUS_HP = 150;
export const RESPAWN_TIME_S = 5.0;
export const VOID_RESPAWN_TIME_S = 1.8;
export const DESTRUCTIBLE_REGEN_MS = 20000;
export const WORLD_SLASH_CHARGE_S = 5.0;
export const WORLD_SLASH_RESPAWN_MS = 35000;
export const WORLD_SLASH_DROP_RESPAWN_MS = 8000;
export const SHIELD_RESPAWN_MS = 18000;
export const CORE_EXPLOSION_RADIUS = 6.5;
export const CORE_EXPLOSION_DAMAGE = 45;
export const FLOW_MAX = 100;

export interface KillstreakTier {
  readonly minStreak: number;
  readonly name: string;
  readonly speedMult: number;
  readonly damageMult: number;
  readonly cooldownMult: number;
  readonly bonusDashes: number;
  readonly killHealHp: number;
  readonly flameLevel: 0 | 1 | 2 | 3 | 4;
  readonly color: string;
}

export const KILLSTREAK_TIERS: readonly KillstreakTier[] = [
  { minStreak: 0, name: '', speedMult: 1.0, damageMult: 1.0, cooldownMult: 1.0, bonusDashes: 0, killHealHp: 15, flameLevel: 0, color: '#94a3b8' },
  { minStreak: 2, name: 'IGNITED', speedMult: 1.08, damageMult: 1.12, cooldownMult: 0.92, bonusDashes: 0, killHealHp: 25, flameLevel: 1, color: '#ffb800' },
  { minStreak: 3, name: 'BLAZING', speedMult: 1.16, damageMult: 1.22, cooldownMult: 0.85, bonusDashes: 1, killHealHp: 35, flameLevel: 2, color: '#ff6b00' },
  { minStreak: 5, name: 'INFERNO', speedMult: 1.24, damageMult: 1.32, cooldownMult: 0.75, bonusDashes: 1, killHealHp: 45, flameLevel: 3, color: '#ff2a55' },
  { minStreak: 7, name: 'PLASMA OVERDRIVE', speedMult: 1.32, damageMult: 1.45, cooldownMult: 0.65, bonusDashes: 2, killHealHp: 60, flameLevel: 4, color: '#00f5ff' },
];

export function getKillstreakTier(streak: number): KillstreakTier {
  let tier = KILLSTREAK_TIERS[0];
  for (let i = 0; i < KILLSTREAK_TIERS.length; i++) {
    if (streak >= KILLSTREAK_TIERS[i].minStreak) {
      tier = KILLSTREAK_TIERS[i];
    }
  }
  return tier;
}

export const ARENA_HALF_EXTENT = 58;
export const VOID_OUT_OF_BOUNDS_XZ = ARENA_HALF_EXTENT + 20;
export const MAX_NAME_LENGTH = 16;

export const enum AttackKind {
  Slash1 = 0,
  Slash2 = 1,
  Slash3 = 2,
  FlashWave = 3,
  Uppercut = 4,
  FlashSlam = 5,
  FlashNova = 6,
  WorldSlash = 7,
  LaserBeam = 8,
}

export const enum PickupKind {
  WorldSlash = 0,
  Shield = 1,
}

export const enum CursorStyleId {
  Classic = 0,
  Robot = 1,
  Flame = 2,
  Laser = 3,
  Electric = 4,
  Katana = 5,
}

export type CursorRmbMode = 'flashwave' | 'laser' | 'slash';

export interface CursorKit {
  readonly id: CursorStyleId;
  readonly lmbDamageMult: number;
  readonly rmbDamageMult: number;
  readonly lmbRangeMult: number;
  readonly lmbCooldownMult: number;
  readonly spawnShieldHp: number;
  readonly auraDps: number;
  readonly auraRadius: number;
  readonly speedMult: number;
  readonly bonusDashes: number;
  readonly lmbDisabled: boolean;
  readonly rmbMode: CursorRmbMode;
  readonly chainLightningRange: number;
  readonly chainLightningPct: number;
}

export const CURSOR_KITS: readonly CursorKit[] = [
  {
    id: CursorStyleId.Classic,
    lmbDamageMult: 1.0,
    rmbDamageMult: 1.0,
    lmbRangeMult: 1.0,
    lmbCooldownMult: 1.0,
    spawnShieldHp: 0,
    auraDps: 0,
    auraRadius: 0,
    speedMult: 1.0,
    bonusDashes: 0,
    lmbDisabled: false,
    rmbMode: 'flashwave',
    chainLightningRange: 0,
    chainLightningPct: 0,
  },
  {
    id: CursorStyleId.Robot,
    lmbDamageMult: 0.9,
    rmbDamageMult: 1.1,
    lmbRangeMult: 1.0,
    lmbCooldownMult: 1.0,
    spawnShieldHp: 25,
    auraDps: 0,
    auraRadius: 0,
    speedMult: 1.0,
    bonusDashes: 0,
    lmbDisabled: false,
    rmbMode: 'flashwave',
    chainLightningRange: 0,
    chainLightningPct: 0,
  },
  {
    id: CursorStyleId.Flame,
    lmbDamageMult: 1.15,
    rmbDamageMult: 1.0,
    lmbRangeMult: 1.0,
    lmbCooldownMult: 1.0,
    spawnShieldHp: 0,
    auraDps: 5,
    auraRadius: 6.5,
    speedMult: 1.0,
    bonusDashes: 0,
    lmbDisabled: false,
    rmbMode: 'flashwave',
    chainLightningRange: 0,
    chainLightningPct: 0,
  },
  {
    id: CursorStyleId.Laser,
    lmbDamageMult: 1.0,
    rmbDamageMult: 1.0,
    lmbRangeMult: 1.0,
    lmbCooldownMult: 1.0,
    spawnShieldHp: 0,
    auraDps: 0,
    auraRadius: 0,
    speedMult: 1.0,
    bonusDashes: 0,
    lmbDisabled: true,
    rmbMode: 'laser',
    chainLightningRange: 0,
    chainLightningPct: 0,
  },
  {
    id: CursorStyleId.Electric,
    lmbDamageMult: 0.9,
    rmbDamageMult: 0.9,
    lmbRangeMult: 1.0,
    lmbCooldownMult: 1.0,
    spawnShieldHp: 0,
    auraDps: 0,
    auraRadius: 0,
    speedMult: 1.1,
    bonusDashes: 1,
    lmbDisabled: false,
    rmbMode: 'flashwave',
    chainLightningRange: 9.0,
    chainLightningPct: 0.35,
  },
  {
    id: CursorStyleId.Katana,
    lmbDamageMult: 1.25,
    rmbDamageMult: 1.0,
    lmbRangeMult: 1.25,
    lmbCooldownMult: 0.55,
    spawnShieldHp: 0,
    auraDps: 0,
    auraRadius: 0,
    speedMult: 1.0,
    bonusDashes: 0,
    lmbDisabled: false,
    rmbMode: 'slash',
    chainLightningRange: 0,
    chainLightningPct: 0,
  },
];

export function getCursorKit(styleId: number): CursorKit {
  const idx = styleId >= 0 && styleId < CURSOR_KITS.length ? styleId : 0;
  return CURSOR_KITS[idx];
}

export interface CursorPerk {
  readonly kind: 'buff' | 'special' | 'tradeoff';
  readonly text: string;
}

export interface CursorCosmetic {
  readonly id: CursorStyleId;
  readonly name: string;
  readonly role: string;
  readonly desc: string;
  readonly lore: string;
  readonly cost: number;
  readonly badgeColor: string;
  readonly statBars: {
    readonly melee: number;
    readonly ranged: number;
    readonly mobility: number;
    readonly defense: number;
  };
  readonly perks: readonly CursorPerk[];
}

export const CURSOR_COSMETICS: readonly CursorCosmetic[] = [
  {
    id: CursorStyleId.Classic,
    name: 'PIXEL CLASSIC',
    role: 'BALANCED ALL-ROUNDER',
    desc: 'Standard cyber cursor-blade with balanced melee & ranged Flash Wave.',
    lore: '"Forged from pure neon silicon. Reliable in every arena duel."',
    cost: 0,
    badgeColor: '#f8fafc',
    statBars: { melee: 65, ranged: 65, mobility: 65, defense: 55 },
    perks: [
      { kind: 'special', text: 'Standard 3-Hit Slash Combo & Charged Flash Wave' },
      { kind: 'buff', text: 'Zero downsides — balanced damage, reach & agility' },
    ],
  },
  {
    id: CursorStyleId.Robot,
    name: 'MECHA OVERLORD',
    role: 'ARMORED RAIL-BRUISER',
    desc: 'Spawns with +25 HP Shield & +10% RMB damage, -10% LMB damage.',
    lore: '"Plated in titanium matrix armor with overclocked rail capacitors."',
    cost: 3,
    badgeColor: '#38bdf8',
    statBars: { melee: 56, ranged: 78, mobility: 60, defense: 92 },
    perks: [
      { kind: 'buff', text: 'Spawn Shield: +25 Overhealth HP on every spawn (125 HP)' },
      { kind: 'buff', text: '+10% RMB Flash Wave damage' },
      { kind: 'tradeoff', text: '-10% LMB melee slash damage' },
    ],
  },
  {
    id: CursorStyleId.Flame,
    name: 'SOLAR INFERNO',
    role: 'CLOSE-RANGE PYRO',
    desc: '+15% LMB melee damage + passive 5 DPS Burning Aura (6.5m radius).',
    lore: '"Tempered inside a plasma furnace. Standing close is fatal."',
    cost: 5,
    badgeColor: '#ff6b00',
    statBars: { melee: 84, ranged: 65, mobility: 65, defense: 60 },
    perks: [
      { kind: 'buff', text: '+15% LMB melee slash damage' },
      { kind: 'special', text: 'Flame Aura: passively burns nearby foes for 5 DPS (6.5m)' },
    ],
  },
  {
    id: CursorStyleId.Laser,
    name: 'PRISM HYPER-LASER',
    role: 'CONTINUOUS BEAM SNIPER',
    desc: 'RMB fires a continuous 40 DPS plasma laser beam; LMB disabled.',
    lore: '"Zero blade, pure collimated light. Melts voxels and rivals alike."',
    cost: 8,
    badgeColor: '#ff2a85',
    statBars: { melee: 10, ranged: 100, mobility: 65, defense: 50 },
    perks: [
      { kind: 'special', text: 'Hold RMB: Continuous 30m Hyper-Laser Beam (40 DPS)' },
      { kind: 'buff', text: 'Instant hitscan tracking & steady block carving' },
      { kind: 'tradeoff', text: 'LMB melee slashes completely disabled' },
    ],
  },
  {
    id: CursorStyleId.Electric,
    name: 'THUNDER VOLT',
    role: 'HIGH-SPEED CHAIN ASSASSIN',
    desc: '+10% speed, +1 Max Dash & 35% Chain Lightning arcs; -10% direct dmg.',
    lore: '"Crackling arc-coils built to outrun bullets and shock whole squads."',
    cost: 10,
    badgeColor: '#38e8ff',
    statBars: { melee: 62, ranged: 68, mobility: 100, defense: 55 },
    perks: [
      { kind: 'buff', text: '+10% movement speed & +1 Max Dash charge (4 base)' },
      { kind: 'special', text: 'Chain Lightning: hits arc 35% dmg to 2 foes within 9m' },
      { kind: 'tradeoff', text: '-10% direct LMB & RMB hit damage' },
    ],
  },
  {
    id: CursorStyleId.Katana,
    name: 'RONIN KATANA',
    role: 'PURE DUAL-SLASH BLADEMASTER',
    desc: '+25% LMB dmg & reach, LMB + RMB stackable dual slashes, no ranged.',
    lore: '"Folded a thousand times in laser-fire. Rejects projectiles for speed."',
    cost: 15,
    badgeColor: '#ff2a85',
    statBars: { melee: 100, ranged: 12, mobility: 78, defense: 55 },
    perks: [
      { kind: 'buff', text: '+25% LMB damage & +25% melee slash reach' },
      { kind: 'special', text: 'Dual-Hand Stackable: BOTH LMB & RMB execute rapid slashes' },
      { kind: 'tradeoff', text: 'No ranged Flash Wave projectile (pure melee)' },
    ],
  },
];

export const FLAG_GROUNDED = 1 << 0;
export const FLAG_SLIDING = 1 << 1;
export const FLAG_WALLRUN_L = 1 << 2;
export const FLAG_WALLRUN_R = 1 << 3;
export const FLAG_DASHING = 1 << 4;
export const FLAG_DEAD = 1 << 5;
export const FLAG_SLAMMING = 1 << 6;
export const FLAG_BOT = 1 << 7;
export const FLAG_WORLD_SLASH = 1 << 8;
export const FLAG_WS_CHARGING = 1 << 9;

export const CURSOR_COLORS: readonly number[] = [
  0x00f5ff, // Cyber Cyan
  0xff2a85, // Hot Magenta
  0xa855f7, // Neon Violet
  0x39ff14, // Acid Lime
  0xffb800, // Solar Gold
  0xff4d2e, // Laser Coral
  0x3b82f6, // Electric Blue
  0xf8fafc, // Pure Pixel White
];

export const STYLE_RANKS: readonly { minScore: number; label: string; color: string }[] = [
  { minScore: 0, label: 'D', color: '#94a3b8' },
  { minScore: 150, label: 'C', color: '#38bdf8' },
  { minScore: 400, label: 'B', color: '#34d399' },
  { minScore: 800, label: 'A', color: '#facc15' },
  { minScore: 1400, label: 'S', color: '#fb923c' },
  { minScore: 2200, label: 'SS', color: '#f43f5e' },
  { minScore: 3400, label: 'PIXEL GOD', color: '#e879f9' },
];
