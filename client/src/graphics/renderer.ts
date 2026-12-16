import * as THREE from 'three';
import { getArenaData, raycastArenaSurface } from '../../../shared/arena.js';
import {
  AttackKind,
  BASE_SPEED,
  CURSOR_COLORS,
  EYE_HEIGHT_SLIDE,
  EYE_HEIGHT_STAND,
  FLAG_DEAD,
  FLAG_WORLD_SLASH,
  FLAG_WS_CHARGING,
  MAX_HARD_SPEED,
  PickupKind,
  getKillstreakTier,
} from '../../../shared/constants.js';
import type { AttackVfxPayload, GameSettings, KillcamCameraPose, RemotePlayerView } from '../types.js';
import { ArenaBuilder, FOG_COLOR } from './arenaBuilder.js';
import { CursorViewModel, RemoteCursorAvatar, disposeCursorGeometries } from './cursorMesh.js';
import { ForgeShopScene } from './forgeShopScene.js';
import { disposePixelTextures } from './pixelTextures.js';
import { VfxSystem } from './vfx.js';

export interface RendererLocalFrameInput {
  dt: number;
  nowMs: number;
  inGame: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  grounded: boolean;
  sliding: boolean;
  wallrunSide: -1 | 0 | 1;
  dashing: boolean;
  slamming: boolean;
  dead: boolean;
  rmbCharge: number; // 0..1
  colorIndex: number;
  /** local killstreak: drives the blade flame aura + trail flames */
  streak: number;
  /** 5s killcam: when active the camera orbits behind the killer instead of the local (dead) player */
  killcam: KillcamCameraPose | null;
  /** holding the World Slash power-up: void-violet blade pulses + vortex flames (optional, default false) */
  hasWorldSlash?: boolean;
  /** 0..1 progress of the 5s World Slash charge: escalating anime power-up animation (optional, default 0) */
  worldSlashCharge?: number;
  /** equipped CursorStyleId; omit to keep the style chosen with setLocalStyle() */
  cursorStyle?: number;
  /** true while Prism Hyper-Laser continuous RMB beam is firing */
  laserFiring?: boolean;
}

const DEG = Math.PI / 180;
const TRAIL_SPEED = 24;
const KILLCAM_DIST = 2.2;
const KILLCAM_RIGHT = 0.45;
const KILLCAM_UP = 0.85;
const KILLCAM_EYE = 1.15;
const KILLCAM_LOOK = 3.5;
const IMPACT_FILTER_INVERT = 'grayscale(1) contrast(8) invert(1)';
const IMPACT_FILTER_FLASH = 'grayscale(1) contrast(8) brightness(1.4)';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smooth01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

export class GameRenderer {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly arena: ArenaBuilder;
  private readonly vfx: VfxSystem;
  private readonly viewmodel: CursorViewModel;
  private readonly forge: ForgeShopScene;
  private forgeOpen = false;
  private localAuraRingAcc = 0;
  private readonly avatars = new Map<number, RemoteCursorAvatar>();
  private readonly removeList: number[] = [];
  private readonly overlay: HTMLDivElement;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly onWindowResize = (): void => this.resize();

  private settings: GameSettings;
  private baseFov: number;
  private localColorIndex: number;
  private frameColorIndex = -1;
  private frameStamp = 0;

  // camera state
  private eyeH = EYE_HEIGHT_STAND;
  private roll = 0;
  private fov: number;
  private shake = 0;
  private damageFlash = 0;
  private lastOverlayOpacity = -1;
  private menuBlend = 1;
  private orbitAngle = 0.6;
  private deadE = 0;

  // killcam state
  private killcamActive = false;
  private kcInit = false;
  private readonly kcPos = new THREE.Vector3();
  private readonly kcLook = new THREE.Vector3();
  private readonly kcDesired = new THREE.Vector3();
  private readonly kcTarget = new THREE.Vector3();
  private readonly rayO = { x: 0, y: 0, z: 0 };
  private readonly rayD = { x: 0, y: 0, z: 0 };

  // flames
  private localStreak = 0;
  /** equipped CursorStyleId of the local player (0..5) */
  private localStyle = 0;
  private localTrailAcc = 0;
  private localFlameAcc = 0;
  private localVoidAcc = 0;

  // anime black & white impact frames (World Slash)
  private impactFrameTimer = 0;
  private impactFrameTotal = 0.16;
  private impactBeat = -1;

  // last known pickup availability (for collect / respawn bursts)
  private readonly pickupState: boolean[] = [];

  // scratch
  private readonly gameQuat = new THREE.Quaternion();
  private readonly menuQuat = new THREE.Quaternion();
  private readonly menuPos = new THREE.Vector3();
  private readonly menuTarget = new THREE.Vector3(0, 7, 0);
  private readonly gamePos = new THREE.Vector3();
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly m4 = new THREE.Matrix4();
  private readonly up = new THREE.Vector3(0, 1, 0);

