import { wrapAngle } from '../../../shared/protocol.js';
import type { AttackVfxPayload, KillcamCameraPose, RemotePlayerView } from '../types.js';

const SAMPLE_INTERVAL_MS = 50; // 20Hz circular buffer
const MAX_HISTORY_MS = 6500; // 6.5s history window
const MIN_REPLAY_HISTORY_MS = 500;
const SLOW_MO_GAME_WINDOW_MS = 550; // final 0.55s fatal hit
const SLOW_MO_SCALE = 0.5;
const FINAL_HOLD_MS = 260;
const TELEPORT_SNAP_DIST_SQ = 144; // 12m snap threshold

interface RecordedFrame {
  readonly timeMs: number;
  readonly actors: readonly RemotePlayerView[];
}

interface RecordedVfx {
  readonly timeMs: number;
  readonly payload: AttackVfxPayload;
}

export interface KillcamStartParams {
  killerId: number;
  killerName: string;
  killerColorHex: number;
  killerStreak: number;
  attackKind: number;
  deathTimeMs: number;
  durationS: number;
}

export interface KillcamStepResult {
  active: boolean;
  remainingS: number;
  durationS: number;
  isReplay: boolean;
  slowMo: boolean;
  cameraPose: KillcamCameraPose;
  actorsToRender: readonly RemotePlayerView[];
  vfxToEmit: AttackVfxPayload[];
  killerName: string;
  killerColor: number;
  killerStreak: number;
  attackKind: number;
}

function shortestAngleDiff(from: number, to: number): number {
  return wrapAngle(to - from);
}

function cloneActor(a: RemotePlayerView): RemotePlayerView {
  return {
    id: a.id,
    name: a.name,
    colorHex: a.colorHex,
    x: a.x,
    y: a.y,
    z: a.z,
    vx: a.vx,
    vy: a.vy,
    vz: a.vz,
    yaw: a.yaw,
    pitch: a.pitch,
    hp: a.hp,
    flags: a.flags,
    kills: a.kills,
    streak: a.streak,
    isBot: a.isBot,
    cursorStyle: a.cursorStyle,
  };
}

export class KillcamController {
  private readonly history: RecordedFrame[] = [];
  private readonly vfxHistory: RecordedVfx[] = [];
  private lastSampleMs = -Infinity;

  // Active playback state
  private active = false;
  private isReplay = false;
  private killerId = 0;
  private killerName = '';
  private killerColorHex = 0xff2a85;
  private killerStreak = 0;
  private attackKind = 0;
  private durationS = 5.0;
  private elapsedS = 0;

  // Frozen replay slice copied on start() so live buffer pruning never evicts active replay frames
  private replayFrames: RecordedFrame[] = [];
  private replayVfx: RecordedVfx[] = [];
  private replayStartMs = 0;
  private replayEndMs = 0;
  private slowGameMs = 0;
  private normalRealMs = 0;
  private slowRealMs = 0;
  private lastEmittedVfxMs = -Infinity;

  // Last known killer pose (fallback if killer briefly vanishes in live cam or mid-replay)
  private lastTargetX = 0;
  private lastTargetY = 2;
  private lastTargetZ = 0;
  private lastTargetYaw = 0;
  private lastTargetPitch = 0;

  private readonly interpScratch: RemotePlayerView[] = [];
  private readonly actorMapScratch = new Map<number, RemotePlayerView>();

  public recordFrame(
    nowMs: number,
    liveRemotes: readonly RemotePlayerView[],
    localActor: RemotePlayerView | null,
    force = false
  ): void {
    if (!force && nowMs - this.lastSampleMs < SAMPLE_INTERVAL_MS) {
      return;
    }

    let sampleTimeMs = nowMs;
    if (this.history.length > 0) {
      const prevTime = this.history[this.history.length - 1].timeMs;
      if (sampleTimeMs <= prevTime) {
        if (!force) return;
        sampleTimeMs = prevTime + 1;
      }
    }

    this.lastSampleMs = sampleTimeMs;

    const actors: RemotePlayerView[] = new Array(liveRemotes.length + (localActor ? 1 : 0));
    for (let i = 0; i < liveRemotes.length; i++) {
      actors[i] = cloneActor(liveRemotes[i]);
    }
    if (localActor) {
      actors[liveRemotes.length] = cloneActor(localActor);
    }

    this.history.push({ timeMs: sampleTimeMs, actors });
    this.pruneHistory(sampleTimeMs);
  }

