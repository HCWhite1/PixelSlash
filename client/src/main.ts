import './ui/styles.css';

import { CENTER_SPAWNS, getArenaData, raycastArenaSurface, type AirOrbKind } from '../../shared/arena.js';
import {
  ATTACK_SPECS,
  computeBlockDamage,
  evaluateDestructibleHits,
  getKitDamageMultiplier,
  getKitRangeMultiplier,
} from '../../shared/combat.js';
import {
  ARENA_HALF_EXTENT,
  AttackKind,
  CORE_EXPLOSION_RADIUS,
  CURSOR_COLORS,
  CURSOR_COSMETICS,
  CursorStyleId,
  DASH_CHARGES,
  DASH_RECHARGE_S,
  DESTRUCTIBLE_REGEN_MS,
  EYE_HEIGHT_SLIDE,
  EYE_HEIGHT_STAND,
  FLAG_DEAD,
  FLAG_WORLD_SLASH,
  FLAG_WS_CHARGING,
  FLOW_MAX,
  MAX_HP,
  MAX_NAME_LENGTH,
  MAX_OVERHEALTH_HP,
  PHYSICS_FIXED_DT,
  PickupKind,
  RESPAWN_TIME_S,
  SHIELD_BONUS_HP,
  SHIELD_RESPAWN_MS,
  STYLE_RANKS,
  VOID_RESPAWN_TIME_S,
  WORLD_SLASH_RESPAWN_MS,
  getCursorKit,
  getKillstreakTier,
  type KillstreakTier,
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
  PickupUpdateMsg,
  PickupsFullMsg,
  WelcomeMsg,
} from '../../shared/protocol.js';
import { AudioManager } from './audio/audioManager.js';
import { InputManager } from './engine/input.js';
import { KillcamController } from './engine/killcam.js';
import { NetClient, type ConnectionStatus } from './engine/netClient.js';
import { GameRenderer, type RendererLocalFrameInput } from './graphics/renderer.js';
import type {
  AttackVfxPayload,
  GameSettings,
  HudState,
  KillFeedEntry,
  KillcamCameraPose,
  RemotePlayerView,
  TrickPopup,
} from './types.js';
import { HudController } from './ui/hud.js';

const STORAGE_SETTINGS_KEY = 'pixelslash_settings_v2';
const LEGACY_SETTINGS_KEY = 'pixelslash_settings_v1';
const STORAGE_NAME_KEY = 'pixelslash_name_v1';
const STORAGE_SHOP_KEY = 'pixelslash_shop_v1';
const MAX_FRAME_DT = 0.05;
const KILLFEED_TTL_MS = 5500;
const KILLFEED_MAX = 4;

interface ShopState {
  points: number;
  ownedStyles: number[];
  equippedStyle: number;
}

const DEFAULT_SETTINGS: GameSettings = {
  sensitivity: 1.0,
  pixelScale: 3,
  musicVolume: 0.35,
  sfxVolume: 0.7,
  fov: 95,
  muted: false,
};

