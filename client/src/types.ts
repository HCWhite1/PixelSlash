export interface GameSettings {
  sensitivity: number;
  pixelScale: 1 | 2 | 3;
  musicVolume: number;
  sfxVolume: number;
  fov: number;
  muted: boolean;
  cursorColorIndex: number;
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
}
