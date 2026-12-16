import * as THREE from 'three';
import { getArenaData } from '../../../shared/arena.js';
import {
  AttackKind,
  BASE_SPEED,
  CURSOR_COLORS,
  EYE_HEIGHT_SLIDE,
  EYE_HEIGHT_STAND,
  MAX_HARD_SPEED,
} from '../../../shared/constants.js';
import type { AttackVfxPayload, GameSettings, RemotePlayerView } from '../types.js';
import { ArenaBuilder, FOG_COLOR } from './arenaBuilder.js';
import { CursorViewModel, RemoteCursorAvatar, disposeCursorGeometries } from './cursorMesh.js';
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
}

const DEG = Math.PI / 180;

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
    this.localColorIndex = settings.cursorColorIndex;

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
    this.viewmodel = new CursorViewModel(CURSOR_COLORS[settings.cursorColorIndex % CURSOR_COLORS.length]);
    this.camera.add(this.viewmodel.root);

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
    if (prev.cursorColorIndex !== settings.cursorColorIndex) this.setLocalColor(settings.cursorColorIndex);
  }

  setLocalColor(colorIndex: number): void {
    this.localColorIndex = colorIndex;
    const n = CURSOR_COLORS.length;
    this.viewmodel.setColor(CURSOR_COLORS[((colorIndex % n) + n) % n]);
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
    this.vfx.spawnAttack(vfx);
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
      default:
        break;
    }
  }

  spawnBlockBreakVfx(blockId: number, isCoreExplosion = false): void {
    const d = getArenaData().destructibles[blockId];
    if (!d) return;
    this.vfx.spawnBlockBreak(d.x, d.y, d.z, d.hx, d.hy, d.hz, d.color, isCoreExplosion);
    if (isCoreExplosion) this.shakeByDistance(d.x, d.y, d.z, 36, 0.9);
    else this.shakeByDistance(d.x, d.y, d.z, 14, 0.12);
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

  spawnHitVfx(x: number, y: number, z: number, colorHex: number, isKill: boolean): void {
    this.vfx.spawnHit(x, y, z, colorHex, isKill);
    if (isKill) this.shakeByDistance(x, y, z, 20, 0.3);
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

    if (frame.colorIndex !== this.frameColorIndex) {
      this.frameColorIndex = frame.colorIndex;
      if (frame.colorIndex !== this.localColorIndex) this.setLocalColor(frame.colorIndex);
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
    const showVm = this.menuBlend < 0.5;
    if (showVm) {
      this.viewmodel.update(dt, nowSec, frame);
    } else {
      this.viewmodel.root.visible = false;
    }

    this.arena.update(dt, nowSec, cam);
    this.vfx.update(dt);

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

  private updateCamera(frame: RendererLocalFrameInput, dt: number): void {
    const cam = this.camera;
    const k = (rate: number): number => 1 - Math.exp(-rate * dt);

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
    const fovTarget = this.baseFov + 24 * momentum + (frame.dashing ? 7 : 0) + (frame.slamming ? 5 : 0);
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
    this.deadE += ((frame.dead && frame.inGame ? 1 : 0) - this.deadE) * k(4);

    this.gamePos.set(
      frame.x + jx,
      frame.y + this.eyeH - this.deadE * 0.85 + jy,
      frame.z + jz
    );
    this.euler.set(frame.pitch + jr * 0.6, frame.yaw + jr, this.roll + this.deadE * 0.55 + jr, 'YXZ');
    this.gameQuat.setFromEuler(this.euler);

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
    this.vfx.dispose();
    this.arena.dispose();
    disposeCursorGeometries();
    disposePixelTextures();
    this.renderer.dispose();
    const canvas = this.renderer.domElement;
    if (canvas.parentElement === this.container) this.container.removeChild(canvas);
    if (this.overlay.parentElement === this.container) this.container.removeChild(this.overlay);
  }
}
