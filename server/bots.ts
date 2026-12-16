/**
 * Holo-Bots: ultra-light server-side AI actors that keep the arena populated
 * when fewer than MIN_POPULATED_ACTORS humans are online.
 *
 * Bots run the exact same shared movement code as players (`stepPlayerPhysics`)
 * at a coarse fixed substep, so they ride ramps, jump pads and decks for free.
 * The "brain" only thinks every ~0.2s; per-tick work is a couple of physics
 * substeps per bot (a few microseconds each).
 */
import { forEachDestructibleInXZ, getArenaData } from '../shared/arena.js';
import {
  AttackKind,
  BASE_SPEED,
  CURSOR_COLORS,
  EYE_HEIGHT_STAND,
  FLAG_DEAD,
  PLAYER_HEIGHT,
} from '../shared/constants.js';
import { ATTACK_SPECS } from '../shared/combat.js';
import {
  createInitialMotionState,
  getMotionFlags,
  stepPlayerPhysics,
  type MoveInput,
  type PlayerMotionState,
} from '../shared/physics.js';

export const BOT_NAMES: readonly string[] = ['HOLO-BLADE', 'NEON-CURS0R', 'VOXEL-DASH', 'CYBER-SYNC', 'BYTE-SLICE'];

/** Mutable actor body the controller drives (the server's actor object satisfies this). */
export interface BotBody {
  readonly id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  motionFlags: number;
  hp: number;
  dead: boolean;
}

/** Read-only view of any actor (bot or human) a bot may chase. */
export interface BotTargetView {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly dead: boolean;
  readonly isBot: boolean;
}

export interface BotAttackRequest {
  botId: number;
  kind: AttackKind;
  charge: number;
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
  speed: number;
}

export interface BotControllerOptions {
  /** Invoked when a bot decides to attack; the server validates & resolves it like any attack. */
  onAttack: (req: BotAttackRequest) => void;
  /** Deterministic RNG hook for tests. */
  random?: () => number;
  /** Max physics substep in seconds (default 0.06 => 1 step per 50ms tick; keeps 4 bots < 0.05ms). */
  maxSubstepS?: number;
}

export interface BotIdentity {
  name: string;
  colorIndex: number;
}

/** Pick an unused cyber name + neon color for a new bot. */
export function pickBotIdentity(
  usedNames: ReadonlySet<string>,
  usedColors: ReadonlySet<number>,
  seq: number
): BotIdentity {
  let name = '';
  for (let i = 0; i < BOT_NAMES.length; i++) {
    const candidate = BOT_NAMES[(seq + i) % BOT_NAMES.length];
    if (!usedNames.has(candidate)) {
      name = candidate;
      break;
    }
  }
  if (!name) name = `${BOT_NAMES[seq % BOT_NAMES.length].slice(0, 12)}-${(seq % 99) + 1}`;

  // Bots prefer the saturated neon slots (skip Pure Pixel White = last index).
  const neonSlots = CURSOR_COLORS.length - 1;
  let colorIndex = seq % neonSlots;
  for (let i = 0; i < neonSlots; i++) {
    const c = (seq * 3 + i) % neonSlots;
    if (!usedColors.has(c)) {
      colorIndex = c;
      break;
    }
  }
  return { name, colorIndex };
}

