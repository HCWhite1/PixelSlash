import { AttackKind, CursorRmbMode, WORLD_SLASH_CHARGE_S } from '../../../shared/constants.js';
import type { MoveInput } from '../../../shared/physics.js';
import { wrapAngle } from '../../../shared/protocol.js';
import type { GameSettings } from '../types.js';

const PITCH_LIMIT = 1.52;
const BASE_MOUSE_SENS = 0.0022;
const COMBO_RESET_MS = 650;
const LMB_BUFFER_MS = 165;
const RMB_CHARGE_DURATION_S = 0.85;
const WORLD_SLASH_READY_THRESHOLD = 0.99;
const WHEEL_DEBOUNCE_MS = 160;
const WHEEL_THRESHOLD = 25;
const WHEEL_ACCUM_EXPIRE_MS = 220;

export interface InputFrameState {
  rmbCharge: number;
  worldSlashCharge: number;
  isWorldSlashCharging: boolean;
  isLaserFiring: boolean;
}

export interface QueuedRmbAttack {
  kind: AttackKind.FlashWave | AttackKind.WorldSlash;
  charge: number;
}

export interface InputCallbacks {
  onPointerLockChange?: (locked: boolean) => void;
  onToggleMute?: () => void;
  onToggleHelp?: () => void;
  onRespawnTrigger?: () => void;
}

export class InputManager {
  private readonly container: HTMLElement;
  private settings: GameSettings;
  private readonly callbacks: InputCallbacks;

  private readonly keysDown = new Set<string>();
  private pointerLocked = false;
  private active = false;

  // Look angles
  public yaw = 0;
  public pitch = 0;

  // Edge-triggered movement flags (consumed once per frame's first physics step)
  private jumpPressedEdge = false;
  private dashPressedEdge = false;
  private slidePressedEdge = false;

  // Active cursor kit input overrides
  private lmbDisabled = false;
  private rmbMode: CursorRmbMode = 'flashwave';

  // LMB 3-hit combo & buffer
  private lmbHeld = false;
  private lmbBufferUntilMs = 0;
  private comboStep = 0;
  private lastSlashMs = -10000;

  // RMB charge -> FlashWave, continuous Laser, dual-hand Slash, or 5s World Slash
  private rmbHeld = false;
  private rmbSlashBufferUntilMs = 0;
  private rmbComboStep = 1;
  private lastRmbSlashMs = -10000;
  private rmbCharge = 0;
  private rmbReleasedCharge: number | null = null;
  private rmbReleaseBufferUntilMs = 0;
  private worldSlashAvailable = false;
  private worldSlashCharging = false;
  private worldSlashCharge = 0;
  private worldSlashReleased = false;
  private worldSlashReleaseBufferUntilMs = 0;

  // Scroll wheel / Q / F triggers
  private wheelAccum = 0;
  private lastWheelEventMs = 0;
  private lastWheelTriggerMs = -10000;
  private wheelUpQueuedUntilMs = 0;
  private wheelDownQueuedUntilMs = 0;

  constructor(container: HTMLElement, settings: GameSettings, callbacks: InputCallbacks = {}) {
    this.container = container;
    this.settings = { ...settings };
    this.callbacks = callbacks;

    document.addEventListener('pointerlockchange', this.handlePointerLockChange);
    document.addEventListener('pointerlockerror', this.handlePointerLockError);
    document.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mouseup', this.handleMouseUp);
    window.addEventListener('wheel', this.handleWheel, { passive: false });
    window.addEventListener('contextmenu', this.handleContextMenu);
    window.addEventListener('blur', this.handleBlur);
  }

  public setSettings(settings: GameSettings): void {
    this.settings = { ...settings };
  }