  constructor(container: HTMLElement, settings: GameSettings) {
    this.container = container;
    this.settings = settings;
    this.baseFov = settings.fov;
    this.fov = settings.fov;
    this.localColorIndex = 0; // server-assigned at spawn: updated via setLocalColor() / frame.colorIndex

    const renderer = new THREE.WebGLRenderer({
      antialias: false,
      alpha: false,
      powerPreference: 'high-performance',
      stencil: false,
    });
    renderer.setPixelRatio(1);
    renderer.shadowMap.enabled = false; // zero real-time shadow maps
    renderer.autoClear = false;
    renderer.setClearColor(FOG_COLOR, 1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    const canvas = renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.imageRendering = 'pixelated';
    canvas.style.touchAction = 'none';
    container.appendChild(canvas);
    this.renderer = renderer;

    this.camera = new THREE.PerspectiveCamera(settings.fov, 16 / 9, 0.06, 900);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    this.arena = new ArenaBuilder(this.scene);
    this.vfx = new VfxSystem(this.scene);
    this.arena.setSubCubeDebrisCallback((x, y, z, sx, sy, sz, vx, vy, vz, col, hot) =>
      this.vfx.spawnSubCubeDebris(x, y, z, sx, sy, sz, vx, vy, vz, col, hot)
    );
    this.viewmodel = new CursorViewModel(CURSOR_COLORS[0]);
    this.camera.add(this.viewmodel.root);
    this.forge = new ForgeShopScene(16 / 9);

    // hit / damage vignette overlay
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    const overlay = document.createElement('div');
    overlay.style.cssText =
      'position:absolute;inset:0;pointer-events:none;opacity:0;' +
      'background:radial-gradient(ellipse at center, rgba(255,0,80,0) 38%, rgba(255,30,110,0.55) 72%, rgba(190,0,70,0.95) 100%);';
    container.appendChild(overlay);
    this.overlay = overlay;

    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(container);
    } else {
      this.resizeObserver = null;
    }
    window.addEventListener('resize', this.onWindowResize);
  }

  // -------------------------------------------------------------------------
  // Settings / sizing
  // -------------------------------------------------------------------------

  setSettings(settings: GameSettings): void {
    const prev = this.settings;
    this.settings = settings;
    this.baseFov = settings.fov;
    if (prev.pixelScale !== settings.pixelScale) this.resize();
  }

  setLocalColor(colorIndex: number): void {
    this.localColorIndex = colorIndex;
    const n = CURSOR_COLORS.length;
    this.viewmodel.setColor(CURSOR_COLORS[((colorIndex % n) + n) % n]);
  }

  /** Equip the local cursor cosmetic (CursorStyleId 0..5). */
  setLocalStyle(styleId: number): void {
    this.localStyle = styleId >= 0 && styleId < 6 ? styleId | 0 : 0;
    this.viewmodel.setStyle(this.localStyle);
  }

  /** Switch the canvas between the live arena and the 3D Cyber-Forge Blacksmith Shop. */
  setForgeOpen(open: boolean): void {
    this.forgeOpen = open;
    if (open) {
      this.renderer.domElement.style.filter = '';
      this.impactBeat = -1;
      this.impactFrameTimer = 0;
      if (this.lastOverlayOpacity !== 0) {
        this.lastOverlayOpacity = 0;
        this.overlay.style.opacity = '0';
      }
    }
  }

  setForgePreview(styleId: number, accentHex?: number): void {
    this.forge.setPreviewStyle(styleId, accentHex);
  }

  rotateForgePreview(deltaRad: number): void {
    this.forge.addUserYaw(deltaRad);
  }

