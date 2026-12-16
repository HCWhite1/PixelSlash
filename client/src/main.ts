import './ui/styles.css';

import { getArenaData } from '../../shared/arena.js';
import { ATTACK_SPECS, evaluateDestructibleHits } from '../../shared/combat.js';
import {
  AttackKind,
  CORE_EXPLOSION_RADIUS,
  CURSOR_COLORS,
  DASH_CHARGES,
  DASH_RECHARGE_S,
  DESTRUCTIBLE_REGEN_MS,
  EYE_HEIGHT_SLIDE,
  EYE_HEIGHT_STAND,
  FLAG_DEAD,
  FLOW_MAX,
  MAX_HP,
  MAX_NAME_LENGTH,
  PHYSICS_FIXED_DT,
  RESPAWN_TIME_S,
  STYLE_RANKS,
} from '../../shared/constants.js';
import {
  createInitialMotionState,
  getMotionFlags,
  stepPlayerPhysics,
  type PlayerMotionState,
} from '../../shared/physics.js';
import type {
  AttackFxMsg,
  BlockUpdateMsg,
  DestructiblesFullMsg,
  HitMsg,
  KillMsg,
} from '../../shared/protocol.js';
import { AudioManager } from './audio/audioManager.js';
import { InputManager } from './engine/input.js';
import { NetClient, type ConnectionStatus } from './engine/netClient.js';
import { GameRenderer, type RendererLocalFrameInput } from './graphics/renderer.js';
import type {
  GameSettings,
  HudState,
  KillFeedEntry,
  RemotePlayerView,
  TrickPopup,
} from './types.js';
import { HudController } from './ui/hud.js';

const STORAGE_SETTINGS_KEY = 'pixelslash_settings_v1';
const STORAGE_NAME_KEY = 'pixelslash_name_v1';
const MAX_FRAME_DT = 0.05;
const KILLFEED_TTL_MS = 5500;
const KILLFEED_MAX = 4;

const DEFAULT_SETTINGS: GameSettings = {
  sensitivity: 1.0,
  pixelScale: 2,
  musicVolume: 0.35,
  sfxVolume: 0.7,
  fov: 95,
  muted: false,
  cursorColorIndex: 0,
};