function loadSettings(): GameSettings {
  try {
    const rawV2 = window.localStorage.getItem(STORAGE_SETTINGS_KEY);
    if (rawV2) {
      const parsed = JSON.parse(rawV2) as Partial<GameSettings>;
      const pixelScale =
        parsed.pixelScale === 1 || parsed.pixelScale === 2 || parsed.pixelScale === 3
          ? parsed.pixelScale
          : DEFAULT_SETTINGS.pixelScale;
      return {
        sensitivity: clampNum(parsed.sensitivity, 0.2, 3.0, DEFAULT_SETTINGS.sensitivity),
        pixelScale,
        musicVolume: clampNum(parsed.musicVolume, 0, 1, DEFAULT_SETTINGS.musicVolume),
        sfxVolume: clampNum(parsed.sfxVolume, 0, 1, DEFAULT_SETTINGS.sfxVolume),
        fov: clampNum(parsed.fov, 75, 110, DEFAULT_SETTINGS.fov),
        muted: Boolean(parsed.muted),
      };
    }

    // Migrate v1 settings while defaulting pixelScale to 3 (3x Retro)
    const rawV1 = window.localStorage.getItem(LEGACY_SETTINGS_KEY);
    if (rawV1) {
      const parsed = JSON.parse(rawV1) as Partial<GameSettings>;
      const migrated: GameSettings = {
        sensitivity: clampNum(parsed.sensitivity, 0.2, 3.0, DEFAULT_SETTINGS.sensitivity),
        pixelScale: 3,
        musicVolume: clampNum(parsed.musicVolume, 0, 1, DEFAULT_SETTINGS.musicVolume),
        sfxVolume: clampNum(parsed.sfxVolume, 0, 1, DEFAULT_SETTINGS.sfxVolume),
        fov: clampNum(parsed.fov, 75, 110, DEFAULT_SETTINGS.fov),
        muted: Boolean(parsed.muted),
      };
      saveSettings(migrated);
      return migrated;
    }

    return { ...DEFAULT_SETTINGS };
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

function loadShopState(): ShopState {
  const validIds = new Set<number>(CURSOR_COSMETICS.map((c) => c.id));
  const fallback: ShopState = {
    points: 0,
    ownedStyles: [CursorStyleId.Classic],
    equippedStyle: CursorStyleId.Classic,
  };
  try {
    const raw = window.localStorage.getItem(STORAGE_SHOP_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<ShopState>;
    const points =
      typeof parsed.points === 'number' && Number.isFinite(parsed.points)
        ? Math.max(0, Math.floor(parsed.points))
        : 0;
    const ownedSet = new Set<number>([CursorStyleId.Classic]);
    if (Array.isArray(parsed.ownedStyles)) {
      for (const id of parsed.ownedStyles) {
        if (typeof id === 'number' && validIds.has(id)) {
          ownedSet.add(id);
        }
      }
    }
    const ownedStyles = Array.from(ownedSet).sort((a, b) => a - b);
    const equippedStyle =
      typeof parsed.equippedStyle === 'number' && ownedSet.has(parsed.equippedStyle)
        ? parsed.equippedStyle
        : CursorStyleId.Classic;
    return { points, ownedStyles, equippedStyle };
  } catch {
    return fallback;
  }
}

function saveShopState(shop: ShopState): void {
  try {
    window.localStorage.setItem(STORAGE_SHOP_KEY, JSON.stringify(shop));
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

function formatKillstreakBonusText(tier: KillstreakTier): string {
  if (tier.flameLevel === 0) return '';
  const parts: string[] = [];
  const spdPct = Math.round((tier.speedMult - 1) * 100);
  const dmgPct = Math.round((tier.damageMult - 1) * 100);
  const cdPct = Math.round((1 - tier.cooldownMult) * 100);
  if (spdPct > 0) parts.push(`+${spdPct}% SPD`);
  if (dmgPct > 0) parts.push(`+${dmgPct}% DMG`);
  if (tier.bonusDashes > 0) parts.push(`+${tier.bonusDashes} DASH`);
  if (cdPct > 0 && tier.bonusDashes === 0) parts.push(`-${cdPct}% CD`);
  else if (cdPct >= 20) parts.push(`-${cdPct}% CD`);
  return parts.join(' • ');
}

const CARDINAL_RAYS: readonly { x: number; y: number; z: number }[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];

class PixelSlashApp {
  private readonly arena = getArenaData();
  private settings: GameSettings;
  private playerName: string;
  private shop: ShopState;
  private assignedColorIndex = 0;

  private readonly container: HTMLElement;
  private readonly renderer: GameRenderer;
  private readonly audio: AudioManager;
  private readonly input: InputManager;
  private readonly net: NetClient;
  private readonly hud: HudController;
  private readonly killcam = new KillcamController();

  // Destructible state synced with server (or simulated locally when offline)
  private readonly brokenMask: Uint8Array;
  private readonly blockHps: Float32Array;
  private readonly blockRegenAtMs: Float64Array;

  // Offline/solo sandbox pickups state
  private readonly offlinePickupActive: boolean[];
  private readonly offlinePickupRespawnAtMs: Float64Array;

  // Local player simulation state
  private motion: PlayerMotionState;
  private inGame = false;
  private localHp = MAX_HP;
  private localKills = 0;
  private localDeaths = 0;
  private localStreak = 0;
  private localHasWorldSlash = false;
  private wasWorldSlashCharging = false;
  private worldSlashConsumedUntilMs = 0;
  private lastShieldPickupCueMs = -10000;
  private lastWsPickupCueMs = -10000;
  private nearAirOrb: AirOrbKind | null = null;
  private respawnTimer = 0;
  private awaitingServerSpawnSync = false;
  private sawServerDead = false;
  private respawnSent = false;
  private lastDeathWasVoid = false;
  private lastRespawnSendMs = 0;

  // Combat cooldowns (ms timestamps via performance.now())
  private globalAttackReadyAtMs = 0;
  private rmbSlashReadyAtMs = 0;
  private laserNextTickAtMs = 0;
  private wasLaserFiring = false;
  private wheelUpReadyAtMs = 0;
  private wheelDownReadyAtMs = 0;
  private wheelUpCdSpanMs = ATTACK_SPECS[AttackKind.Uppercut].cooldownMs;
  private wheelDownCdSpanMs = ATTACK_SPECS[AttackKind.FlashSlam].cooldownMs;
  private pendingUppercut = false;
  private pendingSlam = false;

  // Flow / Style / Feedback state
  private flow = 0;
  private styleScore = 0;
  private lastStyleGainMs = 0;
  private trickPopup: TrickPopup | null = null;
  private killstreakBanner: { label: string; sublabel: string; color: string; timestamp: number } | null = null;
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
    this.shop = loadShopState();

    const blockCount = this.arena.destructibles.length;
    this.brokenMask = new Uint8Array(blockCount);
    this.blockHps = new Float32Array(blockCount);
    this.blockRegenAtMs = new Float64Array(blockCount);
    for (let i = 0; i < blockCount; i++) {
      this.blockHps[i] = this.arena.destructibles[i].maxHp;
    }

    const pickupCount = this.arena.pickups.length;
    this.offlinePickupActive = new Array<boolean>(pickupCount).fill(true);
    this.offlinePickupRespawnAtMs = new Float64Array(pickupCount);

    const firstSpawn = this.arena.spawns[0] ?? { x: 0, y: 2, z: 32, yaw: 0 };
    this.motion = createInitialMotionState(firstSpawn.x, firstSpawn.y, firstSpawn.z, firstSpawn.yaw);

    this.renderer = new GameRenderer(container, this.settings);
    this.renderer.setLocalColor(this.assignedColorIndex);
    this.renderer.setLocalStyle(this.shop.equippedStyle);
    this.renderer.syncAllPickups(this.offlinePickupActive);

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
    this.applyActiveKitToInput();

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
      onSelectStyle: (styleId) => this.handleEquipStyle(styleId),
      onBuyStyle: (styleId) => this.handleBuyStyle(styleId),
      onOpenForge: (initialStyleId) => {
        this.stopLaserAudio();
        this.renderer.setForgeOpen(true);
        this.renderer.setForgePreview(initialStyleId);
        this.audio.playForgeCycle();
      },
      onCloseForge: () => {
        this.renderer.setForgeOpen(false);
        this.audio.playForgeCycle();
      },
      onForgePreviewChange: (styleId) => {
        this.renderer.setForgePreview(styleId);
        this.audio.playForgeCycle();
      },
      onForgeDragRotate: (deltaRad) => {
        this.renderer.rotateForgePreview(deltaRad);
      },
    });
    this.hud.syncShop(this.shop.points, this.shop.ownedStyles, this.shop.equippedStyle);

    this.net = new NetClient({
      onWelcome: (msg) => this.handleWelcome(msg),
      onDestructiblesFull: (msg) => this.handleDestructiblesFull(msg),
      onBlockUpdate: (msg) => this.handleBlockUpdate(msg),
      onBlocksBatch: (updates) => this.handleBlocksBatch(updates),
      onPickupsFull: (msg) => this.handlePickupsFull(msg),
      onPickupUpdate: (msg) => this.handlePickupUpdate(msg),
      onAttackFx: (msg) => this.handleRemoteAttackFx(msg),
      onHit: (msg) => this.handleServerHit(msg),
      onKill: (msg) => this.handleServerKill(msg),
      onConnectionChange: (status) => this.handleConnectionChange(status),
    });

    // Connect immediately in background so Drop-In menu shows live player count & assigned color!
    this.net.connect(this.playerName, this.shop.equippedStyle);
    this.hud.showMenu();
    this.container.addEventListener('click', this.handleContainerClick);

    this.lastFrameMs = performance.now();
    this.fpsSampleStartMs = this.lastFrameMs;
    this.rafId = window.requestAnimationFrame(this.loop);
  }

  public dispose(): void {
    window.cancelAnimationFrame(this.rafId);
    this.container.removeEventListener('click', this.handleContainerClick);
    this.killcam.clear();
    this.net.dispose();
    this.input.dispose();
    this.audio.dispose();
    this.hud.dispose();
    this.renderer.dispose();
  }

  private getLocalColorHex(): number {
    return CURSOR_COLORS[this.assignedColorIndex] ?? CURSOR_COLORS[0];
  }

  private handleWelcome(msg: WelcomeMsg): void {
    this.assignedColorIndex = msg.colorIndex;
    this.renderer.setLocalColor(msg.colorIndex);
    this.hud.setAssignedColor(msg.colorIndex, true);
    this.awaitingServerSpawnSync = true;
    this.hud.setConnectionStatus('connected', this.net.getPlayerCount());
  }

  private applySettings(partial: Partial<GameSettings>): void {
    this.settings = { ...this.settings, ...partial };
    saveSettings(this.settings);

    this.renderer.setSettings(this.settings);
    this.input.setSettings(this.settings);
    this.audio.setSettings(this.settings);
    this.hud.syncSettings(this.settings);
  }

  private toggleMute(): void {
    this.applySettings({ muted: !this.settings.muted });
  }

  private applyActiveKitToInput(): void {
    const kit = getCursorKit(this.shop.equippedStyle);
    this.input.setKitMode(kit.lmbDisabled, kit.rmbMode);
    if (kit.rmbMode !== 'laser') {
      this.stopLaserAudio();
    }
  }

  private stopLaserAudio(): void {
    if (this.wasLaserFiring) {
      this.audio.stopLaserBeam();
      this.wasLaserFiring = false;
    }
  }

  private handleBuyStyle(styleId: number): void {
    const cosmetic = CURSOR_COSMETICS.find((c) => c.id === styleId);
    if (!cosmetic) return;
    if (this.shop.ownedStyles.includes(styleId)) {
      this.handleEquipStyle(styleId);
      return;
    }
    if (this.shop.points < cosmetic.cost) return;

    this.shop.points = Math.max(0, this.shop.points - cosmetic.cost);
    this.shop.ownedStyles = [...this.shop.ownedStyles, styleId].sort((a, b) => a - b);
    this.shop.equippedStyle = styleId;
    saveShopState(this.shop);

    this.renderer.setLocalStyle(styleId);
    this.renderer.triggerForgeBurst(true);
    this.applyActiveKitToInput();
    this.net.updateProfile(this.playerName, styleId);
    this.hud.syncShop(this.shop.points, this.shop.ownedStyles, this.shop.equippedStyle);
    this.audio.playForgeCraft();
  }

  private handleEquipStyle(styleId: number): void {
    if (!this.shop.ownedStyles.includes(styleId)) return;
    this.shop.equippedStyle = styleId;
    saveShopState(this.shop);

    this.renderer.setLocalStyle(styleId);
    this.renderer.triggerForgeBurst(false);
    this.applyActiveKitToInput();
    this.net.updateProfile(this.playerName, styleId);
    this.hud.syncShop(this.shop.points, this.shop.ownedStyles, this.shop.equippedStyle);
    this.audio.playForgeEquip();
  }

  private stopWorldSlashChargeAudio(): void {
    if (this.wasWorldSlashCharging) {
      this.audio.stopWorldSlashCharge();
      this.wasWorldSlashCharging = false;
    }
  }

  private triggerShieldPickupFeedback(nowMs: number): void {
    if (nowMs - this.lastShieldPickupCueMs < 600) return;
    this.lastShieldPickupCueMs = nowMs;
    this.audio.playPickup(PickupKind.Shield);
    this.addFlow(14);
    this.addTrick('SHIELD +150 HP!', 150, '#00f5ff');
    this.renderer.triggerScreenShake(0.14);
  }

  private triggerWorldSlashPickupFeedback(nowMs: number): void {
    if (nowMs - this.lastWsPickupCueMs < 600) return;
    this.lastWsPickupCueMs = nowMs;
    this.audio.playPickup(PickupKind.WorldSlash);
    this.addFlow(24);
    this.addTrick('WORLD SLASH ORB!', 250, '#a855f7');
    this.renderer.triggerScreenShake(0.22);
  }

  private handleDropIn(name: string): void {
    this.playerName = name;
    savePlayerName(name);
    this.audio.unlockAndStart();
    this.net.updateProfile(this.playerName, this.shop.equippedStyle);

    this.inGame = true;
    const selfSnap = this.net.getSelfSnapshotActor();
    if (selfSnap && !(selfSnap.flags & FLAG_DEAD)) {
      this.snapToServerActor(selfSnap.x, selfSnap.y, selfSnap.z, selfSnap.yaw, selfSnap.hp || MAX_HP);
      this.localHasWorldSlash = (selfSnap.flags & FLAG_WORLD_SLASH) !== 0;
      this.input.setWorldSlashAvailable(this.localHasWorldSlash);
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
    if (this.inGame && !this.input.isPointerLocked() && !this.hud.isSettingsOpen() && !this.hud.isForgeOpen()) {
      this.audio.unlockAndStart();
      this.input.requestPointerLock();
    }
  };

  private handleResume(): void {
    if (!this.inGame) return;
    this.audio.unlockAndStart();
    this.renderer.setForgeOpen(false);
    this.hud.hideSettings();
    this.input.requestPointerLock();
  }

  private handleReturnToMenu(): void {
    this.inGame = false;
    this.nearAirOrb = null;
    this.stopWorldSlashChargeAudio();
    this.stopLaserAudio();
    this.renderer.setForgeOpen(false);
    this.killcam.stop();
    this.input.setActive(false);
    this.input.exitPointerLock();
    this.hud.showMenu();
  }

  private handlePointerLockChange(locked: boolean): void {
    if (!this.inGame) return;
    if (locked) {
      this.hud.hideSettings();
    } else {
      this.stopWorldSlashChargeAudio();
      this.stopLaserAudio();
      if (!this.hud.isForgeOpen()) {
        this.hud.showSettings();
      }
    }
  }

  private handleConnectionChange(status: ConnectionStatus): void {
    this.hud.setConnectionStatus(status, this.net.getPlayerCount());
    if (status === 'offline') {
      this.hud.setAssignedColor(this.assignedColorIndex, false);
      this.renderer.syncAllPickups(this.offlinePickupActive);
    }
    if (status === 'connected' && this.inGame) {
      this.sendCurrentState(performance.now(), true);
    }
  }

  private handlePickupsFull(msg: PickupsFullMsg): void {
    this.renderer.syncAllPickups(msg.states);
  }

  private handlePickupUpdate(msg: PickupUpdateMsg): void {
    this.renderer.updatePickup(msg.pickupId, msg.active);

    if (!msg.active && this.inGame && !this.motion.dead) {
      const pickup = this.arena.pickups[msg.pickupId];
      if (!pickup) return;
      const dist = Math.hypot(
        pickup.x - this.motion.pos.x,
        pickup.y - (this.motion.pos.y + 0.9),
        pickup.z - this.motion.pos.z
      );
      if (dist <= pickup.radius + 3.2) {
        const nowMs = performance.now();
        if (pickup.kind === PickupKind.WorldSlash) {
          this.localHasWorldSlash = true;
          this.input.setWorldSlashAvailable(true);
          this.triggerWorldSlashPickupFeedback(nowMs);
        } else {
          this.triggerShieldPickupFeedback(nowMs);
        }
      }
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

  private handleBlocksBatch(updates: BlockUpdateMsg[]): void {
    const breakIds: number[] = [];
    const damageInfos: { id: number; ratio: number; dist: number }[] = [];
    let bestBreakDist = Infinity;
    let bestBreakCore = false;
    let bestDamageDist = Infinity;

    for (let i = 0; i < updates.length; i++) {
      const msg = updates[i];
      const id = msg.blockId;
      if (id < 0 || id >= this.arena.destructibles.length) continue;
      const def = this.arena.destructibles[id];
      const wasBroken = this.brokenMask[id] !== 0;
      const prevHp = this.blockHps[id];

      this.blockHps[id] = msg.hp;
      this.brokenMask[id] = msg.broken ? 1 : 0;
      this.renderer.updateDestructible(id, msg.hp, def.maxHp, msg.broken, msg.regenPct);

      const dist = Math.hypot(
        def.x - this.motion.pos.x,
        def.y - this.motion.pos.y,
        def.z - this.motion.pos.z
      );

      if (!wasBroken && msg.broken) {
        breakIds.push(id);
        if (dist < bestBreakDist || def.kind === 'core') {
          bestBreakDist = Math.min(bestBreakDist, dist);
          if (def.kind === 'core' && dist <= 34) bestBreakCore = true;
        }
      } else if (!msg.broken && msg.hp < prevHp) {
        const hpRatio = def.maxHp > 0 ? Math.max(0, Math.min(1, msg.hp / def.maxHp)) : 0;
        damageInfos.push({ id, ratio: hpRatio, dist });
        if (dist < bestDamageDist) bestDamageDist = dist;
      }
    }

    const lightweight = breakIds.length > 12;
    const breakStep = breakIds.length > 100 ? Math.ceil(breakIds.length / 100) : 1;
    for (let i = 0; i < breakIds.length; i += breakStep) {
      const id = breakIds[i];
      const isCore = this.arena.destructibles[id].kind === 'core';
      this.renderer.spawnBlockBreakVfx(id, isCore, lightweight);
    }

    const dmgStep = damageInfos.length > 24 ? Math.ceil(damageInfos.length / 24) : 1;
    for (let i = 0; i < damageInfos.length; i += dmgStep) {
      const info = damageInfos[i];
      this.renderer.spawnBlockDamageVfx(info.id, info.ratio);
    }

    if (breakIds.length > 0 && bestBreakDist <= 34) {
      this.audio.playBlockBreak(bestBreakCore);
      if (bestBreakCore && bestBreakDist <= 16) {
        this.renderer.triggerScreenShake(0.45 * (1 - bestBreakDist / 18));
      }
    } else if (damageInfos.length > 0 && bestDamageDist <= 34) {
      this.audio.playBlockHit();
    }
  }

  private handleBlockUpdate(msg: BlockUpdateMsg): void {
    const id = msg.blockId;
    if (id < 0 || id >= this.arena.destructibles.length) return;
    const def = this.arena.destructibles[id];
    const wasBroken = this.brokenMask[id] !== 0;
    const prevHp = this.blockHps[id];

    this.blockHps[id] = msg.hp;
    this.brokenMask[id] = msg.broken ? 1 : 0;
    this.renderer.updateDestructible(id, msg.hp, def.maxHp, msg.broken, msg.regenPct);

    const dist = Math.hypot(
      def.x - this.motion.pos.x,
      def.y - this.motion.pos.y,
      def.z - this.motion.pos.z
    );

    if (!wasBroken && msg.broken) {
      const isCore = def.kind === 'core';
      this.renderer.spawnBlockBreakVfx(id, isCore);
      if (dist <= 34) {
        this.audio.playBlockBreak(isCore);
        if (isCore && dist <= 16) {
          this.renderer.triggerScreenShake(0.45 * (1 - dist / 18));
        }
      }
    } else if (!msg.broken && msg.hp < prevHp) {
      const hpRatio = def.maxHp > 0 ? Math.max(0, Math.min(1, msg.hp / def.maxHp)) : 0;
      this.renderer.spawnBlockDamageVfx(id, hpRatio);
      if (dist <= 34) {
        this.audio.playBlockHit();
      }
    }
  }

  private handleRemoteAttackFx(msg: AttackFxMsg): void {
    if (msg.attackerId === this.net.getSelfId()) return;
    const entry = this.net.getRosterEntry(msg.attackerId);
    const colorHex = entry ? (CURSOR_COLORS[entry.colorIndex] ?? CURSOR_COLORS[0]) : CURSOR_COLORS[0];
    const vfxPayload: AttackVfxPayload = {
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
      cursorStyle: entry?.cursorStyle ?? 0,
    };

    this.renderer.spawnAttackVfx(vfxPayload);
    this.killcam.recordAttackVfx(performance.now(), vfxPayload);

    if (msg.kind === AttackKind.WorldSlash) {
      this.renderer.triggerImpactFrames(0.18);
      this.audio.playWorldSlashRelease();
      this.renderer.triggerScreenShake(0.45);
    }

    const attackerStreak = this.net.getActorStreak(msg.attackerId);
    const flameBoost = getKillstreakTier(attackerStreak).flameLevel >= 1;
    this.spawnSceneryFeedback(
      msg.kind,
      msg.ox,
      msg.oy,
      msg.oz,
      msg.dx,
      msg.dy,
      msg.dz,
      msg.charge,
      colorHex,
      flameBoost,
      false,
      entry?.cursorStyle ?? 0
    );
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

      const prevHp = this.localHp;
      const wasShielded = prevHp > MAX_HP;
      this.localHp = msg.newHp;

      let relAngleDeg: number | null = null;
      const attackerPos = msg.attackerId > 0 ? this.net.getActorPosition(msg.attackerId) : null;
      let toAtkX = 0;
      let toAtkZ = 0;
      if (attackerPos) {
        toAtkX = attackerPos.x - this.motion.pos.x;
        toAtkZ = attackerPos.z - this.motion.pos.z;
      } else if (Math.hypot(msg.kvx, msg.kvz) > 0.1) {
        toAtkX = -msg.kvx;
        toAtkZ = -msg.kvz;
      }
      if (toAtkX * toAtkX + toAtkZ * toAtkZ > 0.01) {
        const fwdX = -Math.sin(this.motion.yaw);
        const fwdZ = -Math.cos(this.motion.yaw);
        const rightX = Math.cos(this.motion.yaw);
        const rightZ = -Math.sin(this.motion.yaw);
        const fwdDot = toAtkX * fwdX + toAtkZ * fwdZ;
        const rightDot = toAtkX * rightX + toAtkZ * rightZ;
        relAngleDeg = (Math.atan2(rightDot, fwdDot) * 180) / Math.PI;
      }

      this.renderer.triggerDamageFlash();
      this.renderer.triggerScreenShake(0.32 + Math.min(0.48, msg.damage / 80));
      this.audio.playDamaged(msg.damage, wasShielded);
      this.hud.triggerDamageTaken(msg.damage, relAngleDeg, wasShielded);

      if (msg.killed && !this.motion.dead) {
        const attacker = this.net.getRosterEntry(msg.attackerId);
        const killerName = attacker ? attacker.name : `RUNNER_${msg.attackerId}`;
        const killerColor = attacker
          ? (CURSOR_COLORS[attacker.colorIndex] ?? CURSOR_COLORS[1])
          : CURSOR_COLORS[1];
        const estStreak = msg.attackerId > 0 && msg.attackerId !== selfId
          ? this.net.getActorStreak(msg.attackerId) + 1
          : 0;
        this.enterDeadState(msg.attackerId, killerName, killerColor, msg.attackKind, estStreak);
      }
    } else if (msg.attackerId === selfId) {
      // Confirmed hit by local player!
      this.hitmarkerTimer = msg.killed ? 0.45 : 0.24;
      this.hitmarkerKill = msg.killed;
      const victimMeta = this.net.getRosterEntry(msg.targetId);
      this.hud.triggerHitConfirm(msg.damage, msg.killed, victimMeta?.name);
      this.audio.playHit(msg.killed, msg.damage);

      const victimPos = this.net.getActorPosition(msg.targetId);
      if (victimPos) {
        this.renderer.spawnHitVfx(
          victimPos.x,
          victimPos.y + 1.0,
          victimPos.z,
          this.getLocalColorHex(),
          msg.killed,
          msg.damage
        );
      }

      if (msg.killed) {
        // Refund 1 Dash charge on elimination (up to tier + kit max)!
        const maxDashes =
          DASH_CHARGES +
          getKillstreakTier(this.localStreak).bonusDashes +
          getCursorKit(this.shop.equippedStyle).bonusDashes;
        this.motion.dashCharges = Math.min(maxDashes, this.motion.dashCharges + 1);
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
    const nowMs = performance.now();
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
      createdAt: nowMs,
    });
    if (this.killfeed.length > KILLFEED_MAX) {
      this.killfeed.length = KILLFEED_MAX;
    }

    if (msg.killerId === selfId && msg.victimId !== selfId) {
      this.localKills++;
      this.shop.points += 1;
      saveShopState(this.shop);
      this.hud.syncShop(this.shop.points, this.shop.ownedStyles, this.shop.equippedStyle);
      const nextStreak = msg.killerStreak > 0 ? msg.killerStreak : this.localStreak + 1;
      this.updateLocalStreak(nextStreak, nowMs);
    }
    if (msg.victimId === selfId) {
      if (!this.motion.dead) {
        this.enterDeadState(msg.killerId, killerName, killerColor, msg.attackKind, msg.killerStreak);
      } else if (this.killcam.isActive()) {
        this.killcam.updateKillerStreak(msg.killerStreak);
      }
    }
  }

  private updateLocalStreak(nextStreak: number, nowMs: number): void {
    const prevTier = getKillstreakTier(this.localStreak);
    const newTier = getKillstreakTier(nextStreak);
    this.localStreak = nextStreak;

    if (!this.motion.dead && newTier.minStreak > prevTier.minStreak) {
      this.audio.playKillstreakFanfare(newTier.flameLevel);
      this.renderer.spawnFlameBurst(
        this.motion.pos.x,
        this.motion.pos.y + 1.0,
        this.motion.pos.z,
        18 + newTier.flameLevel * 10,
        newTier.flameLevel >= 4
      );
      this.renderer.triggerScreenShake(0.18 + newTier.flameLevel * 0.05);

      const gainedDashes = Math.max(0, newTier.bonusDashes - prevTier.bonusDashes);
      if (gainedDashes > 0) {
        const maxDashes =
          DASH_CHARGES + newTier.bonusDashes + getCursorKit(this.shop.equippedStyle).bonusDashes;
        this.motion.dashCharges = Math.min(maxDashes, this.motion.dashCharges + gainedDashes);
      }

      this.killstreakBanner = {
        label: `🔥 ${newTier.name} (x${nextStreak})!`,
        sublabel: formatKillstreakBonusText(newTier),
        color: newTier.color,
        timestamp: nowMs,
      };
    }
  }

  private buildLocalActorView(forceDead = false): RemotePlayerView {
    let flags = getMotionFlags(this.motion) | (forceDead ? FLAG_DEAD : 0);
    if (!forceDead && this.localHasWorldSlash) flags |= FLAG_WORLD_SLASH;
    if (!forceDead && this.input.isWorldSlashCharging()) flags |= FLAG_WS_CHARGING;
    return {
      id: this.net.getSelfId() || 0xffff,
      name: this.playerName,
      colorHex: this.getLocalColorHex(),
      x: this.motion.pos.x,
      y: this.motion.pos.y,
      z: this.motion.pos.z,
      vx: this.motion.vel.x,
      vy: this.motion.vel.y,
      vz: this.motion.vel.z,
      yaw: this.motion.yaw,
      pitch: this.motion.pitch,
      hp: forceDead ? 0 : this.localHp,
      flags,
      kills: this.localKills,
      streak: this.localStreak,
      isBot: false,
      cursorStyle: this.shop.equippedStyle,
    };
  }

  private enterDeadState(
    killerId: number,
    killerName: string,
    killerColorHex: number,
    attackKind: number,
    killerStreak: number
  ): void {
    if (this.motion.dead) return;
    const nowMs = performance.now();
    const selfId = this.net.getSelfId();
    const isPlayerKill = killerId > 0 && killerId !== selfId && attackKind !== 255;

    // Record the exact fatal frame before flipping to dead state so replay captures the elimination blow
    if (isPlayerKill) {
      this.killcam.recordFrame(nowMs, this.lastRemotes, this.buildLocalActorView(true), true);
    }

    this.motion.dead = true;
    this.motion.slamming = false;
    this.motion.sliding = false;
    this.motion.wallrunSide = 0;
    this.localHp = 0;
    this.localDeaths++;
    this.localStreak = 0;
    this.localHasWorldSlash = false;
    this.input.setWorldSlashAvailable(false);
    this.stopWorldSlashChargeAudio();
    this.stopLaserAudio();
    this.nearAirOrb = null;
    this.killstreakBanner = null;
    this.awaitingServerSpawnSync = true;
    this.sawServerDead = false;
    this.respawnSent = false;
    this.lastDeathWasVoid = !isPlayerKill;
    this.lastRespawnSendMs = 0;
    this.flow = Math.max(0, this.flow * 0.35);

    if (isPlayerKill) {
      this.respawnTimer = RESPAWN_TIME_S;
      this.killcam.start({
        killerId,
        killerName,
        killerColorHex,
        killerStreak,
        attackKind,
        deathTimeMs: nowMs,
        durationS: RESPAWN_TIME_S,
      });
    } else {
      this.respawnTimer = VOID_RESPAWN_TIME_S;
      this.killcam.stop();
      this.hud.setDeathInfo(killerName, killerColorHex, attackKind);
    }

    this.sendCurrentState(nowMs, true);
  }

  private tryManualRespawn(): void {
    if (!this.inGame || !this.motion.dead) return;
    if (this.killcam.isActive()) return;
    if (this.respawnTimer <= 0.35) {
      if (this.net.isConnected()) {
        const nowMs = performance.now();
        if (!this.respawnSent || nowMs - this.lastRespawnSendMs >= 500) {
          this.net.sendRespawn();
          this.respawnSent = true;
          this.lastRespawnSendMs = nowMs;
        }
      } else {
        this.respawnAtBestSpawn(true, this.lastDeathWasVoid);
      }
    }
  }

  private snapToServerActor(x: number, y: number, z: number, yaw: number, hp: number): void {
    this.killcam.stop();
    this.stopWorldSlashChargeAudio();
    this.stopLaserAudio();
    this.nearAirOrb = null;
    this.lastDeathWasVoid = false;
    const kit = getCursorKit(this.shop.equippedStyle);
    this.motion = createInitialMotionState(x, y, z, yaw);
    this.motion.dashCharges = DASH_CHARGES + kit.bonusDashes;
    this.input.setLook(yaw, 0);
    this.localHp = hp;
    this.respawnTimer = 0;
    this.pendingUppercut = false;
    this.pendingSlam = false;
  }

  private respawnAtBestSpawn(notifyServer: boolean, preferCenter = false): void {
    this.killcam.stop();
    this.stopWorldSlashChargeAudio();
    this.stopLaserAudio();
    this.nearAirOrb = null;
    this.localHasWorldSlash = false;
    this.lastDeathWasVoid = false;
    this.input.setWorldSlashAvailable(false);
    const spawns = preferCenter ? CENTER_SPAWNS : this.arena.spawns;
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

    const kit = getCursorKit(this.shop.equippedStyle);
    this.motion = createInitialMotionState(bestSpawn.x, bestSpawn.y, bestSpawn.z, bestSpawn.yaw);
    this.motion.dashCharges = DASH_CHARGES + kit.bonusDashes;
    this.input.setLook(bestSpawn.yaw, 0);
    this.localHp = Math.min(MAX_OVERHEALTH_HP, MAX_HP + kit.spawnShieldHp);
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

  private spawnSceneryFeedback(
    kind: number,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    charge: number,
    colorHex: number,
    flameBoost: boolean,
    isLocal: boolean,
    cursorStyle = 0
  ): void {
    if (kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova) {
      let hitAny = false;
      const origin = { x: ox, y: oy + 0.35, z: oz };

      // Downward ground debris + 3D pixel fissures directly beneath slam/nova
      const downHit = raycastArenaSurface(origin, { x: 0, y: -1, z: 0 }, 3.5, this.brokenMask);
      if (downHit && downHit.destructibleId === -1) {
        hitAny = true;
        this.renderer.spawnSurfaceScarVfx(
          downHit.x,
          downHit.y,
          downHit.z,
          downHit.nx,
          downHit.ny,
          downHit.nz,
          kind,
          colorHex,
          flameBoost,
          false,
          dx,
          0,
          dz,
          charge,
          cursorStyle
        );
      }

      // Outward cardinal wall/pillar debris within blast radius (static walls/ramps only)
      const radialReach = kind === AttackKind.FlashSlam ? 5.2 + charge * 2.0 : 4.8;
      for (let i = 0; i < CARDINAL_RAYS.length; i++) {
        const ray = CARDINAL_RAYS[i];
        const wallHit = raycastArenaSurface(origin, ray, radialReach, this.brokenMask);
        if (wallHit && wallHit.destructibleId === -1) {
          hitAny = true;
          this.renderer.spawnSurfaceScarVfx(
            wallHit.x,
            wallHit.y,
            wallHit.z,
            wallHit.nx,
            wallHit.ny,
            wallHit.nz,
            kind,
            colorHex,
            flameBoost,
            false,
            ray.x,
            ray.y,
            ray.z,
            charge,
            cursorStyle
          );
        }
      }

      if (hitAny) {
        const dist = Math.hypot(ox - this.motion.pos.x, oy - this.motion.pos.y, oz - this.motion.pos.z);
        if (isLocal || dist <= 28) {
          this.audio.playSurfaceImpact(kind);
        }
      }
      return;
    }

    const spec = ATTACK_SPECS[kind as AttackKind] ?? ATTACK_SPECS[AttackKind.Slash1];
    const kit = getCursorKit(cursorStyle);
    const reach =
      kind === AttackKind.FlashWave
        ? spec.range * (0.7 + charge * 0.45)
        : kind === AttackKind.LaserBeam
          ? spec.range
          : spec.range * getKitRangeMultiplier(kind as AttackKind, kit) + 0.6;
    const hit = raycastArenaSurface(
      { x: ox, y: oy, z: oz },
      { x: dx, y: dy, z: dz },
      reach,
      this.brokenMask
    );
    if (!hit || hit.destructibleId !== -1) return;

    this.renderer.spawnSurfaceScarVfx(
      hit.x,
      hit.y,
      hit.z,
      hit.nx,
      hit.ny,
      hit.nz,
      kind,
      colorHex,
      flameBoost,
      false,
      dx,
      dy,
      dz,
      charge,
      cursorStyle
    );

    if (kind === AttackKind.LaserBeam) return;
    const dist = Math.hypot(
      hit.x - this.motion.pos.x,
      hit.y - this.motion.pos.y,
      hit.z - this.motion.pos.z
    );
    if (isLocal || dist <= 28) {
      this.audio.playSurfaceImpact(kind);
    }
  }

  private executeAttack(kind: AttackKind, charge: number, nowMs: number): void {
    const aim = this.getAimOriginAndDir();
    const speed = Math.hypot(this.motion.vel.x, this.motion.vel.z);
    const clampedCharge = Math.max(0, Math.min(1, charge));
    const colorHex = this.getLocalColorHex();

    // For ground slams / novas, anchor origin at player's feet/body center
    const ox = aim.ox;
    const oy =
      kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova
        ? this.motion.pos.y + 0.45
        : aim.oy;
    const oz = aim.oz;

    const vfxPayload: AttackVfxPayload = {
      attackerId: this.net.getSelfId(),
      kind,
      ox,
      oy,
      oz,
      dx: aim.dx,
      dy: aim.dy,
      dz: aim.dz,
      charge: clampedCharge,
      colorHex,
      isLocal: true,
      cursorStyle: this.shop.equippedStyle,
    };

    this.renderer.spawnAttackVfx(vfxPayload);
    this.killcam.recordAttackVfx(nowMs, vfxPayload);

    const flameBoost = getKillstreakTier(this.localStreak).flameLevel >= 1;
    this.spawnSceneryFeedback(
      kind,
      ox,
      oy,
      oz,
      aim.dx,
      aim.dy,
      aim.dz,
      clampedCharge,
      colorHex,
      flameBoost,
      true,
      this.shop.equippedStyle
    );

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
      this.applyOfflineBlockDamage(
        kind,
        { x: ox, y: oy, z: oz },
        { x: aim.dx, y: aim.dy, z: aim.dz },
        clampedCharge,
        speed,
        nowMs
      );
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
    const kit = getCursorKit(this.shop.equippedStyle);
    const hits = evaluateDestructibleHits(
      kind,
      origin,
      dir,
      charge,
      speed,
      this.arena,
      this.brokenMask,
      getKitRangeMultiplier(kind, kit)
    );
    if (hits.length === 0) return;

    const streakTier = getKillstreakTier(this.localStreak);
    const dmg = computeBlockDamage(kind, charge, streakTier.damageMult * getKitDamageMultiplier(kind, kit));

    const coresToDetonate: number[] = [];
    const brokenIds: number[] = [];
    const damagedInfos: { id: number; ratio: number }[] = [];

    for (let i = 0; i < hits.length; i++) {
      const id = hits[i];
      if (this.brokenMask[id]) continue;
      this.damageOfflineBlock(id, dmg, nowMs, coresToDetonate, brokenIds, damagedInfos);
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
          this.damageOfflineBlock(i, 80, nowMs, coresToDetonate, brokenIds, damagedInfos);
        }
      }
    }

    const lightweight = brokenIds.length > 12;
    const breakStep = brokenIds.length > 100 ? Math.ceil(brokenIds.length / 100) : 1;
    let anyCore = false;
    for (let i = 0; i < brokenIds.length; i += breakStep) {
      const id = brokenIds[i];
      const isCore = this.arena.destructibles[id].kind === 'core';
      if (isCore) anyCore = true;
      this.renderer.spawnBlockBreakVfx(id, isCore, lightweight);
    }

    const dmgStep = damagedInfos.length > 24 ? Math.ceil(damagedInfos.length / 24) : 1;
    for (let i = 0; i < damagedInfos.length; i += dmgStep) {
      const info = damagedInfos[i];
      this.renderer.spawnBlockDamageVfx(info.id, info.ratio);
    }

    if (brokenIds.length > 0) {
      this.audio.playBlockBreak(anyCore);
    } else if (damagedInfos.length > 0) {
      this.audio.playBlockHit();
    }
  }

  private damageOfflineBlock(
    id: number,
    dmg: number,
    nowMs: number,
    coresToDetonate: number[],
    brokenIds: number[],
    damagedInfos: { id: number; ratio: number }[]
  ): void {
    const def = this.arena.destructibles[id];
    const nextHp = Math.max(0, this.blockHps[id] - dmg);
    this.blockHps[id] = nextHp;

    if (nextHp <= 0) {
      this.brokenMask[id] = 1;
      this.blockRegenAtMs[id] = nowMs + DESTRUCTIBLE_REGEN_MS;
      const isCore = def.kind === 'core';
      this.renderer.updateDestructible(id, 0, def.maxHp, true, 0);
      brokenIds.push(id);
      this.addFlow(isCore ? 18 : 6);
      this.addStyle(isCore ? 120 : 30);
      if (isCore) {
        coresToDetonate.push(id);
      }
    } else {
      this.renderer.updateDestructible(id, nextHp, def.maxHp, false, 0);
      damagedInfos.push({ id, ratio: def.maxHp > 0 ? nextHp / def.maxHp : 0 });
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

  private tickOfflinePickups(nowMs: number): void {
    if (this.net.isConnected()) return;
    const pickups = this.arena.pickups;
    const playerCenterY = this.motion.pos.y + 0.9;

    for (let i = 0; i < pickups.length; i++) {
      const p = pickups[i];
      if (!this.offlinePickupActive[i]) {
        if (this.offlinePickupRespawnAtMs[i] > 0 && nowMs >= this.offlinePickupRespawnAtMs[i]) {
          this.offlinePickupActive[i] = true;
          this.offlinePickupRespawnAtMs[i] = 0;
          this.renderer.updatePickup(i, true);
        }
        continue;
      }

      if (!this.inGame || this.motion.dead) continue;

      const dx = this.motion.pos.x - p.x;
      const dy = playerCenterY - p.y;
      const dz = this.motion.pos.z - p.z;
      const maxR = p.radius + 0.7;
      if (dx * dx + dy * dy + dz * dz > maxR * maxR) continue;

      if (p.kind === PickupKind.WorldSlash) {
        if (this.localHasWorldSlash) continue;
        this.offlinePickupActive[i] = false;
        this.offlinePickupRespawnAtMs[i] = nowMs + WORLD_SLASH_RESPAWN_MS;
        this.renderer.updatePickup(i, false);
        this.localHasWorldSlash = true;
        this.input.setWorldSlashAvailable(true);
        this.triggerWorldSlashPickupFeedback(nowMs);
      } else {
        if (this.localHp >= MAX_OVERHEALTH_HP) continue;
        this.offlinePickupActive[i] = false;
        this.offlinePickupRespawnAtMs[i] = nowMs + SHIELD_RESPAWN_MS;
        this.renderer.updatePickup(i, false);
        this.localHp = Math.min(MAX_OVERHEALTH_HP, this.localHp + SHIELD_BONUS_HP);
        this.triggerShieldPickupFeedback(nowMs);
      }
    }
  }

  private processCombatInputs(nowMs: number): void {
    if (!this.inGame || this.motion.dead || !this.input.isPointerLocked()) return;

    const horizSpeed = Math.hypot(this.motion.vel.x, this.motion.vel.z);
    const cdMult = getKillstreakTier(this.localStreak).cooldownMult;
    const styleId = this.shop.equippedStyle;
    const kit = getCursorKit(styleId);

    // 0. World Slash Release (5.0s full RMB charge -> reality-cleaving beam!)
    if (this.input.consumeWorldSlashRelease(nowMs)) {
      this.localHasWorldSlash = false;
      this.worldSlashConsumedUntilMs = nowMs + 650;
      this.input.setWorldSlashAvailable(false);
      this.stopWorldSlashChargeAudio();
      this.stopLaserAudio();
      this.globalAttackReadyAtMs = nowMs + ATTACK_SPECS[AttackKind.WorldSlash].cooldownMs * cdMult;
      this.renderer.triggerViewmodelAttack(AttackKind.WorldSlash, 1.0);
      this.renderer.triggerImpactFrames(0.18);
      this.audio.playWorldSlashRelease();
      this.renderer.triggerScreenShake(0.65);
      this.hud.triggerCrosshairSlash(AttackKind.WorldSlash);
      this.addFlow(45);
      this.addTrick('WORLD SLASH!!', 500, '#e879f9');
      this.executeAttack(AttackKind.WorldSlash, 1.0, nowMs);
      return;
    }

    // 1. Wheel Up / Q -> Uppercut
    if (nowMs >= this.wheelUpReadyAtMs && this.input.consumeWheelUp(nowMs)) {
      const cdMs = ATTACK_SPECS[AttackKind.Uppercut].cooldownMs * cdMult;
      this.wheelUpCdSpanMs = cdMs;
      this.wheelUpReadyAtMs = nowMs + cdMs;
      this.pendingUppercut = true;
      this.renderer.triggerViewmodelAttack(AttackKind.Uppercut, 0);
      this.audio.playUppercut(styleId);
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
        const cdMs = ATTACK_SPECS[AttackKind.FlashSlam].cooldownMs * cdMult;
        this.wheelDownCdSpanMs = cdMs;
        this.wheelDownReadyAtMs = nowMs + cdMs;
        this.pendingSlam = true;
        this.renderer.triggerViewmodelAttack(AttackKind.FlashSlam, 0);
        this.audio.playSlamDive();
        this.renderer.triggerScreenShake(0.14);
      } else {
        const cdMs = ATTACK_SPECS[AttackKind.FlashNova].cooldownMs * cdMult;
        this.wheelDownCdSpanMs = cdMs;
        this.wheelDownReadyAtMs = nowMs + cdMs;
        this.renderer.triggerViewmodelAttack(AttackKind.FlashNova, 0);
        this.audio.playSlamImpact(0.72, styleId);
        this.renderer.triggerScreenShake(0.32);
        this.hud.triggerCrosshairSlash(AttackKind.FlashNova);
        this.addFlow(14);
        this.addTrick('FLASH NOVA!', 130, '#a855f7');
        this.executeAttack(AttackKind.FlashNova, 0, nowMs);
      }
      return;
    }

    // 3a. Prism Hyper-Laser Continuous RMB Beam (10 Hz stream, LMB disabled)
    if (kit.rmbMode === 'laser' && this.input.isLaserFiring()) {
      if (!this.wasLaserFiring) {
        this.audio.startLaserBeam();
        this.wasLaserFiring = true;
      }
      if (nowMs >= this.laserNextTickAtMs) {
        this.laserNextTickAtMs = nowMs + ATTACK_SPECS[AttackKind.LaserBeam].cooldownMs * cdMult;
        this.renderer.triggerScreenShake(0.035);
        this.executeAttack(AttackKind.LaserBeam, 0, nowMs);
      }
      return;
    }

    // 3b. Standard RMB Release -> Flash Wave (scales with charge 0..1)
    if (kit.rmbMode === 'flashwave' && nowMs >= this.globalAttackReadyAtMs) {
      const releasedCharge = this.input.consumeRmbRelease(nowMs);
      if (releasedCharge !== null) {
        this.globalAttackReadyAtMs = nowMs + ATTACK_SPECS[AttackKind.FlashWave].cooldownMs * cdMult;
        this.renderer.triggerViewmodelAttack(AttackKind.FlashWave, releasedCharge);
        this.audio.playFlashWave(releasedCharge, styleId);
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

    // 4a. LMB -> Rapid 3-hit Slash Combo (disabled on Prism Hyper-Laser)
    if (!kit.lmbDisabled && nowMs >= this.globalAttackReadyAtMs && this.input.hasPendingLmb(nowMs)) {
      const kind = this.input.consumeLmbSlash(nowMs);
      this.globalAttackReadyAtMs = nowMs + ATTACK_SPECS[kind].cooldownMs * cdMult;
      this.renderer.triggerViewmodelAttack(kind, 0);
      this.audio.playSlash(kind, styleId);
      this.renderer.triggerScreenShake(kind === AttackKind.Slash3 ? 0.2 : 0.08);
      this.hud.triggerCrosshairSlash(kind);
      if (horizSpeed >= 24) {
        this.addFlow(10);
        this.addTrick('MOMENTUM SLASH!', 140, '#ffb800');
      }
      this.executeAttack(kind, 0, nowMs);
    }

    // 4b. Ronin Katana Stackable Off-Hand RMB Slash (independent cooldown from LMB!)
    if (kit.rmbMode === 'slash' && nowMs >= this.rmbSlashReadyAtMs && this.input.hasPendingRmbSlash(nowMs)) {
      const kind = this.input.consumeRmbSlash(nowMs);
      this.rmbSlashReadyAtMs = nowMs + ATTACK_SPECS[kind].cooldownMs * cdMult;
      this.renderer.triggerViewmodelAttack(kind, 0);
      this.audio.playSlash(kind, styleId);
      this.renderer.triggerScreenShake(kind === AttackKind.Slash3 ? 0.2 : 0.08);
      this.hud.triggerCrosshairSlash(kind);
      if (horizSpeed >= 24) {
        this.addFlow(10);
        this.addTrick('DUAL KATANA SLASH!', 150, '#ff2a85');
      }
      this.executeAttack(kind, 0, nowMs);
    }
  }

  private sendCurrentState(nowMs: number, force = false): void {
    if (this.motion.dead && !force) return;
    let flags = getMotionFlags(this.motion);
    if (!this.motion.dead && this.localHasWorldSlash) flags |= FLAG_WORLD_SLASH;
    if (!this.motion.dead && this.input.isWorldSlashCharging()) flags |= FLAG_WS_CHARGING;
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
        flags,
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

    this.input.setWorldSlashAvailable(this.localHasWorldSlash);
    this.input.update(dt, nowMs);
    this.processCombatInputs(nowMs);

    // Sync World Slash 5s continuous laser power-up audio
    const wsChargingActive = this.inGame && !this.motion.dead && this.input.isWorldSlashCharging();
    if (wsChargingActive) {
      if (!this.wasWorldSlashCharging) {
        this.audio.startWorldSlashCharge();
        this.wasWorldSlashCharging = true;
      }
      this.audio.updateWorldSlashCharge(this.input.getWorldSlashCharge());
    } else if (this.wasWorldSlashCharging) {
      this.stopWorldSlashChargeAudio();
    }

    // Sync continuous Hyper-Laser hum audio
    const laserActive = this.inGame && !this.motion.dead && this.input.isLaserFiring();
    if (!laserActive && this.wasLaserFiring) {
      this.stopLaserAudio();
    }

    const streakTier = getKillstreakTier(this.localStreak);
    const activeKit = getCursorKit(this.shop.equippedStyle);
    const maxDashes = DASH_CHARGES + streakTier.bonusDashes + activeKit.bonusDashes;
    const totalSpeedMult = streakTier.speedMult * activeKit.speedMult;

    // Fixed 120Hz local physics simulation
    if (this.inGame) {
      if (this.motion.dead) {
        this.physicsAccum = 0;
        this.nearAirOrb = null;
        if (!this.killcam.isActive()) {
          this.respawnTimer = Math.max(0, this.respawnTimer - dt);
        }
        if (this.respawnTimer <= 0 && !this.killcam.isActive()) {
          if (this.net.isConnected()) {
            if (!this.respawnSent || nowMs - this.lastRespawnSendMs >= 500) {
              this.net.sendRespawn();
              this.respawnSent = true;
              this.lastRespawnSendMs = nowMs;
            }
          } else {
            this.respawnAtBestSpawn(false, this.lastDeathWasVoid);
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

          const ev = stepPlayerPhysics(
            this.motion,
            moveInput,
            PHYSICS_FIXED_DT,
            this.brokenMask,
            totalSpeedMult,
            maxDashes
          );
          this.nearAirOrb = ev.nearAirOrb;
          this.handlePhysicsEvents(ev, nowMs);
          this.physicsAccum -= PHYSICS_FIXED_DT;

          if (this.motion.dead) {
            this.physicsAccum = 0;
            this.nearAirOrb = null;
            break;
          }
        }
        if (this.motion.grounded) {
          this.nearAirOrb = null;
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
      this.nearAirOrb = null;
    }

    // Tick offline destructibles regen & local pickups if disconnected
    this.tickOfflineBlockRegen(nowMs);
    this.tickOfflinePickups(nowMs);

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

    // Sync kills/streak, Shield overhealth / kill-heal HP, World Slash orb & authoritative spawn/respawn from server snapshot
    const selfSnap = this.net.getSelfSnapshotActor();
    if (selfSnap) {
      this.localKills = selfSnap.kills;
      if (selfSnap.streak !== this.localStreak) {
        this.updateLocalStreak(selfSnap.streak, nowMs);
      }

      if (selfSnap.flags & FLAG_DEAD) {
        this.sawServerDead = true;
      } else {
        // Sync World Slash possession from authoritative server flags
        if (nowMs >= this.worldSlashConsumedUntilMs && !this.motion.dead) {
          const serverHasWs = (selfSnap.flags & FLAG_WORLD_SLASH) !== 0;
          if (serverHasWs && !this.localHasWorldSlash && this.inGame) {
            this.triggerWorldSlashPickupFeedback(nowMs);
          }
          this.localHasWorldSlash = serverHasWs;
          this.input.setWorldSlashAvailable(serverHasWs);
        }

        // Reflect authoritative killstreak kill-heal & Shield +150 overhealth (up to 250) immediately while alive
        if (!this.motion.dead && selfSnap.hp > this.localHp) {
          const prevHp = this.localHp;
          this.localHp = Math.min(MAX_OVERHEALTH_HP, selfSnap.hp);
          if (this.inGame && prevHp <= MAX_HP && this.localHp > MAX_HP) {
            this.triggerShieldPickupFeedback(nowMs);
          }
        }

        const snapInSafeArena =
          selfSnap.y > -4 &&
          Math.abs(selfSnap.x) <= ARENA_HALF_EXTENT + 2 &&
          Math.abs(selfSnap.z) <= ARENA_HALF_EXTENT + 2;
        if (
          this.inGame &&
          this.awaitingServerSpawnSync &&
          snapInSafeArena &&
          (!this.motion.dead || this.sawServerDead || this.respawnSent)
        ) {
          const wasDead = this.motion.dead;
          this.snapToServerActor(selfSnap.x, selfSnap.y, selfSnap.z, selfSnap.yaw, selfSnap.hp || MAX_HP);
          this.localHasWorldSlash = (selfSnap.flags & FLAG_WORLD_SLASH) !== 0;
          this.input.setWorldSlashAvailable(this.localHasWorldSlash);
          this.awaitingServerSpawnSync = false;
          this.sawServerDead = false;
          this.respawnSent = false;
          if (wasDead) {
            this.audio.playRespawn();
          }
        }
      }
    }

    // Interpolate remote players (100ms buffer) & record 20Hz killcam circular history
    const remotes = this.net.getInterpolatedRemotes(nowMs);
    this.lastRemotes = remotes;
    this.killcam.recordFrame(nowMs, remotes, this.inGame ? this.buildLocalActorView() : null);

    // Step active 5-second killcam (replay or live-cam fallback)
    let killcamPose: KillcamCameraPose | null = null;
    let renderActors: readonly RemotePlayerView[] = remotes;
    let hudKillcam: HudState['killcam'] = null;

    if (this.inGame && this.killcam.isActive()) {
      const kc = this.killcam.step(dt, remotes);
      this.respawnTimer = kc.remainingS;

      for (let i = 0; i < kc.vfxToEmit.length; i++) {
        const vfx = kc.vfxToEmit[i];
        this.renderer.spawnAttackVfx(vfx);
        if (vfx.kind === AttackKind.WorldSlash) {
          this.renderer.triggerImpactFrames(0.18);
          this.audio.playWorldSlashRelease();
        }
      }

      if (kc.active) {
        killcamPose = kc.cameraPose;
        renderActors = kc.actorsToRender;
        hudKillcam = {
          active: true,
          killerName: kc.killerName,
          killerColor: kc.killerColor,
          killerStreak: kc.killerStreak,
          attackKind: kc.attackKind,
          remainingS: kc.remainingS,
          durationS: kc.durationS,
          isReplay: kc.isReplay,
          slowMo: kc.slowMo,
        };
      } else if (this.motion.dead && this.net.isConnected() && !this.respawnSent) {
        this.respawnTimer = 0;
        this.net.sendRespawn();
        this.respawnSent = true;
      }
    }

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
      colorIndex: this.assignedColorIndex,
      streak: this.localStreak,
      killcam: killcamPose,
      cursorStyle: this.shop.equippedStyle,
      hasWorldSlash: this.localHasWorldSlash,
      worldSlashCharge: this.input.getWorldSlashCharge(),
      laserFiring: laserActive,
    };
    this.renderer.render(frameInput, renderActors);

    // Update HUD
    if (this.inGame) {
      const activeTier = getKillstreakTier(this.localStreak);
      const activeMaxDashes = DASH_CHARGES + activeTier.bonusDashes + activeKit.bonusDashes;
      const styleInfo = getStyleRank(this.styleScore);
      const wheelUpCdPct = Math.max(0, (this.wheelUpReadyAtMs - nowMs) / Math.max(1, this.wheelUpCdSpanMs));
      const wheelDownCdPct = Math.max(0, (this.wheelDownReadyAtMs - nowMs) / Math.max(1, this.wheelDownCdSpanMs));

      const hudState: HudState = {
        hp: this.localHp,
        maxHp: MAX_HP,
        speed: Math.hypot(this.motion.vel.x, this.motion.vel.z),
        dashes: this.motion.dashCharges,
        maxDashes: activeMaxDashes,
        dashRechargePct:
          this.motion.dashCharges < activeMaxDashes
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
        killstreakTierName: activeTier.name,
        killstreakColor: activeTier.color,
        killstreakFlameLevel: activeTier.flameLevel,
        killstreakBonusText: formatKillstreakBonusText(activeTier),
        killstreakBanner: this.killstreakBanner,
        killcam: hudKillcam,
        pingMs: this.net.getPingMs(),
        fps: this.currentFps,
        playerCount: this.net.getPlayerCount(),
        leaderboard: this.net.buildLeaderboard(
          this.playerName,
          this.assignedColorIndex,
          this.localKills,
          this.localStreak
        ),
        killfeed: this.killfeed,
        trickPopup: this.trickPopup,
        hitmarkerTimer: this.hitmarkerTimer,
        hitmarkerKill: this.hitmarkerKill,
        wallrunSide: this.motion.wallrunSide,
        sliding: this.motion.sliding,
        hasWorldSlash: this.localHasWorldSlash,
        worldSlashCharge: this.input.getWorldSlashCharge(),
        nearAirOrb: this.nearAirOrb,
        points: this.shop.points,
        equippedStyle: this.shop.equippedStyle,
        ownedStyles: this.shop.ownedStyles,
        laserFiring: laserActive,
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

    if (ev.airOrbTriggered) {
      const kind = ev.airOrbTriggered;
      const orbColor = kind === 'jump' ? 0xffe600 : kind === 'dash' ? 0x00f5ff : 0xff2a85;
      this.audio.playAirOrb(kind);
      this.renderer.spawnOrbBurstVfx(this.motion.pos.x, this.motion.pos.y + 0.8, this.motion.pos.z, orbColor);
      this.renderer.triggerScreenShake(kind === 'boost' ? 0.22 : 0.14);
      if (kind === 'jump') {
        this.addFlow(12);
        this.addTrick('ORB JUMP!', 100, '#ffe600');
      } else if (kind === 'dash') {
        this.addFlow(15);
        this.addTrick('ORB DASH!', 130, '#00f5ff');
      } else {
        this.addFlow(18);
        this.addTrick('SKY ORB BOOST!', 160, '#ff2a85');
      }
    }

    if (ev.slamLanded) {
      const intensity = Math.max(0.25, Math.min(1, (ev.slamImpactSpeed - 18) / 26));
      this.audio.playSlamImpact(intensity, this.shop.equippedStyle);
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
      this.enterDeadState(0, 'THE VOID', CURSOR_COLORS[1], 255, 0);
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