function segmentIntersectsAABB(
  ax: number,
  ay: number,
  az: number,
  dx: number,
  dy: number,
  dz: number,
  bx: number,
  by: number,
  bz: number,
  hx: number,
  hy: number,
  hz: number
): boolean {
  let tMin = 0;
  let tMax = 1;
  if (Math.abs(dx) < 1e-9) {
    if (ax < bx - hx || ax > bx + hx) return false;
  } else {
    let t1 = (bx - hx - ax) / dx;
    let t2 = (bx + hx - ax) / dx;
    if (t1 > t2) {
      const t = t1;
      t1 = t2;
      t2 = t;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return false;
  }
  if (Math.abs(dy) < 1e-9) {
    if (ay < by - hy || ay > by + hy) return false;
  } else {
    let t1 = (by - hy - ay) / dy;
    let t2 = (by + hy - ay) / dy;
    if (t1 > t2) {
      const t = t1;
      t1 = t2;
      t2 = t;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return false;
  }
  if (Math.abs(dz) < 1e-9) {
    if (az < bz - hz || az > bz + hz) return false;
  } else {
    let t1 = (bz - hz - az) / dz;
    let t2 = (bz + hz - az) / dz;
    if (t1 > t2) {
      const t = t1;
      t1 = t2;
      t2 = t;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return false;
  }
  return true;
}

/**
 * Segment vs. static solids (floor excluded) and optional intact voxel walls/pillars LOS test.
 */
export function lineOfSightClear(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  brokenMask?: Uint8Array | readonly boolean[]
): boolean {
  const arena = getArenaData();
  const solids = arena.solids;
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  for (let i = 0; i < solids.length; i++) {
    const b = solids[i];
    if (b.kind === 'floor') continue;
    if (segmentIntersectsAABB(ax, ay, az, dx, dy, dz, b.x, b.y, b.z, b.hx, b.hy, b.hz)) {
      return false;
    }
  }
  if (brokenMask) {
    let blocked = false;
    const minX = Math.min(ax, bx) - 1.5;
    const maxX = Math.max(ax, bx) + 1.5;
    const minZ = Math.min(az, bz) - 1.5;
    const maxZ = Math.max(az, bz) + 1.5;
    forEachDestructibleInXZ(arena, minX, maxX, minZ, maxZ, (id) => {
      if (blocked || brokenMask[id]) return;
      const d = arena.destructibles[id];
      if (d.kind !== 'wall' && d.kind !== 'pillar') return;
      if (segmentIntersectsAABB(ax, ay, az, dx, dy, dz, d.x, d.y, d.z, d.hx, d.hy, d.hz)) {
        blocked = true;
      }
    });
    if (blocked) return false;
  }
  return true;
}

/** Points of interest bots roam between: dais, ramps, jump pads, flanks. */
const ROAM_POINTS: readonly [number, number][] = (() => {
  const pts: [number, number][] = [
    [0, 0],
    [0, 12.5],
    [0, -12.5],
    [12.5, 0],
    [-12.5, 0],
    [22, 0],
    [-22, 0],
    [0, 22],
    [0, -22],
    [30, 30],
    [-30, 30],
    [30, -30],
    [-30, -30],
    [44, 0],
    [-44, 0],
    [0, 44],
    [0, -44],
  ];
  for (const pad of getArenaData().jumpPads) pts.push([pad.x, pad.z]);
  return pts;
})();

const EDGE_LIMIT = 50;
const THINK_INTERVAL_S = 0.2;
const TURN_RATE = 7.5; // rad/s
const MELEE_RANGE = 4.3;
const WAVE_MIN_RANGE = 8;
const WAVE_MAX_RANGE = 24;

class BotBrain {
  readonly body: BotBody;
  motion: PlayerMotionState;
  readonly input: MoveInput = {
    forward: 0,
    right: 0,
    jumpPressed: false,
    jumpHeld: false,
    dashPressed: false,
    slideHeld: false,
    slidePressed: false,
    yaw: 0,
    pitch: 0,
  };
  targetId = 0;
  thinkTimer = 0;
  goalX = 0;
  goalZ = 0;
  hasGoal = false;
  roamTimer = 0;
  stuckTimer = 0;
  detourTimer = 0;
  detourYaw = 0;
  strafeSign = 1;
  strafeTimer = 0;
  slideTimer = 0;
  aimJitter = 0;
  comboStep = 0;
  nextMeleeAt = 0;
  nextWaveAt = 0;
  desiredYaw = 0;
  wantJump = false;
  wantDash = false;

  constructor(body: BotBody) {
    this.body = body;
    this.motion = createInitialMotionState(body.x, body.y, body.z, body.yaw);
    this.desiredYaw = body.yaw;
    this.input.yaw = body.yaw;
  }
}

function wrapPi(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export class BotController {
  private readonly brains = new Map<number, BotBrain>();
  private readonly brainList: BotBrain[] = [];
  private readonly onAttack: (req: BotAttackRequest) => void;
  private readonly random: () => number;
  private readonly maxSubstepS: number;
  private readonly attackReq: BotAttackRequest = {
    botId: 0,
    kind: AttackKind.Slash1,
    charge: 0,
    ox: 0,
    oy: 0,
    oz: 0,
    dx: 0,
    dy: 0,
    dz: -1,
    speed: 0,
  };

  constructor(options: BotControllerOptions) {
    this.onAttack = options.onAttack;
    this.random = options.random ?? Math.random;
    this.maxSubstepS = options.maxSubstepS ?? 0.06;
  }

  get count(): number {
    return this.brainList.length;
  }

  has(id: number): boolean {
    return this.brains.has(id);
  }

  addBot(body: BotBody): void {
    if (this.brains.has(body.id)) return;
    const brain = new BotBrain(body);
    brain.strafeSign = this.random() < 0.5 ? -1 : 1;
    brain.thinkTimer = this.random() * THINK_INTERVAL_S;
    this.brains.set(body.id, brain);
    this.brainList.push(brain);
  }

  removeBot(id: number): void {
    const brain = this.brains.get(id);
    if (!brain) return;
    this.brains.delete(id);
    const idx = this.brainList.indexOf(brain);
    if (idx >= 0) this.brainList.splice(idx, 1);
  }

  /** Teleport/reset a bot (on respawn). Body position must already hold the spawn point. */
  resetBot(id: number): void {
    const brain = this.brains.get(id);
    if (!brain) return;
    const b = brain.body;
    brain.motion = createInitialMotionState(b.x, b.y, b.z, b.yaw);
    brain.desiredYaw = b.yaw;
    brain.input.yaw = b.yaw;
    brain.targetId = 0;
    brain.hasGoal = false;
    brain.stuckTimer = 0;
    brain.detourTimer = 0;
    brain.slideTimer = 0;
  }

  /** Apply a knockback impulse from a hit / explosion. */
  applyImpulse(id: number, kvx: number, kvy: number, kvz: number): void {
    const brain = this.brains.get(id);
    if (!brain) return;
    const m = brain.motion;
    m.vel.x += kvx;
    m.vel.z += kvz;
    if (kvy > 0) {
      m.vel.y = Math.max(m.vel.y, 0) + kvy;
      m.grounded = false;
      m.sliding = false;
    }
  }

  /**
   * Advance all bots by `dtS` seconds.
   * @param actors every actor in the match (used for targeting)
   * @param brokenMask destructible broken flags (collision toggle)
   */
  update(dtS: number, nowMs: number, actors: readonly BotTargetView[], brokenMask: Uint8Array): void {
    if (dtS <= 0) return;
    const steps = Math.max(1, Math.ceil(dtS / this.maxSubstepS - 1e-6));
    const h = dtS / steps;
    for (let i = 0; i < this.brainList.length; i++) {
      const brain = this.brainList[i];
      const body = brain.body;
      if (body.dead) continue;

      brain.thinkTimer -= dtS;
      if (brain.thinkTimer <= 0) {
        brain.thinkTimer = THINK_INTERVAL_S * (0.75 + this.random() * 0.5);
        this.think(brain, nowMs, actors, brokenMask);
      }
      this.steer(brain, dtS);

      const input = brain.input;
      input.jumpPressed = brain.wantJump;
      input.jumpHeld = brain.wantJump;
      input.dashPressed = brain.wantDash;
      input.slidePressed = brain.slideTimer > 0 && !input.slideHeld;
      input.slideHeld = brain.slideTimer > 0;
      brain.wantJump = false;
      brain.wantDash = false;
      if (brain.slideTimer > 0) brain.slideTimer -= dtS;
      if (brain.detourTimer > 0) brain.detourTimer -= dtS;

      const m = brain.motion;
      for (let s = 0; s < steps; s++) {
        stepPlayerPhysics(m, input, h, brokenMask);
        input.jumpPressed = false;
        input.dashPressed = false;
        input.slidePressed = false;
      }

      const horiz = Math.hypot(m.vel.x, m.vel.z);
      if (brain.hasGoal && input.forward > 0.5 && horiz < 2.5 && m.dashTimer <= 0) {
        brain.stuckTimer += dtS;
        if (brain.stuckTimer > 0.45) {
          brain.stuckTimer = 0;
          brain.wantJump = true;
          brain.strafeSign = -brain.strafeSign;
          // Walk sideways around the obstacle for a moment.
          brain.detourYaw = wrapPi(brain.input.yaw + brain.strafeSign * (Math.PI * (0.4 + this.random() * 0.25)));
          brain.detourTimer = 0.7 + this.random() * 0.6;
          brain.roamTimer = 0; // re-pick roam goal afterwards
        }
      } else {
        brain.stuckTimer = 0;
      }

      body.x = m.pos.x;
      body.y = m.pos.y;
      body.z = m.pos.z;
      body.vx = m.vel.x;
      body.vy = m.vel.y;
      body.vz = m.vel.z;
      body.yaw = m.yaw;
      body.pitch = m.pitch;
      body.motionFlags = getMotionFlags(m) & ~FLAG_DEAD;
    }
  }

  private think(brain: BotBrain, nowMs: number, actors: readonly BotTargetView[], brokenMask: Uint8Array): void {
    const body = brain.body;
    const m = brain.motion;
    const rnd = this.random;

    // --- Target selection: nearest living actor, humans weighted as closer.
    let best: BotTargetView | null = null;
    let bestScore = Infinity;
    for (let i = 0; i < actors.length; i++) {
      const a = actors[i];
      if (a.id === body.id || a.dead) continue;
      const dx = a.x - body.x;
      const dy = a.y - body.y;
      const dz = a.z - body.z;
      let score = Math.sqrt(dx * dx + dz * dz) + Math.abs(dy) * 1.5;
      if (!a.isBot) score *= 0.75;
      if (score < 40 && !lineOfSightClear(body.x, body.y + 1.4, body.z, a.x, a.y + 1.0, a.z, brokenMask)) score *= 1.8;
      if (a.id === brain.targetId) score *= 0.85; // stickiness
      if (score < bestScore) {
        bestScore = score;
        best = a;
      }
    }
    if (best && bestScore > 70) best = null;
    brain.targetId = best ? best.id : 0;
    brain.aimJitter = (rnd() - 0.5) * 0.22;

    let dist = Infinity;
    if (best) {
      const dx = best.x - body.x;
      const dz = best.z - body.z;
      const dy = best.y - body.y;
      dist = Math.hypot(dx, dy, dz);
      if (dy > 3.5 && dist > 6) {
        // Target is up on a deck: route via the nearest jump pad.
        const pads = getArenaData().jumpPads;
        let pd = Infinity;
        for (let i = 0; i < pads.length; i++) {
          const d = Math.hypot(pads[i].x - body.x, pads[i].z - body.z);
          if (d < pd) {
            pd = d;
            brain.goalX = pads[i].x;
            brain.goalZ = pads[i].z;
          }
        }
      } else {
        brain.goalX = best.x;
        brain.goalZ = best.z;
      }
      brain.hasGoal = true;
    } else {
      brain.roamTimer -= THINK_INTERVAL_S;
      if (!brain.hasGoal || brain.roamTimer <= 0 || Math.hypot(brain.goalX - body.x, brain.goalZ - body.z) < 3) {
        const p = ROAM_POINTS[Math.floor(rnd() * ROAM_POINTS.length) % ROAM_POINTS.length];
        brain.goalX = p[0] + (rnd() - 0.5) * 4;
        brain.goalZ = p[1] + (rnd() - 0.5) * 4;
        brain.roamTimer = 4 + rnd() * 4;
        brain.hasGoal = true;
      }
    }

    // Never wander off the rooftop edge.
    if (Math.abs(body.x) > EDGE_LIMIT || Math.abs(body.z) > EDGE_LIMIT) {
      brain.goalX = body.x * 0.3;
      brain.goalZ = body.z * 0.3;
    }

    const gdx = brain.goalX - body.x;
    const gdz = brain.goalZ - body.z;
    const goalDist = Math.hypot(gdx, gdz);
    if (brain.detourTimer > 0) brain.desiredYaw = brain.detourYaw;
    else if (goalDist > 0.5) brain.desiredYaw = Math.atan2(-gdx, -gdz);

    // Movement intent
    const close = best !== null && dist < 3.2;
    brain.input.forward = close ? 0.25 : 1;
    brain.strafeTimer -= THINK_INTERVAL_S;
    if (brain.strafeTimer <= 0) {
      brain.strafeTimer = 0.8 + rnd() * 1.4;
      if (rnd() < 0.35) brain.strafeSign = -brain.strafeSign;
    }
    brain.input.right = close || (best !== null && dist < 9) ? brain.strafeSign : 0;

    // Parkour flourishes
    const horiz = Math.hypot(m.vel.x, m.vel.z);
    if (m.grounded && rnd() < 0.08) brain.wantJump = true;
    if (best && best.y - body.y > 1.2 && dist < 8 && m.grounded) brain.wantJump = true;
    if (m.dashCharges >= 2 && goalDist > 12 && rnd() < 0.12) brain.wantDash = true;
    if (m.grounded && horiz > BASE_SPEED * 0.9 && brain.slideTimer <= 0 && rnd() < 0.1) {
      brain.slideTimer = 0.35 + rnd() * 0.3;
    }

    // --- Attacks (only with a clear line of sight)
    if (!best || dist > WAVE_MAX_RANGE) return;
    if (!lineOfSightClear(body.x, body.y + EYE_HEIGHT_STAND, body.z, best.x, best.y + 1.0, best.z, brokenMask)) return;
    const ox = body.x;
    const oy = body.y + EYE_HEIGHT_STAND;
    const oz = body.z;
    const tx = best.x - ox;
    const ty = best.y + PLAYER_HEIGHT * 0.5 - oy;
    const tz = best.z - oz;
    const tLen = Math.hypot(tx, ty, tz) || 1;
    // Aim with a little human-like error
    const yawErr = brain.aimJitter;
    const cosE = Math.cos(yawErr);
    const sinE = Math.sin(yawErr);
    const ax = (tx * cosE - tz * sinE) / tLen;
    const az = (tx * sinE + tz * cosE) / tLen;
    const ay = ty / tLen;
    const speed = horiz;
    const req = this.attackReq;

    if (dist < MELEE_RANGE && nowMs >= brain.nextMeleeAt) {
      const kind = brain.comboStep % 2 === 0 ? AttackKind.Slash1 : AttackKind.Slash2;
      brain.comboStep++;
      brain.nextMeleeAt = nowMs + ATTACK_SPECS[kind].cooldownMs + 260 + rnd() * 420;
      req.botId = body.id;
      req.kind = kind;
      req.charge = 0;
      req.ox = ox;
      req.oy = oy;
      req.oz = oz;
      req.dx = ax;
      req.dy = ay;
      req.dz = az;
      req.speed = speed;
      this.onAttack(req);
    } else if (
      dist >= WAVE_MIN_RANGE &&
      dist <= WAVE_MAX_RANGE &&
      Math.abs(best.y - body.y) < 4 &&
      nowMs >= brain.nextWaveAt &&
      rnd() < 0.35
    ) {
      brain.nextWaveAt = nowMs + 1700 + rnd() * 1800;
      req.botId = body.id;
      req.kind = AttackKind.FlashWave;
      req.charge = 0.2 + rnd() * 0.6;
      req.ox = ox;
      req.oy = oy;
      req.oz = oz;
      req.dx = ax;
      req.dy = ay;
      req.dz = az;
      req.speed = speed;
      this.onAttack(req);
    }
  }

  private steer(brain: BotBrain, dtS: number): void {
    const diff = wrapPi(brain.desiredYaw - brain.input.yaw);
    const maxTurn = TURN_RATE * dtS;
    const turn = diff > maxTurn ? maxTurn : diff < -maxTurn ? -maxTurn : diff;
    brain.input.yaw = wrapPi(brain.input.yaw + turn);
    brain.input.pitch = 0;
  }
}