function loadSettings(): GameSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    const pixelScale = parsed.pixelScale === 1 || parsed.pixelScale === 2 || parsed.pixelScale === 3
      ? parsed.pixelScale
      : DEFAULT_SETTINGS.pixelScale;
    const colorIdx =
      typeof parsed.cursorColorIndex === 'number' &&
      parsed.cursorColorIndex >= 0 &&
      parsed.cursorColorIndex < CURSOR_COLORS.length
        ? Math.floor(parsed.cursorColorIndex)
        : DEFAULT_SETTINGS.cursorColorIndex;
    return {
      sensitivity: clampNum(parsed.sensitivity, 0.2, 3.0, DEFAULT_SETTINGS.sensitivity),
      pixelScale,
      musicVolume: clampNum(parsed.musicVolume, 0, 1, DEFAULT_SETTINGS.musicVolume),
      sfxVolume: clampNum(parsed.sfxVolume, 0, 1, DEFAULT_SETTINGS.sfxVolume),
      fov: clampNum(parsed.fov, 75, 110, DEFAULT_SETTINGS.fov),
      muted: Boolean(parsed.muted),
      cursorColorIndex: colorIdx,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings: GameSettings): void {
  try {
    window.localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

function loadPlayerName(): string {
  try {
    const raw = window.localStorage.getItem(STORAGE_NAME_KEY);
    const cleaned = (raw ?? '').trim().slice(0, MAX_NAME_LENGTH);
    if (cleaned) return cleaned;
  } catch {
    // Ignore
  }
  return `RUNNER_${Math.floor(100 + Math.random() * 900)}`;
}

function savePlayerName(name: string): void {
  try {
    window.localStorage.setItem(STORAGE_NAME_KEY, name);
  } catch {
    // Ignore
  }
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function getStyleRank(score: number): { label: string; color: string } {
  let rank = STYLE_RANKS[0];
  for (let i = 0; i < STYLE_RANKS.length; i++) {
    if (score >= STYLE_RANKS[i].minScore) {
      rank = STYLE_RANKS[i];
    }
  }
  return rank;
}

class PixelSlashApp {
  private readonly arena = getArenaData();
  private settings: GameSettings;
  private playerName: string;

  private readonly container: HTMLElement;
  private readonly renderer: GameRenderer;
  private readonly audio: AudioManager;
  private readonly input: InputManager;
  private readonly net: NetClient;
  private readonly hud: HudController;

  // Destructible state synced with server (or simulated locally when offline)
  private readonly brokenMask: Uint8Array;
  private readonly blockHps: Float32Array;
  private readonly blockRegenAtMs: Float64Array;

  // Local player simulation state
  private motion: PlayerMotionState;
  private inGame = false;
  private localHp = MAX_HP;
  private localKills = 0;
  private localDeaths = 0;
  private localStreak = 0;
  private respawnTimer = 0;
  private awaitingServerSpawnSync = false;
  private sawServerDead = false;
  private respawnSent = false;

  // Combat cooldowns (ms timestamps via performance.now())
  private globalAttackReadyAtMs = 0;
  private wheelUpReadyAtMs = 0;
  private wheelDownReadyAtMs = 0;
  private pendingUppercut = false;
  private pendingSlam = false;

  // Flow / Style / Feedback state
  private flow = 0;
  private styleScore = 0;
  private lastStyleGainMs = 0;
  private trickPopup: TrickPopup | null = null;
  private hitmarkerTimer = 0;
  private hitmarkerKill = false;
  private readonly killfeed: KillFeedEntry[] = [];
  private nextKillfeedId = 1;

  // Loop timing & FPS
  private rafId = 0;
  private lastFrameMs = 0;
  private physicsAccum = 0;
  private fpsFrames = 0;
  private fpsSampleStartMs = 0;
  private currentFps = 60;
  private lastRemotes: readonly RemotePlayerView[] = [];

  constructor(container: HTMLElement, uiRoot: HTMLElement) {
    this.container = container;
    this.settings = loadSettings();
    this.playerName = loadPlayerName();

    const blockCount = this.arena.destructibles.length;
    this.brokenMask = new Uint8Array(blockCount);
    this.blockHps = new Float32Array(blockCount);
    this.blockRegenAtMs = new Float64Array(blockCount);
    for (let i = 0; i < blockCount; i++) {
      this.blockHps[i] = this.arena.destructibles[i].maxHp;
    }

    const firstSpawn = this.arena.spawns[0] ?? { x: 0, y: 2, z: 32, yaw: 0 };
    this.motion = createInitialMotionState(firstSpawn.x, firstSpawn.y, firstSpawn.z, firstSpawn.yaw);

    this.renderer = new GameRenderer(container, this.settings);
    this.renderer.setLocalColor(this.settings.cursorColorIndex);

    this.audio = new AudioManager(this.settings);

    this.input = new InputManager(container, this.settings, {
      onPointerLockChange: (locked) => this.handlePointerLockChange(locked),
      onToggleMute: () => this.toggleMute(),
      onToggleHelp: () => {
        if (this.inGame) this.hud.toggleHelp();
      },
      onRespawnTrigger: () => this.tryManualRespawn(),
    });
    this.input.setLook(firstSpawn.yaw, 0);

    this.hud = new HudController(uiRoot, this.settings, this.playerName, {
      onPlay: (name) => this.handleDropIn(name),
      onResume: () => this.handleResume(),
      onReturnToMenu: () => this.handleReturnToMenu(),
      onSettingsChange: (partial) => this.applySettings(partial),
      onNameChange: (name) => {
        this.playerName = name;
        savePlayerName(name);
      },
      onToggleMute: () => this.toggleMute(),
    });

    this.net = new NetClient({
      onWelcome: () => {
        this.awaitingServerSpawnSync = true;
        this.hud.setConnectionStatus('connected', this.net.getPlayerCount());
      },
      onDestructiblesFull: (msg) => this.handleDestructiblesFull(msg),
      onBlockUpdate: (msg) => this.handleBlockUpdate(msg),
      onAttackFx: (msg) => this.handleRemoteAttackFx(msg),
      onHit: (msg) => this.handleServerHit(msg),
      onKill: (msg) => this.handleServerKill(msg),
      onConnectionChange: (status) => this.handleConnectionChange(status),
    });

    // Connect immediately in background so Drop-In menu shows live player count & arena sync!
    this.net.connect(this.playerName, this.settings.cursorColorIndex);
    this.hud.showMenu();
    this.container.addEventListener('click', this.handleContainerClick);

    this.lastFrameMs = performance.now();
    this.fpsSampleStartMs = this.lastFrameMs;
    this.rafId = window.requestAnimationFrame(this.loop);
  }

  public dispose(): void {
    window.cancelAnimationFrame(this.rafId);
    this.container.removeEventListener('click', this.handleContainerClick);
    this.net.dispose();
    this.input.dispose();
    this.audio.dispose();
    this.hud.dispose();
    this.renderer.dispose();
  }

  private getLocalColorHex(): number {
    return CURSOR_COLORS[this.settings.cursorColorIndex] ?? CURSOR_COLORS[0];
  }

  private applySettings(partial: Partial<GameSettings>): void {
    const prevColor = this.settings.cursorColorIndex;
    this.settings = { ...this.settings, ...partial };
    saveSettings(this.settings);

    this.renderer.setSettings(this.settings);
    if (this.settings.cursorColorIndex !== prevColor) {
      this.renderer.setLocalColor(this.settings.cursorColorIndex);
      this.net.updateProfile(this.playerName, this.settings.cursorColorIndex);
    }
    this.input.setSettings(this.settings);
    this.audio.setSettings(this.settings);
    this.hud.syncSettings(this.settings);
  }

  private toggleMute(): void {
    this.applySettings({ muted: !this.settings.muted });
  }

  private handleDropIn(name: string): void {
    this.playerName = name;
    savePlayerName(name);
    this.audio.unlockAndStart();
    this.net.updateProfile(this.playerName, this.settings.cursorColorIndex);

    this.inGame = true;
    const selfSnap = this.net.getSelfSnapshotActor();
    if (selfSnap && !(selfSnap.flags & FLAG_DEAD)) {
      this.snapToServerActor(selfSnap.x, selfSnap.y, selfSnap.z, selfSnap.yaw, selfSnap.hp || MAX_HP);
      this.awaitingServerSpawnSync = false;
    } else {
      this.respawnAtBestSpawn(false);
      this.awaitingServerSpawnSync = this.net.isConnected();
    }
    this.sendCurrentState(performance.now(), true);
    this.hud.enterGame();
    this.input.setActive(true);
    this.input.requestPointerLock();
    this.audio.playRespawn();
  }

  private readonly handleContainerClick = (): void => {
    if (this.inGame && !this.input.isPointerLocked() && !this.hud.isSettingsOpen()) {
      this.audio.unlockAndStart();
      this.input.requestPointerLock();
    }
  };

  private handleResume(): void {
    if (!this.inGame) return;
    this.audio.unlockAndStart();
    this.hud.hideSettings();
    this.input.requestPointerLock();
  }

  private handleReturnToMenu(): void {
    this.inGame = false;
    this.input.setActive(false);
    this.input.exitPointerLock();
    this.hud.showMenu();
  }

  private handlePointerLockChange(locked: boolean): void {
    if (!this.inGame) return;
    if (locked) {
      this.hud.hideSettings();
    } else {
      this.hud.showSettings();
    }
  }

  private handleConnectionChange(status: ConnectionStatus): void {
    this.hud.setConnectionStatus(status, this.net.getPlayerCount());
    if (status === 'connected' && this.inGame) {
      this.sendCurrentState(performance.now(), true);
    }
  }

  private handleDestructiblesFull(msg: DestructiblesFullMsg): void {
    const count = Math.min(this.arena.destructibles.length, msg.states.length);
    for (let i = 0; i < count; i++) {
      this.blockHps[i] = msg.states[i].hp;
      this.brokenMask[i] = msg.states[i].broken ? 1 : 0;
      this.blockRegenAtMs[i] = 0;
    }
    this.renderer.syncAllDestructibles(msg.states);
  }

  private handleBlockUpdate(msg: BlockUpdateMsg): void {
    const id = msg.blockId;
    if (id < 0 || id >= this.arena.destructibles.length) return;
    const def = this.arena.destructibles[id];
    const wasBroken = this.brokenMask[id] !== 0;

    this.blockHps[id] = msg.hp;
    this.brokenMask[id] = msg.broken ? 1 : 0;
    this.renderer.updateDestructible(id, msg.hp, def.maxHp, msg.broken, msg.regenPct);

    if (!wasBroken && msg.broken) {
      const isCore = def.kind === 'core';
      this.renderer.spawnBlockBreakVfx(id, isCore);
      const dist = Math.hypot(
        def.x - this.motion.pos.x,
        def.y - this.motion.pos.y,
        def.z - this.motion.pos.z
      );
      if (dist <= 34) {
        this.audio.playBlockBreak(isCore);
        if (isCore && dist <= 16) {
          this.renderer.triggerScreenShake(0.45 * (1 - dist / 18));
        }
      }
    }
  }

  private handleRemoteAttackFx(msg: AttackFxMsg): void {
    if (msg.attackerId === this.net.getSelfId()) return;
    const entry = this.net.getRosterEntry(msg.attackerId);
    const colorHex = entry ? (CURSOR_COLORS[entry.colorIndex] ?? CURSOR_COLORS[0]) : CURSOR_COLORS[0];
    this.renderer.spawnAttackVfx({
      attackerId: msg.attackerId,
      kind: msg.kind,
      ox: msg.ox,
      oy: msg.oy,
      oz: msg.oz,
      dx: msg.dx,
      dy: msg.dy,
      dz: msg.dz,
      charge: msg.charge,
      colorHex,
      isLocal: false,
    });
  }

  private handleServerHit(msg: HitMsg): void {
    const selfId = this.net.getSelfId();
    if (!selfId) return;

    if (msg.targetId === selfId) {
      // Authoritative knockback + HP update on local player
      this.motion.vel.x += msg.kvx;
      this.motion.vel.y += msg.kvy;
      this.motion.vel.z += msg.kvz;
      if (msg.kvy > 2.0) {
        this.motion.grounded = false;
        this.motion.sliding = false;
      }

      this.localHp = msg.newHp;
      this.renderer.triggerDamageFlash();
      this.renderer.triggerScreenShake(0.3 + Math.min(0.42, msg.damage / 95));
      this.audio.playDamaged();

      if (msg.killed && !this.motion.dead) {
        const attacker = this.net.getRosterEntry(msg.attackerId);
        const killerName = attacker ? attacker.name : `RUNNER_${msg.attackerId}`;
        const killerColor = attacker
          ? (CURSOR_COLORS[attacker.colorIndex] ?? CURSOR_COLORS[1])
          : CURSOR_COLORS[1];
        this.enterDeadState(killerName, killerColor, msg.attackKind);
      }
    } else if (msg.attackerId === selfId) {
      // Confirmed hit by local player!
      this.hitmarkerTimer = msg.killed ? 0.36 : 0.2;
      this.hitmarkerKill = msg.killed;
      this.audio.playHit(msg.killed);

      const victimPos = this.net.getActorPosition(msg.targetId);
      if (victimPos) {
        this.renderer.spawnHitVfx(
          victimPos.x,
          victimPos.y + 1.0,
          victimPos.z,
          this.getLocalColorHex(),
          msg.killed
        );
      }

      if (msg.killed) {
        // Refund 1 Dash charge on elimination!
        this.motion.dashCharges = Math.min(DASH_CHARGES, this.motion.dashCharges + 1);
        this.audio.playKillFanfare();
        this.addFlow(28);
        this.addTrick('ELIMINATION!', 250, '#ff2a85');
      } else {
        this.addFlow(10);
        this.addStyle(45);
      }
    }
  }

  private handleServerKill(msg: KillMsg): void {
    const selfId = this.net.getSelfId();
    const killerMeta = this.net.getRosterEntry(msg.killerId);
    const victimMeta = this.net.getRosterEntry(msg.victimId);

    const killerName =
      msg.attackKind === 255 || msg.killerId === 0
        ? 'THE VOID'
        : msg.killerId === selfId
          ? this.playerName
          : killerMeta
            ? killerMeta.name
            : `RUNNER_${msg.killerId}`;
    const killerColor =
      msg.attackKind === 255 || msg.killerId === 0
        ? CURSOR_COLORS[1]
        : msg.killerId === selfId
          ? this.getLocalColorHex()
          : killerMeta
            ? (CURSOR_COLORS[killerMeta.colorIndex] ?? CURSOR_COLORS[0])
            : CURSOR_COLORS[1];

    const victimName =
      msg.victimId === selfId
        ? this.playerName
        : victimMeta
          ? victimMeta.name
          : `RUNNER_${msg.victimId}`;
    const victimColor =
      msg.victimId === selfId
        ? this.getLocalColorHex()
        : victimMeta
          ? (CURSOR_COLORS[victimMeta.colorIndex] ?? CURSOR_COLORS[0])
          : CURSOR_COLORS[0];

    this.killfeed.unshift({
      id: this.nextKillfeedId++,
      killerName,
      killerColor,
      victimName,
      victimColor,
      attackKind: msg.attackKind,
      createdAt: performance.now(),
    });
    if (this.killfeed.length > KILLFEED_MAX) {
      this.killfeed.length = KILLFEED_MAX;
    }

    if (msg.killerId === selfId && msg.victimId !== selfId) {
      this.localKills++;
      this.localStreak = Math.max(this.localStreak + 1, msg.killerStreak);
    }
    if (msg.victimId === selfId && !this.motion.dead) {
      this.enterDeadState(killerName, killerColor, msg.attackKind);
    }
  }

  private enterDeadState(killerName: string, killerColorHex: number, attackKind: number): void {
    if (this.motion.dead) return;
    this.motion.dead = true;
    this.motion.slamming = false;
    this.motion.sliding = false;
    this.motion.wallrunSide = 0;
    this.localHp = 0;
    this.localDeaths++;
    this.localStreak = 0;
    this.respawnTimer = RESPAWN_TIME_S;
    this.awaitingServerSpawnSync = true;
    this.sawServerDead = false;
    this.respawnSent = false;
    this.flow = Math.max(0, this.flow * 0.35);
    this.hud.setDeathInfo(killerName, killerColorHex, attackKind);
    this.sendCurrentState(performance.now(), true);
  }

  private tryManualRespawn(): void {
    if (!this.inGame || !this.motion.dead) return;
    if (this.respawnTimer <= 0.35) {
      if (this.net.isConnected()) {
        this.net.sendRespawn();
      } else {
        this.respawnAtBestSpawn(true);
      }
    }
  }

  private snapToServerActor(x: number, y: number, z: number, yaw: number, hp: number): void {
    this.motion = createInitialMotionState(x, y, z, yaw);
    this.input.setLook(yaw, 0);
    this.localHp = hp;
    this.respawnTimer = 0;
    this.pendingUppercut = false;
    this.pendingSlam = false;
  }

  private respawnAtBestSpawn(notifyServer: boolean): void {
    const spawns = this.arena.spawns;
    let bestSpawn = spawns[0] ?? { x: 0, y: 2, z: 32, yaw: 0 };

    if (spawns.length > 0) {
      if (this.lastRemotes.length === 0) {
        bestSpawn = spawns[Math.floor(Math.random() * spawns.length)];
      } else {
        // Pick spawn maximizing minimum distance to active remote players
        let bestMinDistSq = -1;
        for (let i = 0; i < spawns.length; i++) {
          const sp = spawns[i];
          let minDistSq = Infinity;
          for (let j = 0; j < this.lastRemotes.length; j++) {
            const r = this.lastRemotes[j];
            const dx = sp.x - r.x;
            const dz = sp.z - r.z;
            const d2 = dx * dx + dz * dz;
            if (d2 < minDistSq) minDistSq = d2;
          }
          // Add slight randomness among well-spaced spawns
          const score = minDistSq + Math.random() * 64;
          if (score > bestMinDistSq) {
            bestMinDistSq = score;
            bestSpawn = sp;
          }
        }
      }
    }

    this.motion = createInitialMotionState(bestSpawn.x, bestSpawn.y, bestSpawn.z, bestSpawn.yaw);
    this.input.setLook(bestSpawn.yaw, 0);
    this.localHp = MAX_HP;
    this.respawnTimer = 0;
    this.pendingUppercut = false;
    this.pendingSlam = false;

    if (notifyServer) {
      this.net.sendRespawn();
      this.sendCurrentState(performance.now(), true);
      this.audio.playRespawn();
    }
  }

  private addFlow(amount: number): void {
    this.flow = Math.min(FLOW_MAX, this.flow + amount);
  }

  private addStyle(points: number): void {
    this.styleScore += points;
    this.lastStyleGainMs = performance.now();
  }

  private addTrick(label: string, points: number, color: string): void {
    this.addStyle(points);
    this.trickPopup = {
      label,
      points,
      color,
      timestamp: performance.now(),
    };
  }

  private getAimOriginAndDir(): {
    ox: number;
    oy: number;
    oz: number;
    dx: number;
    dy: number;
    dz: number;
  } {
    const eyeHeight = this.motion.sliding ? EYE_HEIGHT_SLIDE : EYE_HEIGHT_STAND;
    const cosP = Math.cos(this.motion.pitch);
    const dx = -Math.sin(this.motion.yaw) * cosP;
    const dy = Math.sin(this.motion.pitch);
    const dz = -Math.cos(this.motion.yaw) * cosP;
    return {
      ox: this.motion.pos.x,
      oy: this.motion.pos.y + eyeHeight,
      oz: this.motion.pos.z,
      dx,
      dy,
      dz,
    };
  }

  private executeAttack(kind: AttackKind, charge: number, nowMs: number): void {
    const aim = this.getAimOriginAndDir();
    const speed = Math.hypot(this.motion.vel.x, this.motion.vel.z);
    const clampedCharge = Math.max(0, Math.min(1, charge));

    // For ground slams / novas, anchor origin at player's feet/body center
    const ox = aim.ox;
    const oy =
      kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova
        ? this.motion.pos.y + 0.45
        : aim.oy;
    const oz = aim.oz;

    this.renderer.spawnAttackVfx({
      attackerId: this.net.getSelfId(),
      kind,
      ox,
      oy,
      oz,
      dx: aim.dx,
      dy: aim.dy,
      dz: aim.dz,
      charge: clampedCharge,
      colorHex: this.getLocalColorHex(),
      isLocal: true,
    });

    this.net.sendAttack({
      kind,
      charge: clampedCharge,
      ox,
      oy,
      oz,
      dx: aim.dx,
      dy: aim.dy,
      dz: aim.dz,
      speed,
      clientTimeMs: Math.round(nowMs) >>> 0,
    });

    // Offline/solo sandbox destructibles so arena stays 100% interactive without a server
    if (!this.net.isConnected()) {
      this.applyOfflineBlockDamage(kind, { x: ox, y: oy, z: oz }, { x: aim.dx, y: aim.dy, z: aim.dz }, clampedCharge, speed, nowMs);
    }
  }

  private applyOfflineBlockDamage(
    kind: AttackKind,
    origin: { x: number; y: number; z: number },
    dir: { x: number; y: number; z: number },
    charge: number,
    speed: number,
    nowMs: number
  ): void {
    const hits = evaluateDestructibleHits(kind, origin, dir, charge, speed, this.arena, this.brokenMask);
    if (hits.length === 0) return;

    const spec = ATTACK_SPECS[kind];
    let dmg = spec.blockDamage;
    if (kind === AttackKind.FlashWave) {
      dmg *= 1 + charge * 1.1;
    } else if (kind === AttackKind.FlashSlam) {
      dmg *= 1 + charge * 0.75;
    }

    const coresToDetonate: number[] = [];
    for (let i = 0; i < hits.length; i++) {
      const id = hits[i];
      if (this.brokenMask[id]) continue;
      this.damageOfflineBlock(id, dmg, nowMs, coresToDetonate);
    }

    // Chain-explode energy cores locally
    while (coresToDetonate.length > 0) {
      const coreId = coresToDetonate.pop()!;
      const core = this.arena.destructibles[coreId];
      this.addTrick('CORE DETONATION!', 200, '#ff2a85');
      this.renderer.triggerScreenShake(0.45);
      for (let i = 0; i < this.arena.destructibles.length; i++) {
        if (this.brokenMask[i] || i === coreId) continue;
        const d = this.arena.destructibles[i];
        const dist = Math.hypot(d.x - core.x, d.y - core.y, d.z - core.z);
        if (dist <= CORE_EXPLOSION_RADIUS) {
          this.damageOfflineBlock(i, 80, nowMs, coresToDetonate);
        }
      }
    }
  }

  private damageOfflineBlock(
    id: number,
    dmg: number,
    nowMs: number,
    coresToDetonate: number[]
  ): void {
    const def = this.arena.destructibles[id];
    const nextHp = Math.max(0, this.blockHps[id] - dmg);
    this.blockHps[id] = nextHp;

    if (nextHp <= 0) {
      this.brokenMask[id] = 1;
      this.blockRegenAtMs[id] = nowMs + DESTRUCTIBLE_REGEN_MS;
      const isCore = def.kind === 'core';
      this.renderer.updateDestructible(id, 0, def.maxHp, true, 0);
      this.renderer.spawnBlockBreakVfx(id, isCore);
      this.audio.playBlockBreak(isCore);
      this.addFlow(isCore ? 18 : 6);
      this.addStyle(isCore ? 120 : 30);
      if (isCore) {
        coresToDetonate.push(id);
      }
    } else {
      this.renderer.updateDestructible(id, nextHp, def.maxHp, false, 0);
    }
  }

  private tickOfflineBlockRegen(nowMs: number): void {
    if (this.net.isConnected()) return;
    for (let i = 0; i < this.arena.destructibles.length; i++) {
      if (!this.brokenMask[i]) continue;
      const regenAt = this.blockRegenAtMs[i];
      if (regenAt <= 0) continue;
      const remaining = regenAt - nowMs;
      const def = this.arena.destructibles[i];
      if (remaining <= 0) {
        this.brokenMask[i] = 0;
        this.blockHps[i] = def.maxHp;
        this.blockRegenAtMs[i] = 0;
        this.renderer.updateDestructible(i, def.maxHp, def.maxHp, false, 1);
      } else {
        const regenPct = Math.max(0, Math.min(1, 1 - remaining / DESTRUCTIBLE_REGEN_MS));
        this.renderer.updateDestructible(i, 0, def.maxHp, true, regenPct);
      }
    }
  }

  private processCombatInputs(nowMs: number): void {
    if (!this.inGame || this.motion.dead || !this.input.isPointerLocked()) return;

    const horizSpeed = Math.hypot(this.motion.vel.x, this.motion.vel.z);

    // 1. Wheel Up / Q -> Uppercut
    if (nowMs >= this.wheelUpReadyAtMs && this.input.consumeWheelUp(nowMs)) {
      this.wheelUpReadyAtMs = nowMs + ATTACK_SPECS[AttackKind.Uppercut].cooldownMs;
      this.pendingUppercut = true;
      this.renderer.triggerViewmodelAttack(AttackKind.Uppercut, 0);
      this.audio.playUppercut();
      this.renderer.triggerScreenShake(0.22);
      this.hud.triggerCrosshairSlash(AttackKind.Uppercut);
      this.addFlow(12);
      this.addTrick('UPPERCUT!', 100, '#00f5ff');
      this.executeAttack(AttackKind.Uppercut, 0, nowMs);
      return;
    }

    // 2. Wheel Down / F -> Airborne Meteor Slam dive OR Grounded Flash Nova
    if (nowMs >= this.wheelDownReadyAtMs && this.input.consumeWheelDown(nowMs)) {
      if (!this.motion.grounded) {
        this.wheelDownReadyAtMs = nowMs + ATTACK_SPECS[AttackKind.FlashSlam].cooldownMs;
        this.pendingSlam = true;
        this.renderer.triggerViewmodelAttack(AttackKind.FlashSlam, 0);
        this.audio.playSlamDive();
        this.renderer.triggerScreenShake(0.14);
      } else {
        this.wheelDownReadyAtMs = nowMs + ATTACK_SPECS[AttackKind.FlashNova].cooldownMs;
        this.renderer.triggerViewmodelAttack(AttackKind.FlashNova, 0);
        this.audio.playSlamImpact(0.72);
        this.renderer.triggerScreenShake(0.32);
        this.hud.triggerCrosshairSlash(AttackKind.FlashNova);
        this.addFlow(14);
        this.addTrick('FLASH NOVA!', 130, '#a855f7');
        this.executeAttack(AttackKind.FlashNova, 0, nowMs);
      }
      return;
    }

    // 3. RMB Release -> Flash Wave (scales with charge 0..1)
    if (nowMs >= this.globalAttackReadyAtMs) {
      const releasedCharge = this.input.consumeRmbRelease(nowMs);
      if (releasedCharge !== null) {
        this.globalAttackReadyAtMs = nowMs + ATTACK_SPECS[AttackKind.FlashWave].cooldownMs;
        this.renderer.triggerViewmodelAttack(AttackKind.FlashWave, releasedCharge);
        this.audio.playFlashWave(releasedCharge);
        this.renderer.triggerScreenShake(0.13 + releasedCharge * 0.28);
        this.hud.triggerCrosshairSlash(AttackKind.FlashWave);
        if (releasedCharge >= 0.72) {
          this.addFlow(16);
          this.addTrick('HYPER FLASH WAVE!', 160, '#ff2a85');
        }
        this.executeAttack(AttackKind.FlashWave, releasedCharge, nowMs);
        return;
      }
    }

    // 4. LMB -> Rapid 3-hit Slash Combo (with input buffering)
    if (nowMs >= this.globalAttackReadyAtMs && this.input.hasPendingLmb(nowMs)) {
      const kind = this.input.consumeLmbSlash(nowMs);
      this.globalAttackReadyAtMs = nowMs + ATTACK_SPECS[kind].cooldownMs;
      this.renderer.triggerViewmodelAttack(kind, 0);
      this.audio.playSlash(kind);
      this.renderer.triggerScreenShake(kind === AttackKind.Slash3 ? 0.2 : 0.08);
      this.hud.triggerCrosshairSlash(kind);
      if (horizSpeed >= 24) {
        this.addFlow(10);
        this.addTrick('MOMENTUM SLASH!', 140, '#ffb800');
      }
      this.executeAttack(kind, 0, nowMs);
    }
  }

  private sendCurrentState(nowMs: number, force = false): void {
    this.net.sendState(
      {
        clientTimeMs: Math.round(nowMs) >>> 0,
        x: this.motion.pos.x,
        y: this.motion.pos.y,
        z: this.motion.pos.z,
        vx: this.motion.vel.x,
        vy: this.motion.vel.y,
        vz: this.motion.vel.z,
        yaw: this.motion.yaw,
        pitch: this.motion.pitch,
        flags: getMotionFlags(this.motion),
      },
      nowMs,
      force
    );
  }

  private readonly loop = (nowMs: number): void => {
    const rawDt = Math.max(0, (nowMs - this.lastFrameMs) / 1000);
    const dt = Math.min(MAX_FRAME_DT, rawDt);
    this.lastFrameMs = nowMs;

    // Update FPS counter twice per second
    this.fpsFrames++;
    if (nowMs - this.fpsSampleStartMs >= 500) {
      this.currentFps = Math.round((this.fpsFrames * 1000) / Math.max(1, nowMs - this.fpsSampleStartMs));
      this.fpsFrames = 0;
      this.fpsSampleStartMs = nowMs;
    }

    this.input.update(dt, nowMs);
    this.processCombatInputs(nowMs);

    // Fixed 120Hz local physics simulation
    if (this.inGame) {
      if (this.motion.dead) {
        this.physicsAccum = 0;
        this.respawnTimer = Math.max(0, this.respawnTimer - dt);
        if (this.respawnTimer <= 0) {
          if (this.net.isConnected()) {
            if (!this.respawnSent) {
              this.net.sendRespawn();
              this.respawnSent = true;
            }
          } else {
            this.respawnAtBestSpawn(false);
          }
        }
      } else {
        this.physicsAccum += dt;
        let firstSubstep = true;
        while (this.physicsAccum >= PHYSICS_FIXED_DT) {
          const moveInput = this.input.getMoveInput(
            firstSubstep && this.pendingUppercut,
            firstSubstep && this.pendingSlam
          );
          if (firstSubstep) {
            this.input.consumeStepEdges();
            this.pendingUppercut = false;
            this.pendingSlam = false;
            firstSubstep = false;
          }

          const ev = stepPlayerPhysics(this.motion, moveInput, PHYSICS_FIXED_DT, this.brokenMask);
          this.handlePhysicsEvents(ev, nowMs);
          this.physicsAccum -= PHYSICS_FIXED_DT;

          if (this.motion.dead) {
            this.physicsAccum = 0;
            break;
          }
        }
      }

      // Passive Flow & Style decay when idle
      const horizSpeed = Math.hypot(this.motion.vel.x, this.motion.vel.z);
      if (horizSpeed >= 24 && !this.motion.dead) {
        this.addFlow(dt * 4.5);
      } else {
        this.flow = Math.max(0, this.flow - dt * 5.5);
      }
      if (this.styleScore > 0 && nowMs - this.lastStyleGainMs > 3200) {
        this.styleScore = Math.max(0, this.styleScore - dt * 95);
      }

      // Send authoritative local state at 20Hz
      this.sendCurrentState(nowMs, false);
    } else {
      this.physicsAccum = 0;
    }

    // Tick offline destructibles regen if disconnected
    this.tickOfflineBlockRegen(nowMs);

    // Decay hitmarker & prune old killfeed entries
    if (this.hitmarkerTimer > 0) {
      this.hitmarkerTimer = Math.max(0, this.hitmarkerTimer - dt);
    }
    while (
      this.killfeed.length > 0 &&
      nowMs - this.killfeed[this.killfeed.length - 1].createdAt > KILLFEED_TTL_MS
    ) {
      this.killfeed.pop();
    }

    // Sync kills/streak & authoritative spawn/respawn from server snapshot
    const selfSnap = this.net.getSelfSnapshotActor();
    if (selfSnap) {
      this.localKills = selfSnap.kills;
      this.localStreak = selfSnap.streak;
      if (selfSnap.flags & FLAG_DEAD) {
        this.sawServerDead = true;
      } else if (
        this.inGame &&
        this.awaitingServerSpawnSync &&
        (!this.motion.dead || this.sawServerDead || this.respawnTimer <= 0.15)
      ) {
        const wasDead = this.motion.dead;
        this.snapToServerActor(selfSnap.x, selfSnap.y, selfSnap.z, selfSnap.yaw, selfSnap.hp || MAX_HP);
        this.awaitingServerSpawnSync = false;
        this.sawServerDead = false;
        this.respawnSent = false;
        if (wasDead) {
          this.audio.playRespawn();
        }
      }
    }

    // Interpolate remote players (100ms buffer)
    const remotes = this.net.getInterpolatedRemotes(nowMs);
    this.lastRemotes = remotes;

    // Render 3D scene
    const frameInput: RendererLocalFrameInput = {
      dt,
      nowMs,
      inGame: this.inGame,
      x: this.motion.pos.x,
      y: this.motion.pos.y,
      z: this.motion.pos.z,
      vx: this.motion.vel.x,
      vy: this.motion.vel.y,
      vz: this.motion.vel.z,
      yaw: this.motion.yaw,
      pitch: this.motion.pitch,
      grounded: this.motion.grounded,
      sliding: this.motion.sliding,
      wallrunSide: this.motion.wallrunSide,
      dashing: this.motion.dashTimer > 0,
      slamming: this.motion.slamming,
      dead: this.motion.dead,
      rmbCharge: this.input.getRmbCharge(),
      colorIndex: this.settings.cursorColorIndex,
    };
    this.renderer.render(frameInput, remotes);

    // Update HUD
    if (this.inGame) {
      const styleInfo = getStyleRank(this.styleScore);
      const upCdSpan = ATTACK_SPECS[AttackKind.Uppercut].cooldownMs;
      const downCdSpan = ATTACK_SPECS[AttackKind.FlashSlam].cooldownMs;
      const wheelUpCdPct = Math.max(0, (this.wheelUpReadyAtMs - nowMs) / upCdSpan);
      const wheelDownCdPct = Math.max(0, (this.wheelDownReadyAtMs - nowMs) / downCdSpan);

      const hudState: HudState = {
        hp: this.localHp,
        maxHp: MAX_HP,
        speed: Math.hypot(this.motion.vel.x, this.motion.vel.z),
        dashes: this.motion.dashCharges,
        maxDashes: DASH_CHARGES,
        dashRechargePct:
          this.motion.dashCharges < DASH_CHARGES
            ? Math.max(0, Math.min(1, this.motion.dashRechargeTimer / DASH_RECHARGE_S))
            : 1,
        flow: this.flow,
        styleScore: this.styleScore,
        styleRank: styleInfo.label,
        styleColor: styleInfo.color,
        wheelUpCdPct,
        wheelDownCdPct,
        rmbCharge: this.input.getRmbCharge(),
        dead: this.motion.dead,
        respawnTimer: this.respawnTimer,
        kills: this.localKills,
        deaths: this.localDeaths,
        streak: this.localStreak,
        pingMs: this.net.getPingMs(),
        fps: this.currentFps,
        playerCount: this.net.getPlayerCount(),
        leaderboard: this.net.buildLeaderboard(
          this.playerName,
          this.settings.cursorColorIndex,
          this.localKills,
          this.localStreak
        ),
        killfeed: this.killfeed,
        trickPopup: this.trickPopup,
        hitmarkerTimer: this.hitmarkerTimer,
        hitmarkerKill: this.hitmarkerKill,
        wallrunSide: this.motion.wallrunSide,
        sliding: this.motion.sliding,
      };
      this.hud.update(hudState, nowMs);
    } else if (this.net.isConnected()) {
      // Keep live player count fresh in Drop-In Menu
      this.hud.setConnectionStatus('connected', this.net.getPlayerCount());
    }

    this.rafId = window.requestAnimationFrame(this.loop);
  };

  private handlePhysicsEvents(
    ev: ReturnType<typeof stepPlayerPhysics>,
    nowMs: number
  ): void {
    const colorHex = this.getLocalColorHex();

    if (ev.dashed) {
      this.audio.playDash();
      this.renderer.spawnDashVfx(
        this.motion.pos.x,
        this.motion.pos.y,
        this.motion.pos.z,
        this.motion.dashDirX,
        this.motion.dashDirZ,
        colorHex
      );
      this.renderer.triggerScreenShake(0.14);
      this.addFlow(6);
    }

    if (ev.dashSlide) {
      this.audio.playSlideBoost();
      this.addFlow(14);
      this.addTrick('DASH-SLIDE!', 120, '#00f5ff');
    }

    if (ev.slideHop) {
      this.addFlow(10);
      this.addTrick('SLIDE-HOP!', 90, '#39ff14');
    }

    if (ev.wallKick) {
      this.audio.playWallKick();
      this.renderer.spawnWallKickVfx(
        this.motion.pos.x,
        this.motion.pos.y,
        this.motion.pos.z,
        this.motion.wallNormalX,
        this.motion.wallNormalZ,
        colorHex
      );
      this.addFlow(12);
      this.addTrick('WALL-KICK!', 110, '#a855f7');
    }

    if (ev.wallrunStart) {
      this.addFlow(5);
    }

    if (ev.jumpPad) {
      this.audio.playJumpPad();
      this.renderer.spawnJumpPadVfx(this.motion.pos.x, this.motion.pos.y, this.motion.pos.z);
      this.renderer.triggerScreenShake(0.18);
      this.addFlow(10);
      this.addTrick('LAUNCH PAD!', 80, '#ffb800');
    }

    if (ev.slamLanded) {
      const intensity = Math.max(0.25, Math.min(1, (ev.slamImpactSpeed - 18) / 26));
      this.audio.playSlamImpact(intensity);
      this.renderer.triggerScreenShake(0.32 + intensity * 0.42);
      this.hud.triggerCrosshairSlash(AttackKind.FlashSlam);
      this.addFlow(18);
      this.addTrick('METEOR SLAM!', 150, '#ff2a85');
      this.executeAttack(AttackKind.FlashSlam, intensity, nowMs);
    }

    if (ev.slamBounce) {
      this.audio.playJumpPad();
      this.addFlow(20);
      this.addTrick('SLAM-BOUNCE!', 180, '#ff2a85');
    }

    if (ev.fellInVoid) {
      this.audio.playDamaged();
      this.renderer.triggerDamageFlash();
      this.renderer.triggerScreenShake(0.45);
      this.enterDeadState('THE VOID', CURSOR_COLORS[1], AttackKind.FlashSlam);
    }
  }
}

const container = document.getElementById('game-container');
const uiRoot = document.getElementById('ui-root');

if (!container || !uiRoot) {
  throw new Error('PIXELSLASH root elements (#game-container, #ui-root) not found.');
}

const app = new PixelSlashApp(container, uiRoot);
window.addEventListener('beforeunload', () => app.dispose());