  public recordAttackVfx(nowMs: number, payload: AttackVfxPayload): void {
    this.vfxHistory.push({
      timeMs: nowMs,
      payload: {
        attackerId: payload.attackerId,
        kind: payload.kind,
        ox: payload.ox,
        oy: payload.oy,
        oz: payload.oz,
        dx: payload.dx,
        dy: payload.dy,
        dz: payload.dz,
        charge: payload.charge,
        colorHex: payload.colorHex,
        // Always render in world space during killcam replay
        isLocal: false,
        cursorStyle: payload.cursorStyle,
      },
    });
    this.pruneHistory(nowMs);
  }

  public start(params: KillcamStartParams): void {
    this.killerId = params.killerId;
    this.killerName = params.killerName;
    this.killerColorHex = params.killerColorHex;
    this.killerStreak = params.killerStreak;
    this.attackKind = params.attackKind;
    this.durationS = Math.max(0.5, params.durationS);
    this.elapsedS = 0;
    this.active = true;

    const totalDurationMs = this.durationS * 1000;
    const lookbackMinMs = params.deathTimeMs - totalDurationMs;

    let firstIdx = -1;
    let lastIdx = -1;

    for (let i = 0; i < this.history.length; i++) {
      const frame = this.history[i];
      if (frame.timeMs < lookbackMinMs - 100) continue;
      if (frame.timeMs > params.deathTimeMs + 60) break;
      if (this.frameHasActor(frame, params.killerId)) {
        if (firstIdx === -1) firstIdx = i;
        lastIdx = i;
      }
    }

    const historySpanMs =
      firstIdx !== -1 && lastIdx > firstIdx
        ? this.history[lastIdx].timeMs - this.history[firstIdx].timeMs
        : 0;

    if (firstIdx !== -1 && lastIdx > firstIdx && historySpanMs >= MIN_REPLAY_HISTORY_MS) {
      this.isReplay = true;
      this.replayFrames = this.history.slice(firstIdx, lastIdx + 1);
      this.replayStartMs = this.replayFrames[0].timeMs;
      this.replayEndMs = this.replayFrames[this.replayFrames.length - 1].timeMs;

      this.replayVfx = [];
      for (let i = 0; i < this.vfxHistory.length; i++) {
        const ev = this.vfxHistory[i];
        if (ev.timeMs >= this.replayStartMs && ev.timeMs <= this.replayEndMs + 50) {
          this.replayVfx.push(ev);
        }
      }
      this.lastEmittedVfxMs = this.replayStartMs - 1;

      // Apply exact 0.5x slow-motion during the final 0.55s fatal hit, paced across the 5s window
      this.slowGameMs = Math.min(SLOW_MO_GAME_WINDOW_MS, historySpanMs * 0.42);
      this.slowRealMs = Math.min(totalDurationMs * 0.44, this.slowGameMs / SLOW_MO_SCALE);
      const holdRealMs = Math.min(FINAL_HOLD_MS, totalDurationMs * 0.08);
      this.normalRealMs = Math.max(100, totalDurationMs - this.slowRealMs - holdRealMs);

      const firstKiller = this.findActorInFrame(this.replayFrames[0], params.killerId);
      if (firstKiller) {
        this.setLastTargetFromActor(firstKiller);
      }
    } else {
      this.isReplay = false;
      this.replayFrames = [];
      this.replayVfx = [];
      this.replayStartMs = 0;
      this.replayEndMs = 0;
      this.slowGameMs = 0;
      this.normalRealMs = totalDurationMs;
      this.slowRealMs = 0;
      this.lastEmittedVfxMs = -Infinity;

      // Seed initial pose from most recent frame containing killer if available
      for (let i = this.history.length - 1; i >= 0; i--) {
        const killer = this.findActorInFrame(this.history[i], params.killerId);
        if (killer) {
          this.setLastTargetFromActor(killer);
          break;
        }
      }
    }
  }

  public updateKillerStreak(streak: number): void {
    if (this.active && streak > this.killerStreak) {
      this.killerStreak = streak;
    }
  }

