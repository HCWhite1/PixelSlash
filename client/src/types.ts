export interface GameSettings {
  sensitivity: number;
  pixelScale: 1 | 2 | 3;
  musicVolume: number;
  sfxVolume: number;
  fov: number;
  muted: boolean;
}

export interface KillcamCameraPose {
  active: boolean;
  targetX: number;
  targetY: number;
  targetZ: number;
  targetYaw: number;
  targetPitch: number;
  targetColorHex: number;
  slowMo: boolean;
}

export interface RemotePlayerView {
  id: number;
  name: string;
  colorHex: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  hp: number;
  flags: number;
  kills: number;
  streak: number;
  isBot: boolean;
  cursorStyle?: number;
}

export interface AttackVfxPayload {
  attackerId: number;
  kind: number;
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
  charge: number;
  colorHex: number;
  isLocal: boolean;
  cursorStyle?: number;
}

export interface LeaderboardEntry {
  id: number;
  name: string;
  kills: number;
  streak: number;
  colorHex: number;
  isBot: boolean;
  isSelf: boolean;
}

export interface KillFeedEntry {
  id: number;
  killerName: string;
  killerColor: number;
  victimName: string;
  victimColor: number;
  attackKind: number;
  createdAt: number;
}

export interface TrickPopup {
  label: string;
  points: number;
  color: string;
  timestamp: number;
}

export interface HudState {
  hp: number;
  maxHp: number;
  speed: number;
  dashes: number;
  maxDashes: number;
  dashRechargePct: number;
  flow: number;
  styleScore: number;
  styleRank: string;
  styleColor: string;
  wheelUpCdPct: number;
  wheelDownCdPct: number;
  rmbCharge: number;
  dead: boolean;
  respawnTimer: number;
  kills: number;
  deaths: number;
  streak: number;
  killstreakTierName: string;
  killstreakColor: string;
  killstreakFlameLevel: number;
  killstreakBonusText: string;
  killstreakBanner: { label: string; sublabel: string; color: string; timestamp: number } | null;
  killcam: {
    active: boolean;
    killerName: string;
    killerColor: number;
    killerStreak: number;
    attackKind: number;
    remainingS: number;
    durationS: number;
    isReplay: boolean;
    slowMo: boolean;
  } | null;
  pingMs: number;
  fps: number;
  playerCount: number;
  leaderboard: LeaderboardEntry[];
  killfeed: KillFeedEntry[];
  trickPopup: TrickPopup | null;
  hitmarkerTimer: number;
  hitmarkerKill: boolean;
  wallrunSide: -1 | 0 | 1;
  sliding: boolean;
  hasWorldSlash: boolean;
  worldSlashCharge: number;
  nearAirOrb: 'jump' | 'dash' | 'boost' | null;
  points: number;
  equippedStyle: number;
  ownedStyles: number[];
  laserFiring?: boolean;
}