  triggerForgeBurst(isCraft: boolean): void {
    this.forge.triggerCraftBurst(isCraft);
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth || window.innerWidth);
    const h = Math.max(1, this.container.clientHeight || window.innerHeight);
    const ps = this.settings.pixelScale;
    const rw = Math.max(320, Math.floor(w / ps));
    const rh = Math.max(180, Math.floor(h / ps));
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(rw, rh, false);
    const canvas = this.renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.imageRendering = 'pixelated';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.forge.resize(w / h);
  }

  // -------------------------------------------------------------------------
  // Effects API
  // -------------------------------------------------------------------------

  triggerViewmodelAttack(kind: number, charge = 0): void {
    this.viewmodel.triggerAttack(kind, charge);
  }

  private shakeByDistance(x: number, y: number, z: number, maxDist: number, strength: number): void {
    const p = this.camera.position;
    const d = Math.hypot(x - p.x, y - p.y, z - p.z);
    if (d < maxDist) this.triggerScreenShake(strength * (1 - d / maxDist));
  }

  spawnAttackVfx(vfx: AttackVfxPayload): void {
    const streak = vfx.isLocal ? this.localStreak : (this.avatars.get(vfx.attackerId)?.streak ?? 0);
    const style = vfx.cursorStyle ?? (vfx.isLocal ? this.localStyle : (this.avatars.get(vfx.attackerId)?.style ?? 0));
    this.arena.recordSlashCut(vfx.ox, vfx.oy, vfx.oz, vfx.dx, vfx.dy, vfx.dz, vfx.kind, vfx.colorHex);
    this.vfx.spawnAttack(vfx, streak, style, this.arena.brokenMask);
    switch (vfx.kind) {
      case AttackKind.FlashSlam:
        this.shakeByDistance(vfx.ox, vfx.oy, vfx.oz, 34, vfx.isLocal ? 0.8 : 0.6);
        break;
      case AttackKind.FlashNova:
        this.shakeByDistance(vfx.ox, vfx.oy, vfx.oz, 30, vfx.isLocal ? 0.6 : 0.45);
        break;
      case AttackKind.Uppercut:
        if (vfx.isLocal) this.triggerScreenShake(0.25);
        break;
      case AttackKind.FlashWave:
        if (vfx.isLocal) this.triggerScreenShake(0.12 + vfx.charge * 0.25);
        break;
      case AttackKind.Slash3:
        if (vfx.isLocal) this.triggerScreenShake(0.16);
        break;
      case AttackKind.WorldSlash:
        // the whole map is cleaved: black & white impact frames + heavy shake for everyone
        this.triggerImpactFrames(0.18);
        this.triggerScreenShake(vfx.isLocal ? 1.55 : 1.2);
        break;
      default:
        break;
    }
  }

  /** Anime-style alternating black & white impact frames over the canvas (4 snappy beats). */
  triggerImpactFrames(durationS = 0.16): void {
    this.impactFrameTotal = Math.max(0.04, durationS);
    this.impactFrameTimer = this.impactFrameTotal;
    this.impactBeat = -1;
  }

  private updateImpactFrames(dt: number): void {
    const style = this.renderer.domElement.style;
    if (this.impactFrameTimer > 0) {
      this.impactFrameTimer -= dt;
      if (this.impactFrameTimer > 0) {
        const p = 1 - this.impactFrameTimer / this.impactFrameTotal;
        const beat = Math.min(3, Math.floor(p * 4));
        if (beat !== this.impactBeat) {
          this.impactBeat = beat;
          style.filter = beat % 2 === 0 ? IMPACT_FILTER_INVERT : IMPACT_FILTER_FLASH;
        }
        return;
      }
    }
    if (this.impactBeat !== -1) {
      this.impactBeat = -1;
      style.filter = '';
    }
  }

  /** Pop of sparks when a Geometry-Dash air orb is triggered. */
  spawnOrbBurstVfx(x: number, y: number, z: number, colorHex: number): void {
    this.vfx.spawnOrbBurst(x, y, z, colorHex);
  }

  /** Pickup collected / respawned on the map (World Slash void orb or Shield crystal). */
  updatePickup(id: number, active: boolean): void {
    const def = getArenaData().pickups[id];
    const was = this.pickupState[id] ?? true;
    this.pickupState[id] = active;
    this.arena.updatePickup(id, active);
    if (def && was !== active) {
      const ws = def.kind === PickupKind.WorldSlash;
      this.vfx.spawnPickupBurst(def.x, def.y, def.z, ws ? 0xc026d3 : 0x00f5ff, ws);
      this.shakeByDistance(def.x, def.y, def.z, 40, ws && !active ? 0.35 : 0.08);
    }
  }

  syncAllPickups(states: readonly boolean[]): void {
    for (let i = 0; i < states.length; i++) this.pickupState[i] = states[i];
    this.arena.syncAllPickups(states);
  }

  spawnBlockBreakVfx(blockId: number, isCoreExplosion = false, lightweight = false): void {
    const d = getArenaData().destructibles[blockId];
    if (!d) return;
    this.vfx.spawnBlockBreak(d.x, d.y, d.z, d.hx, d.hy, d.hz, d.color, isCoreExplosion, lightweight);
    if (isCoreExplosion) this.shakeByDistance(d.x, d.y, d.z, 36, 0.9);
    else if (!lightweight) this.shakeByDistance(d.x, d.y, d.z, 14, 0.12);
  }

  /** Non-lethal hit on a destructible: voxel chips + molten sparks (block's crack glow is driven by updateDestructible). */
  spawnBlockDamageVfx(blockId: number, hpRatio: number): void {
    const d = getArenaData().destructibles[blockId];
    if (!d) return;
    this.vfx.spawnBlockDamage(d.x, d.y, d.z, d.hx, d.hy, d.hz, d.color, hpRatio);
    this.shakeByDistance(d.x, d.y, d.z, 10, 0.06);
  }

  /** Slash scar / scorch crater decal on a surface (kind = AttackKind; FlashSlam / FlashNova stamp craters). */
  spawnSurfaceScarVfx(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    kind: number,
    colorHex: number,
    flameBoost = false,
    plasma = false,
    dx = 0,
    dy = 0,
    dz = -1,
    charge = 0,
    cursorStyle = 0
  ): void {
    this.vfx.spawnSurfaceScar(x, y, z, nx, ny, nz, kind, colorHex, flameBoost, plasma, dx, dy, dz, charge, cursorStyle);
  }

  spawnFlameBurst(x: number, y: number, z: number, count: number, plasma = false): void {
    this.vfx.spawnFlameBurst(x, y, z, count, plasma);
  }

  spawnDashVfx(x: number, y: number, z: number, dx: number, dz: number, colorHex: number): void {
    this.vfx.spawnDash(x, y, z, dx, dz, colorHex);
  }

  spawnWallKickVfx(x: number, y: number, z: number, nx: number, nz: number, colorHex: number): void {
    this.vfx.spawnWallKick(x, y, z, nx, nz, colorHex);
  }

  spawnJumpPadVfx(x: number, y: number, z: number): void {
    this.vfx.spawnJumpPad(x, y, z);
  }

  spawnHitVfx(x: number, y: number, z: number, colorHex: number, isKill: boolean, damage = 25): void {
    this.vfx.spawnHit(x, y, z, colorHex, isKill, damage);
    if (isKill) this.shakeByDistance(x, y, z, 22, 0.36);
    // flash the matching avatar? hits are positional only; the avatar flashes itself on HP drop.
  }

  updateDestructible(blockId: number, hp: number, maxHp: number, broken: boolean, regenPct: number): void {
    this.arena.updateDestructible(blockId, hp, maxHp, broken, regenPct);
  }

  syncAllDestructibles(states: readonly { hp: number; broken: boolean }[]): void {
    this.arena.syncAllDestructibles(states);
  }

  triggerScreenShake(intensity: number): void {
    this.shake = Math.min(1.6, Math.max(this.shake, intensity));
  }

  triggerDamageFlash(): void {
    this.damageFlash = 1;
    this.triggerScreenShake(0.3);
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  render(frame: RendererLocalFrameInput, remotePlayers: readonly RemotePlayerView[]): void {
    const dt = clamp(frame.dt, 0, 0.1);
    const nowSec = frame.nowMs * 0.001;

    if (this.forgeOpen) {
      this.forge.update(dt, nowSec);
      const r = this.renderer;
      r.clear(true, true, true);
      r.render(this.forge.scene, this.forge.camera);
      return;
    }

    if (frame.colorIndex !== this.frameColorIndex) {
      this.frameColorIndex = frame.colorIndex;
      if (frame.colorIndex !== this.localColorIndex) this.setLocalColor(frame.colorIndex);
    }

    this.localStreak = frame.streak;
    if (frame.cursorStyle !== undefined && frame.cursorStyle !== this.localStyle) {
      this.localStyle = frame.cursorStyle >= 0 && frame.cursorStyle < 6 ? frame.cursorStyle | 0 : 0;
    }
    this.updateCamera(frame, dt);
    const cam = this.camera.position;

    // remote avatars
    this.frameStamp++;
    for (let i = 0; i < remotePlayers.length; i++) {
      const v = remotePlayers[i];
      let a = this.avatars.get(v.id);
      if (!a) {
        a = new RemoteCursorAvatar(v.id, v.colorHex);
        this.avatars.set(v.id, a);
        this.scene.add(a.root);
      }
      a.stamp = this.frameStamp;
      a.update(v, dt, nowSec, cam.x, cam.y, cam.z);
      if ((v.flags & FLAG_DEAD) === 0) {
        this.emitRemoteTrail(a, v, dt, cam.x, cam.y, cam.z);
        this.emitRemoteVoid(a, v, dt, nowSec, cam.x, cam.y, cam.z);
      }
    }
    if (this.avatars.size !== remotePlayers.length) {
      this.removeList.length = 0;
      this.avatars.forEach((a, id) => {
        if (a.stamp !== this.frameStamp) this.removeList.push(id);
      });
      for (let i = 0; i < this.removeList.length; i++) {
        const id = this.removeList[i];
        const a = this.avatars.get(id);
        if (a) {
          this.scene.remove(a.root);
          a.dispose();
          this.avatars.delete(id);
        }
      }
    }

    // view-model
    const showVm = this.menuBlend < 0.5 && !this.killcamActive;
    if (showVm) {
      this.viewmodel.update(dt, nowSec, frame);
      this.emitLocalTrail(frame, dt);
      this.emitLocalVoid(frame, dt, nowSec);
    } else {
      this.viewmodel.root.visible = false;
    }

    this.arena.update(dt, nowSec, cam);
    this.vfx.update(dt);
    this.updateImpactFrames(dt);

    // damage vignette overlay
    this.damageFlash = Math.max(0, this.damageFlash - dt * 2.6);
    const op = Math.round(this.damageFlash * this.damageFlash * 90) / 100;
    if (op !== this.lastOverlayOpacity) {
      this.lastOverlayOpacity = op;
      this.overlay.style.opacity = String(op);
    }

    // two passes: world, then view-model on a cleared depth buffer (never clips into walls)
    const r = this.renderer;
    r.clear(true, true, true);
    this.camera.layers.set(0);
    r.render(this.scene, this.camera);
    if (showVm && this.viewmodel.root.visible) {
      r.clearDepth();
      this.camera.layers.set(1);
      this.scene.matrixWorldAutoUpdate = false;
      r.render(this.scene, this.camera);
      this.scene.matrixWorldAutoUpdate = true;
      this.camera.layers.set(0);
    }
  }

  /** Rising 3D pixel flames behind streaking / high-speed remote players. */
  private emitRemoteTrail(a: RemoteCursorAvatar, v: RemotePlayerView, dt: number, cx: number, cy: number, cz: number): void {
    const speed = Math.hypot(v.vx, v.vy, v.vz);
    let rate = 0;
    const lvl = getKillstreakTier(v.streak).flameLevel;
    if (v.streak >= 2) rate += 9 + lvl * 7;
    if (speed > TRAIL_SPEED) rate += (speed - TRAIL_SPEED) * 1.4;
    const dx = v.x - cx;
    const dy = v.y - cy;
    const dz = v.z - cz;
    const near = dx * dx + dy * dy + dz * dz <= 60 * 60;
    if (near && speed > 8) this.emitStyleAccent(a.style, v.x, v.y, v.z, v.vx, v.vz, speed, dt, a);
    if (rate <= 0) {
      a.flameAcc = 0;
      return;
    }
    if (dx * dx + dy * dy + dz * dz > 90 * 90) return; // too far to read; spare the pool
    a.flameAcc = Math.min(a.flameAcc + rate * dt, 4);
    const sp = Math.max(1, Math.hypot(v.vx, v.vz));
    const bx = -v.vx / sp;
    const bz = -v.vz / sp;
    const plasma = v.streak >= 7;
    while (a.flameAcc >= 1) {
      a.flameAcc -= 1;
      this.vfx.spawnFlame(
        v.x + bx * 0.45 + (Math.random() - 0.5) * 0.7,
        v.y + 0.25 + Math.random() * 1.2,
        v.z + bz * 0.45 + (Math.random() - 0.5) * 0.7,
        -v.vx * 0.1 + (Math.random() - 0.5) * 1.2,
        0.7 + Math.random() * 1.8,
        -v.vz * 0.1 + (Math.random() - 0.5) * 1.2,
        0.35 + Math.random() * 0.4,
        0.18 + lvl * 0.03 + Math.random() * 0.1,
        plasma
      );
    }
  }

  /** Perturbed purple vortex flames spiralling around a World Slash holder / charger. Returns the new accumulator. */
  private emitVoidVortex(x: number, y: number, z: number, rate: number, dt: number, acc: number, nowSec: number, radius: number): number {
    let a = Math.min(acc + rate * dt, 6);
    while (a >= 1) {
      a -= 1;
      const ang = nowSec * 7 + Math.random() * Math.PI * 2;
      const r = radius * (0.55 + Math.random() * 0.6);
      const sp = 2.5 + Math.random() * 2.5;
      this.vfx.spawnFlame(
        x + Math.cos(ang) * r,
        y + 0.1 + Math.random() * 1.9,
        z + Math.sin(ang) * r,
        -Math.sin(ang) * sp,
        0.8 + Math.random() * 2.6,
        Math.cos(ang) * sp,
        0.45 + Math.random() * 0.4,
        0.14 + Math.random() * 0.18,
        true,
        true
      );
    }
    return a;
  }

  private emitRemoteVoid(a: RemoteCursorAvatar, v: RemotePlayerView, dt: number, nowSec: number, cx: number, cy: number, cz: number): void {
    const charging = (v.flags & FLAG_WS_CHARGING) !== 0;
    const holding = (v.flags & FLAG_WORLD_SLASH) !== 0;
    if (!charging && !holding) {
      a.voidAcc = 0;
      return;
    }
    const dx = v.x - cx;
    const dy = v.y - cy;
    const dz = v.z - cz;
    if (dx * dx + dy * dy + dz * dz > 100 * 100) return;
    a.voidAcc = this.emitVoidVortex(v.x, v.y, v.z, charging ? 58 : 15, dt, a.voidAcc, nowSec, charging ? 1.5 : 1.1);
  }

  private emitLocalVoid(frame: RendererLocalFrameInput, dt: number, nowSec: number): void {
    const charge = frame.worldSlashCharge ?? 0;
    const holding = frame.hasWorldSlash === true || charge > 0;
    if (!frame.inGame || frame.dead || !holding) {
      this.localVoidAcc = 0;
      return;
    }
    const rate = charge > 0 ? 24 + charge * 90 : 8;
    this.localVoidAcc = this.emitVoidVortex(frame.x, frame.y, frame.z, rate, dt, this.localVoidAcc, nowSec, 1.5 + charge * 0.8);
  }

  /** Light cosmetic movement accent (sakura / sparks / embers) behind a moving player: a few particles per second, never spammy. */
  private emitStyleAccent(style: number, x: number, y: number, z: number, vx: number, vz: number, speed: number, dt: number, a: RemoteCursorAvatar): void {
    let rate = 0;
    if (style === 4) rate = 5;
    else if (style === 5) rate = 4.5;
    else if (style === 2) rate = 6;
    if (rate <= 0) {
      a.accentAcc = 0;
      return;
    }
    a.accentAcc = Math.min(a.accentAcc + rate * dt * Math.min(2, speed / 14), 2);
    while (a.accentAcc >= 1) {
      a.accentAcc -= 1;
      this.spawnStyleAccentParticle(style, x, y, z, vx, vz);
    }
  }

  private emitLocalStyleAccent(frame: RendererLocalFrameInput, dt: number): void {
    const style = this.localStyle;
    const speed = Math.hypot(frame.vx, frame.vz);
    let rate = 0;
    if (style === 4) rate = 4;
    else if (style === 5) rate = 3.5;
    else if (style === 2) rate = 4.5;
    if (rate <= 0 || speed < 8) {
      this.localTrailAcc = 0;
      return;
    }
    this.localTrailAcc = Math.min(this.localTrailAcc + rate * dt * Math.min(2, speed / 14), 2);
    while (this.localTrailAcc >= 1) {
      this.localTrailAcc -= 1;
      this.spawnStyleAccentParticle(style, frame.x, frame.y, frame.z, frame.vx, frame.vz);
    }
  }

  private spawnStyleAccentParticle(style: number, x: number, y: number, z: number, vx: number, vz: number): void {
    const sp = Math.max(1, Math.hypot(vx, vz));
    const bx = -vx / sp;
    const bz = -vz / sp;
    const px = x + bx * 0.7 + (Math.random() - 0.5) * 0.7;
    const py = y + 0.2 + Math.random() * 1.3;
    const pz = z + bz * 0.7 + (Math.random() - 0.5) * 0.7;
    if (style === 4) {
      // tiny electric spark
      this.vfx.spawnPixelLightning(px, py, pz, px + (Math.random() - 0.5) * 1.2, py + (Math.random() - 0.5) * 1.0, pz + (Math.random() - 0.5) * 1.2, 3, 0.18, 0.03, 0.1, 0x38e8ff, 0xffffff, 0);
    } else if (style === 5) {
      this.vfx.spawnPetalAccent(px, py, pz, bx * 1.2, bz * 1.2);
    } else if (style === 2) {
      this.vfx.spawnFlame(px, py, pz, bx * 0.8 + (Math.random() - 0.5) * 0.6, 0.8 + Math.random() * 1.4, bz * 0.8 + (Math.random() - 0.5) * 0.6, 0.35 + Math.random() * 0.3, 0.14 + Math.random() * 0.1);
    }
  }

  /** Subtle trail flames behind the local player while dashing or on a killstreak. */
  private emitLocalTrail(frame: RendererLocalFrameInput, dt: number): void {
    if (!frame.inGame || frame.dead) {
      this.localFlameAcc = 0;
      this.localAuraRingAcc = 0;
      return;
    }
    const lvl = getKillstreakTier(frame.streak).flameLevel;
    this.emitLocalStyleAccent(frame, dt);
    // Solar Inferno passive 6.5m burning aura perimeter embers
    if (this.localStyle === 2) {
      this.localAuraRingAcc = Math.min(this.localAuraRingAcc + 18 * dt, 4);
      while (this.localAuraRingAcc >= 1) {
        this.localAuraRingAcc -= 1;
        const ang = Math.random() * Math.PI * 2;
        const rad = 5.9 + Math.random() * 0.7;
        this.vfx.spawnFlame(
          frame.x + Math.cos(ang) * rad,
          frame.y + 0.12,
          frame.z + Math.sin(ang) * rad,
          -Math.sin(ang) * 1.4,
          1.1 + Math.random() * 1.6,
          Math.cos(ang) * 1.4,
          0.42 + Math.random() * 0.3,
          0.16 + Math.random() * 0.12
        );
      }
    } else {
      this.localAuraRingAcc = 0;
    }
    let rate = 0;
    if (frame.dashing) rate += 50;
    if (frame.streak >= 2) rate += 4 + lvl * 3;
    if (rate <= 0) {
      this.localFlameAcc = 0;
      return;
    }
    this.localFlameAcc = Math.min(this.localFlameAcc + rate * dt, 4);
    const sp = Math.max(1, Math.hypot(frame.vx, frame.vz));
    const bx = -frame.vx / sp;
    const bz = -frame.vz / sp;
    const plasma = frame.streak >= 7;
    while (this.localFlameAcc >= 1) {
      this.localFlameAcc -= 1;
      this.vfx.spawnFlame(
        frame.x + bx * 0.9 + (Math.random() - 0.5) * 0.5,
        frame.y + 0.15 + Math.random() * 0.8,
        frame.z + bz * 0.9 + (Math.random() - 0.5) * 0.5,
        -frame.vx * 0.08 + (Math.random() - 0.5) * 0.8,
        0.6 + Math.random() * 1.5,
        -frame.vz * 0.08 + (Math.random() - 0.5) * 0.8,
        0.3 + Math.random() * 0.3,
        0.12 + lvl * 0.02 + Math.random() * 0.08,
        plasma
      );
    }
  }

  private updateCamera(frame: RendererLocalFrameInput, dt: number): void {
    const cam = this.camera;
    const k = (rate: number): number => 1 - Math.exp(-rate * dt);
    const kc = frame.killcam !== null && frame.killcam !== undefined && frame.killcam.active && frame.inGame ? frame.killcam : null;
    this.killcamActive = kc !== null;
    if (kc === null) this.kcInit = false;

    this.menuBlend += ((frame.inGame ? 0 : 1) - this.menuBlend) * k(frame.inGame ? 6 : 2.5);
    if (frame.inGame && this.menuBlend < 0.002) this.menuBlend = 0;
    if (!frame.inGame && this.menuBlend > 0.998) this.menuBlend = 1;

    // eye height / roll / fov
    const targetEye = frame.sliding ? EYE_HEIGHT_SLIDE : EYE_HEIGHT_STAND;
    this.eyeH += (targetEye - this.eyeH) * k(frame.sliding ? 18 : 12);

    const sinY = Math.sin(frame.yaw);
    const cosY = Math.cos(frame.yaw);
    const strafe = frame.vx * cosY - frame.vz * sinY;
    const speed = Math.hypot(frame.vx, frame.vz);

    const rollTarget =
      frame.wallrunSide * 13 * DEG + clamp(-strafe * 0.0016, -0.05, 0.05) + (frame.sliding ? -0.02 : 0);
    this.roll += (rollTarget - this.roll) * k(frame.wallrunSide !== 0 ? 9 : 7);

    const momentum = smooth01((speed - BASE_SPEED) / (MAX_HARD_SPEED - BASE_SPEED));
    const fovTarget =
      kc !== null
        ? this.baseFov + 3
        : this.baseFov + 24 * momentum + (frame.dashing ? 7 : 0) + (frame.slamming ? 5 : 0);
    const prevFov = this.fov;
    this.fov += (fovTarget - this.fov) * k(frame.dashing ? 18 : 5);
    if (Math.abs(this.fov - prevFov) > 0.01 || Math.abs(cam.fov - this.fov) > 0.05) {
      cam.fov = this.fov;
      cam.updateProjectionMatrix();
    }

    // screen shake
    this.shake *= Math.exp(-9 * dt);
    if (this.shake < 0.002) this.shake = 0;
    const sh = this.shake;
    const jx = sh > 0 ? (Math.random() - 0.5) * 2 * sh * 0.07 : 0;
    const jy = sh > 0 ? (Math.random() - 0.5) * 2 * sh * 0.07 : 0;
    const jz = sh > 0 ? (Math.random() - 0.5) * 2 * sh * 0.07 : 0;
    const jr = sh > 0 ? (Math.random() - 0.5) * 2 * sh * 0.025 : 0;

    // death: sink toward the ground and tip over
    // (suppressed during the killcam: no red death tilt)
    this.deadE += ((frame.dead && frame.inGame && kc === null ? 1 : 0) - this.deadE) * k(kc !== null ? 20 : 4);

    this.gamePos.set(
      frame.x + jx,
      frame.y + this.eyeH - this.deadE * 0.85 + jy,
      frame.z + jz
    );
    this.euler.set(frame.pitch + jr * 0.6, frame.yaw + jr, this.roll + this.deadE * 0.55 + jr, 'YXZ');
    this.gameQuat.setFromEuler(this.euler);

    if (kc !== null) {
      this.viewmodel.root.visible = false;
      this.applyKillcam(kc, k, jx, jy, jz);
    }

    if (this.menuBlend <= 0) {
      cam.position.copy(this.gamePos);
      cam.quaternion.copy(this.gameQuat);
      return;
    }

    // menu: slow cinematic orbit above the arena
    this.orbitAngle += dt * 0.1;
    const a = this.orbitAngle;
    const rad = 54 + Math.sin(a * 0.6) * 7;
    const hgt = 21 + Math.sin(a * 0.9) * 6;
    this.menuPos.set(Math.sin(a) * rad, hgt, Math.cos(a) * rad);
    this.m4.lookAt(this.menuPos, this.menuTarget, this.up);
    this.menuQuat.setFromRotationMatrix(this.m4);

    const t = smooth01(this.menuBlend);
    cam.position.lerpVectors(this.gamePos, this.menuPos, t);
    cam.quaternion.slerpQuaternions(this.gameQuat, this.menuQuat, t);
  }

  /**
   * Over-the-shoulder killcam: sits 2.2m behind & above the killer (nudged right so their flaming cursor
   * doesn't block the view), pulled closer by a wall raycast, damped toward the target and looking ahead of it.
   * Overwrites gamePos / gameQuat.
   */
  private applyKillcam(kc: KillcamCameraPose, k: (rate: number) => number, jx: number, jy: number, jz: number): void {
    const yaw = kc.targetYaw;
    const pitch = kc.targetPitch;
    const cp = Math.cos(pitch);
    const fx = -Math.sin(yaw) * cp;
    const fy = Math.sin(pitch);
    const fz = -Math.cos(yaw) * cp;
    // right vector for yaw (forward = (-sin, -cos))
    const rx = Math.cos(yaw);
    const rz = -Math.sin(yaw);

    const kx = kc.targetX;
    const ky = kc.targetY + KILLCAM_EYE;
    const kz = kc.targetZ;

    let dx = -fx * KILLCAM_DIST + rx * KILLCAM_RIGHT;
    let dy = -fy * KILLCAM_DIST + KILLCAM_UP;
    let dz = -fz * KILLCAM_DIST + rz * KILLCAM_RIGHT;
    let dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-4) dist = 1e-4;
    dx /= dist;
    dy /= dist;
    dz /= dist;

    // never clip into walls: pull the camera in front of whatever is behind the killer
    this.rayO.x = kx;
    this.rayO.y = ky;
    this.rayO.z = kz;
    this.rayD.x = dx;
    this.rayD.y = dy;
    this.rayD.z = dz;
    const hit = raycastArenaSurface(this.rayO, this.rayD, dist + 0.25, this.arena.brokenMask);
    if (hit) dist = Math.max(0.55, Math.min(dist, hit.dist - 0.25));

    this.kcDesired.set(kx + dx * dist, ky + dy * dist, kz + dz * dist);
    this.kcTarget.set(kx + fx * KILLCAM_LOOK, ky + fy * KILLCAM_LOOK, kz + fz * KILLCAM_LOOK);

    if (!this.kcInit) {
      // fly in from where the local player died
      this.kcInit = true;
      this.kcPos.copy(this.gamePos);
      this.kcLook.set(0, 0, -KILLCAM_LOOK).applyQuaternion(this.gameQuat).add(this.gamePos);
    }
    this.kcPos.lerp(this.kcDesired, k(9));
    this.kcLook.lerp(this.kcTarget, k(11));

    this.gamePos.set(this.kcPos.x + jx, this.kcPos.y + jy, this.kcPos.z + jz);
    this.m4.lookAt(this.kcPos, this.kcLook, this.up);
    this.gameQuat.setFromRotationMatrix(this.m4);
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  dispose(): void {
    window.removeEventListener('resize', this.onWindowResize);
    this.resizeObserver?.disconnect();
    for (const a of this.avatars.values()) {
      this.scene.remove(a.root);
      a.dispose();
    }
    this.avatars.clear();
    this.camera.remove(this.viewmodel.root);
    this.viewmodel.dispose();
    this.forge.dispose();
    this.vfx.dispose();
    this.arena.dispose();
    disposeCursorGeometries();
    disposePixelTextures();
    this.renderer.domElement.style.filter = '';
    this.renderer.dispose();
    const canvas = this.renderer.domElement;
    if (canvas.parentElement === this.container) this.container.removeChild(canvas);
    if (this.overlay.parentElement === this.container) this.container.removeChild(this.overlay);
  }
}