  public stop(): void {
    this.active = false;
    this.isReplay = false;
    this.replayFrames = [];
    this.replayVfx = [];
  }

  public clear(): void {
    this.stop();
    this.history.length = 0;
    this.vfxHistory.length = 0;
    this.lastSampleMs = -Infinity;
  }

  public isActive(): boolean {
    return this.active;
  }

  public step(dt: number, liveRemotes: readonly RemotePlayerView[]): KillcamStepResult {
    if (!this.active) {
      return {
        active: false,
        remainingS: 0,
        durationS: this.durationS,
        isReplay: false,
        slowMo: false,
        cameraPose: {
          active: false,
          targetX: this.lastTargetX,
          targetY: this.lastTargetY,
          targetZ: this.lastTargetZ,
          targetYaw: this.lastTargetYaw,
          targetPitch: this.lastTargetPitch,
          targetColorHex: this.killerColorHex,
          slowMo: false,
        },
        actorsToRender: liveRemotes,
        vfxToEmit: [],
        killerName: this.killerName,
        killerColor: this.killerColorHex,
        killerStreak: this.killerStreak,
        attackKind: this.attackKind,
      };
    }

    this.elapsedS = Math.min(this.durationS, this.elapsedS + Math.max(0, dt));
    const remainingS = Math.max(0, this.durationS - this.elapsedS);
    const vfxToEmit: AttackVfxPayload[] = [];
    let slowMo = false;
    let actorsToRender: readonly RemotePlayerView[] = liveRemotes;

    if (this.isReplay && this.replayFrames.length > 0) {
      const elapsedMs = this.elapsedS * 1000;
      let playheadMs: number;

      if (elapsedMs <= this.normalRealMs) {
        const u = this.normalRealMs > 0 ? Math.max(0, Math.min(1, elapsedMs / this.normalRealMs)) : 1;
        const normalEndMs = this.replayEndMs - this.slowGameMs;
        playheadMs = this.replayStartMs + u * Math.max(0, normalEndMs - this.replayStartMs);
        slowMo = false;
      } else if (elapsedMs <= this.normalRealMs + this.slowRealMs) {
        const u = this.slowRealMs > 0 ? Math.max(0, Math.min(1, (elapsedMs - this.normalRealMs) / this.slowRealMs)) : 1;
        playheadMs = (this.replayEndMs - this.slowGameMs) + u * this.slowGameMs;
        slowMo = true;
      } else {
        playheadMs = this.replayEndMs;
        slowMo = true;
      }

      actorsToRender = this.sampleReplayFrame(playheadMs);

      for (let i = 0; i < this.replayVfx.length; i++) {
        const ev = this.replayVfx[i];
        if (ev.timeMs > this.lastEmittedVfxMs && ev.timeMs <= playheadMs) {
          vfxToEmit.push(ev.payload);
        }
      }
      this.lastEmittedVfxMs = playheadMs;
    } else {
      // Live camera follow fallback
      for (let i = 0; i < liveRemotes.length; i++) {
        if (liveRemotes[i].id === this.killerId) {
          this.setLastTargetFromActor(liveRemotes[i]);
          break;
        }
      }
      actorsToRender = liveRemotes;
      slowMo = false;
    }

    const stillActive = remainingS > 0.001;
    if (!stillActive) {
      this.active = false;
    }

    const cameraPose: KillcamCameraPose = {
      active: stillActive,
      targetX: this.lastTargetX,
      targetY: this.lastTargetY,
      targetZ: this.lastTargetZ,
      targetYaw: this.lastTargetYaw,
      targetPitch: this.lastTargetPitch,
      targetColorHex: this.killerColorHex,
      slowMo,
    };

    return {
      active: stillActive,
      remainingS,
      durationS: this.durationS,
      isReplay: this.isReplay,
      slowMo,
      cameraPose,
      actorsToRender,
      vfxToEmit,
      killerName: this.killerName,
      killerColor: this.killerColorHex,
      killerStreak: this.killerStreak,
      attackKind: this.attackKind,
    };
  }