  public setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.resetInputState();
    }
  }

  public setLook(yaw: number, pitch: number): void {
    this.yaw = wrapAngle(yaw);
    this.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch));
  }

  public isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  public requestPointerLock(): void {
    if (document.pointerLockElement === this.container) return;
    try {
      const result = this.container.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          // Browser may reject if not initiated by direct gesture or immediately after ESC
        });
      }
    } catch {
      // Ignore pointer lock rejection
    }
  }

  public exitPointerLock(): void {
    if (document.pointerLockElement) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore
      }
    }
  }

  public setWorldSlashAvailable(has: boolean): void {
    this.worldSlashAvailable = has;
    if (!has) {
      this.worldSlashCharging = false;
      this.worldSlashCharge = 0;
      this.worldSlashReleased = false;
      this.worldSlashReleaseBufferUntilMs = 0;
    }
  }

  public setKitMode(lmbDisabled: boolean, rmbMode: CursorRmbMode): void {
    this.lmbDisabled = lmbDisabled;
    this.rmbMode = rmbMode;
    if (lmbDisabled) {
      this.lmbBufferUntilMs = 0;
    }
    if (rmbMode !== 'flashwave' && !this.worldSlashCharging) {
      this.rmbCharge = 0;
      this.rmbReleasedCharge = null;
      this.rmbReleaseBufferUntilMs = 0;
    }
    if (rmbMode !== 'slash') {
      this.rmbSlashBufferUntilMs = 0;
    }
  }

  public resetInputState(): void {
    this.keysDown.clear();
    this.jumpPressedEdge = false;
    this.dashPressedEdge = false;
    this.slidePressedEdge = false;
    this.lmbHeld = false;
    this.lmbBufferUntilMs = 0;
    this.rmbHeld = false;
    this.rmbSlashBufferUntilMs = 0;
    this.rmbCharge = 0;
    this.rmbReleasedCharge = null;
    this.rmbReleaseBufferUntilMs = 0;
    this.worldSlashCharging = false;
    this.worldSlashCharge = 0;
    this.worldSlashReleased = false;
    this.worldSlashReleaseBufferUntilMs = 0;
    this.wheelAccum = 0;
    this.wheelUpQueuedUntilMs = 0;
    this.wheelDownQueuedUntilMs = 0;
  }

  public update(dt: number, nowMs: number): void {
    if (this.rmbHeld && this.pointerLocked && this.active) {
      if (this.worldSlashCharging) {
        if (!this.worldSlashAvailable) {
          this.worldSlashCharging = false;
          this.worldSlashCharge = 0;
          this.rmbCharge = 0;
        } else {
          this.worldSlashCharge = Math.min(1, this.worldSlashCharge + dt / WORLD_SLASH_CHARGE_S);
          this.rmbCharge = this.worldSlashCharge;
        }
      } else if (this.rmbMode === 'flashwave') {
        this.rmbCharge = Math.min(1, this.rmbCharge + dt / RMB_CHARGE_DURATION_S);
        this.worldSlashCharge = 0;
      } else {
        this.rmbCharge = 0;
        this.worldSlashCharge = 0;
      }
    } else if (!this.rmbHeld) {
      this.rmbCharge = 0;
      this.worldSlashCharge = 0;
      this.worldSlashCharging = false;
    }

    if (this.rmbReleasedCharge !== null && nowMs > this.rmbReleaseBufferUntilMs) {
      this.rmbReleasedCharge = null;
    }

    if (this.worldSlashReleased && nowMs > this.worldSlashReleaseBufferUntilMs) {
      this.worldSlashReleased = false;
    }

    if (this.wheelAccum !== 0 && nowMs - this.lastWheelEventMs > WHEEL_ACCUM_EXPIRE_MS) {
      this.wheelAccum = 0;
    }
  }

  public getRmbCharge(): number {
    return this.rmbCharge;
  }

  public getWorldSlashCharge(): number {
    return this.worldSlashCharge;
  }

  public isWorldSlashCharging(): boolean {
    return this.worldSlashCharging;
  }

  public isLaserFiring(): boolean {
    return (
      this.active &&
      this.pointerLocked &&
      this.rmbHeld &&
      !this.worldSlashCharging &&
      this.rmbMode === 'laser'
    );
  }

  public getFrameState(): InputFrameState {
    return {
      rmbCharge: this.rmbCharge,
      worldSlashCharge: this.worldSlashCharge,
      isWorldSlashCharging: this.worldSlashCharging,
      isLaserFiring: this.isLaserFiring(),
    };
  }

  public getMoveInput(uppercutTriggered = false, slamTriggered = false): MoveInput {
    const canMove = this.active && this.pointerLocked;
    // Use KeyboardEvent.code ONLY so French AZERTY (ZQSD) and English QWERTY (WASD) work identically!
    const forward = canMove
      ? (this.keysDown.has('KeyW') ? 1 : 0) - (this.keysDown.has('KeyS') ? 1 : 0)
      : 0;
    const right = canMove
      ? (this.keysDown.has('KeyD') ? 1 : 0) - (this.keysDown.has('KeyA') ? 1 : 0)
      : 0;
    const jumpHeld = canMove && this.keysDown.has('Space');
    const slideHeld =
      canMove &&
      (this.keysDown.has('ControlLeft') ||
        this.keysDown.has('ControlRight') ||
        this.keysDown.has('KeyC'));

    return {
      forward,
      right,
      jumpPressed: canMove && this.jumpPressedEdge,
      jumpHeld,
      dashPressed: canMove && this.dashPressedEdge,
      slideHeld,
      slidePressed: canMove && this.slidePressedEdge,
      yaw: this.yaw,
      pitch: this.pitch,
      uppercutTriggered,
      slamTriggered,
    };
  }

  public consumeStepEdges(): void {
    this.jumpPressedEdge = false;
    this.dashPressedEdge = false;
    this.slidePressedEdge = false;
  }

  public hasPendingLmb(nowMs: number): boolean {
    if (!this.active || !this.pointerLocked || this.lmbDisabled) return false;
    return this.lmbHeld || nowMs <= this.lmbBufferUntilMs;
  }

  public consumeLmbSlash(nowMs: number): AttackKind {
    if (nowMs - this.lastSlashMs > COMBO_RESET_MS) {
      this.comboStep = 0;
    }
    const kind =
      this.comboStep === 0
        ? AttackKind.Slash1
        : this.comboStep === 1
          ? AttackKind.Slash2
          : AttackKind.Slash3;
    this.comboStep = (this.comboStep + 1) % 3;
    this.lastSlashMs = nowMs;
    this.lmbBufferUntilMs = 0;
    return kind;
  }

  public hasPendingRmbSlash(nowMs: number): boolean {
    if (!this.active || !this.pointerLocked) return false;
    if (this.worldSlashCharging || this.rmbMode !== 'slash') return false;
    return this.rmbHeld || nowMs <= this.rmbSlashBufferUntilMs;
  }

  public consumeRmbSlash(nowMs: number): AttackKind {
    if (nowMs - this.lastRmbSlashMs > COMBO_RESET_MS) {
      this.rmbComboStep = 1;
    }
    const kind =
      this.rmbComboStep === 0
        ? AttackKind.Slash1
        : this.rmbComboStep === 1
          ? AttackKind.Slash2
          : AttackKind.Slash3;
    this.rmbComboStep = (this.rmbComboStep + 1) % 3;
    this.lastRmbSlashMs = nowMs;
    this.rmbSlashBufferUntilMs = 0;
    return kind;
  }

  public consumeRmbRelease(nowMs: number): number | null {
    if (!this.active || !this.pointerLocked) return null;
    if (this.rmbReleasedCharge !== null && nowMs <= this.rmbReleaseBufferUntilMs) {
      const charge = this.rmbReleasedCharge;
      this.rmbReleasedCharge = null;
      this.rmbReleaseBufferUntilMs = 0;
      return charge;
    }
    return null;
  }

  public consumeWorldSlashRelease(nowMs: number): boolean {
    if (!this.active || !this.pointerLocked) return false;
    if (this.worldSlashReleased && nowMs <= this.worldSlashReleaseBufferUntilMs) {
      this.worldSlashReleased = false;
      this.worldSlashReleaseBufferUntilMs = 0;
      return true;
    }
    return false;
  }

  public consumeQueuedRmbAttack(nowMs: number): QueuedRmbAttack | null {
    if (this.consumeWorldSlashRelease(nowMs)) {
      return { kind: AttackKind.WorldSlash, charge: 1.0 };
    }
    const flashCharge = this.consumeRmbRelease(nowMs);
    if (flashCharge !== null) {
      return { kind: AttackKind.FlashWave, charge: flashCharge };
    }
    return null;
  }

  public consumeWheelUp(nowMs: number): boolean {
    if (!this.active || !this.pointerLocked) return false;
    if (nowMs <= this.wheelUpQueuedUntilMs) {
      this.wheelUpQueuedUntilMs = 0;
      return true;
    }
    return false;
  }

  public consumeWheelDown(nowMs: number): boolean {
    if (!this.active || !this.pointerLocked) return false;
    if (nowMs <= this.wheelDownQueuedUntilMs) {
      this.wheelDownQueuedUntilMs = 0;
      return true;
    }
    return false;
  }

  public dispose(): void {
    document.removeEventListener('pointerlockchange', this.handlePointerLockChange);
    document.removeEventListener('pointerlockerror', this.handlePointerLockError);
    document.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('mousedown', this.handleMouseDown);
    window.removeEventListener('mouseup', this.handleMouseUp);
    window.removeEventListener('wheel', this.handleWheel);
    window.removeEventListener('contextmenu', this.handleContextMenu);
    window.removeEventListener('blur', this.handleBlur);
  }

  private isTypingTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
  }

  private readonly handlePointerLockChange = (): void => {
    const locked = document.pointerLockElement === this.container;
    this.pointerLocked = locked;
    if (!locked) {
      this.resetInputState();
    }
    this.callbacks.onPointerLockChange?.(locked);
  };

  private readonly handlePointerLockError = (): void => {
    this.pointerLocked = document.pointerLockElement === this.container;
  };

  private readonly handleMouseMove = (e: MouseEvent): void => {
    if (!this.pointerLocked || !this.active) return;
    // Clamp sudden OS/browser pointer-lock spikes
    const mx = Math.max(-180, Math.min(180, e.movementX));
    const my = Math.max(-180, Math.min(180, e.movementY));
    const scale = this.settings.sensitivity * BASE_MOUSE_SENS;
    this.yaw = wrapAngle(this.yaw - mx * scale);
    this.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, this.pitch - my * scale));
  };

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (this.isTypingTarget(e.target)) return;

    const code = e.code;

    // Global quick hotkeys
    if (!e.repeat) {
      if (code === 'KeyM') {
        this.callbacks.onToggleMute?.();
        return;
      }
      if (code === 'KeyH') {
        this.callbacks.onToggleHelp?.();
        return;
      }
    }

    if (!this.active) return;

    if (code === 'Space' && !e.repeat) {
      this.callbacks.onRespawnTrigger?.();
    }

    if (!this.pointerLocked) return;

    // Prevent browser defaults (scroll, find, tab shortcuts) while locked in combat
    if (
      code === 'Space' ||
      code === 'ControlLeft' ||
      code === 'ControlRight' ||
      code === 'Tab' ||
      e.ctrlKey
    ) {
      e.preventDefault();
    }

    const wasDown = this.keysDown.has(code);
    this.keysDown.add(code);

    if (!wasDown) {
      const nowMs = performance.now();
      if (code === 'Space') {
        this.jumpPressedEdge = true;
      } else if (code === 'ShiftLeft' || code === 'ShiftRight' || code === 'KeyE') {
        this.dashPressedEdge = true;
      } else if (code === 'ControlLeft' || code === 'ControlRight' || code === 'KeyC') {
        this.slidePressedEdge = true;
      } else if (code === 'KeyQ') {
        this.wheelUpQueuedUntilMs = nowMs + 160;
      } else if (code === 'KeyF') {
        this.wheelDownQueuedUntilMs = nowMs + 160;
      }
    }
  };

  private readonly handleKeyUp = (e: KeyboardEvent): void => {
    this.keysDown.delete(e.code);
  };

  private readonly handleMouseDown = (e: MouseEvent): void => {
    if (!this.active) return;
    if (e.button === 0) {
      this.callbacks.onRespawnTrigger?.();
    }
    if (!this.pointerLocked) return;

    const nowMs = performance.now();
    if (e.button === 0) {
      this.lmbHeld = true;
      if (!this.lmbDisabled) {
        this.lmbBufferUntilMs = nowMs + LMB_BUFFER_MS;
      }
    } else if (e.button === 2) {
      e.preventDefault();
      this.rmbHeld = true;
      this.rmbCharge = 0;
      this.worldSlashCharge = 0;
      this.worldSlashCharging = this.worldSlashAvailable;
      if (!this.worldSlashCharging && this.rmbMode === 'slash') {
        this.rmbSlashBufferUntilMs = nowMs + LMB_BUFFER_MS;
      }
    }
  };

  private readonly handleMouseUp = (e: MouseEvent): void => {
    if (e.button === 0) {
      this.lmbHeld = false;
    } else if (e.button === 2) {
      if (this.rmbHeld && this.active && this.pointerLocked) {
        const nowMs = performance.now();
        if (this.worldSlashCharging) {
          if (this.worldSlashAvailable && this.worldSlashCharge >= WORLD_SLASH_READY_THRESHOLD) {
            this.worldSlashReleased = true;
            this.worldSlashReleaseBufferUntilMs = nowMs + 240;
          }
          // Released early (< 0.99): cancel gracefully without firing so orb stays intact
        } else if (this.rmbMode === 'flashwave') {
          this.rmbReleasedCharge = this.rmbCharge;
          this.rmbReleaseBufferUntilMs = nowMs + 180;
        }
      }
      this.rmbHeld = false;
      this.rmbCharge = 0;
      this.worldSlashCharge = 0;
      this.worldSlashCharging = false;
    }
  };

  private readonly handleWheel = (e: WheelEvent): void => {
    if (!this.active || !this.pointerLocked) return;
    e.preventDefault();

    const nowMs = performance.now();
    if (nowMs - this.lastWheelEventMs > WHEEL_ACCUM_EXPIRE_MS) {
      this.wheelAccum = 0;
    }
    this.lastWheelEventMs = nowMs;
    this.wheelAccum += e.deltaY;

    if (nowMs - this.lastWheelTriggerMs < WHEEL_DEBOUNCE_MS) {
      return;
    }

    if (this.wheelAccum <= -WHEEL_THRESHOLD) {
      this.wheelUpQueuedUntilMs = nowMs + 170;
      this.wheelAccum = 0;
      this.lastWheelTriggerMs = nowMs;
    } else if (this.wheelAccum >= WHEEL_THRESHOLD) {
      this.wheelDownQueuedUntilMs = nowMs + 170;
      this.wheelAccum = 0;
      this.lastWheelTriggerMs = nowMs;
    }
  };

  private readonly handleContextMenu = (e: MouseEvent): void => {
    if (this.pointerLocked || e.target === this.container || this.container.contains(e.target as Node | null)) {
      e.preventDefault();
    }
  };

  private readonly handleBlur = (): void => {
    this.resetInputState();
  };
}