  private sampleReplayFrame(playheadMs: number): readonly RemotePlayerView[] {
    this.interpScratch.length = 0;
    const frames = this.replayFrames;
    const count = frames.length;
    if (count === 0) return this.interpScratch;

    let frameA = frames[0];
    let frameB = frames[0];
    let alpha = 0;

    if (playheadMs <= frames[0].timeMs) {
      frameA = frames[0];
      frameB = frames[0];
      alpha = 0;
    } else if (playheadMs >= frames[count - 1].timeMs) {
      frameA = frames[count - 1];
      frameB = frames[count - 1];
      alpha = 1;
    } else {
      // Binary search for bracketing frames [frameA, frameB]
      let lo = 0;
      let hi = count - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (frames[mid].timeMs <= playheadMs) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      frameA = frames[lo];
      frameB = frames[hi];
      const span = frameB.timeMs - frameA.timeMs;
      alpha = span > 0 ? Math.max(0, Math.min(1, (playheadMs - frameA.timeMs) / span)) : 1;
    }

    if (frameA === frameB) {
      for (let i = 0; i < frameA.actors.length; i++) {
        const a = frameA.actors[i];
        const copy = cloneActor(a);
        this.interpScratch.push(copy);
        if (copy.id === this.killerId) {
          this.setLastTargetFromActor(copy);
        }
      }
      return this.interpScratch;
    }

    this.actorMapScratch.clear();
    for (let i = 0; i < frameA.actors.length; i++) {
      const a = frameA.actors[i];
      this.actorMapScratch.set(a.id, a);
    }

    for (let i = 0; i < frameB.actors.length; i++) {
      const b = frameB.actors[i];
      const a = this.actorMapScratch.get(b.id);
      let view: RemotePlayerView;

      if (!a) {
        view = cloneActor(b);
      } else {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        if (dx * dx + dy * dy + dz * dz > TELEPORT_SNAP_DIST_SQ) {
          view = cloneActor(b);
        } else {
          view = {
            id: b.id,
            name: b.name,
            colorHex: b.colorHex,
            x: a.x + dx * alpha,
            y: a.y + dy * alpha,
            z: a.z + dz * alpha,
            vx: a.vx + (b.vx - a.vx) * alpha,
            vy: a.vy + (b.vy - a.vy) * alpha,
            vz: a.vz + (b.vz - a.vz) * alpha,
            yaw: wrapAngle(a.yaw + shortestAngleDiff(a.yaw, b.yaw) * alpha),
            pitch: a.pitch + (b.pitch - a.pitch) * alpha,
            hp: alpha >= 0.5 ? b.hp : a.hp,
            flags: alpha >= 0.5 ? b.flags : a.flags,
            kills: alpha >= 0.5 ? b.kills : a.kills,
            streak: alpha >= 0.5 ? b.streak : a.streak,
            isBot: b.isBot,
            cursorStyle: b.cursorStyle,
          };
        }
      }

      this.interpScratch.push(view);
      if (view.id === this.killerId) {
        this.setLastTargetFromActor(view);
      }
    }

    return this.interpScratch;
  }

  private setLastTargetFromActor(actor: RemotePlayerView): void {
    this.lastTargetX = actor.x;
    this.lastTargetY = actor.y;
    this.lastTargetZ = actor.z;
    this.lastTargetYaw = actor.yaw;
    this.lastTargetPitch = actor.pitch;
  }

  private frameHasActor(frame: RecordedFrame, id: number): boolean {
    for (let i = 0; i < frame.actors.length; i++) {
      if (frame.actors[i].id === id) return true;
    }
    return false;
  }

  private findActorInFrame(frame: RecordedFrame, id: number): RemotePlayerView | null {
    for (let i = 0; i < frame.actors.length; i++) {
      if (frame.actors[i].id === id) return frame.actors[i];
    }
    return null;
  }

  private pruneHistory(nowMs: number): void {
    const cutoff = nowMs - MAX_HISTORY_MS;
    let dropFrames = 0;
    while (dropFrames < this.history.length && this.history[dropFrames].timeMs < cutoff) {
      dropFrames++;
    }
    if (dropFrames > 0) {
      this.history.splice(0, dropFrames);
    }

    let dropVfx = 0;
    while (dropVfx < this.vfxHistory.length && this.vfxHistory[dropVfx].timeMs < cutoff) {
      dropVfx++;
    }
    if (dropVfx > 0) {
      this.vfxHistory.splice(0, dropVfx);
	  const ciFailTest: number = 'boom';
    }
  }
}
