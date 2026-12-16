import { describe, expect, it } from 'vitest';
import { getArenaData } from '../shared/arena.js';
import {
  BASE_SPEED,
  DASH_CHARGES,
  DASH_RECHARGE_S,
  DASH_SPEED,
  FLAG_DASHING,
  FLAG_GROUNDED,
  FLAG_SLIDING,
  FLAG_WALLRUN_L,
  GRAVITY,
  JUMP_SPEED,
  MAX_HARD_SPEED,
  PHYSICS_FIXED_DT,
  SLAM_VY,
  UPPERCUT_VY,
  VOID_FALL_Y,
  VOID_OUT_OF_BOUNDS_XZ,
  WALLKICK_UP,
  WALLRUN_GRAVITY_SCALE,
} from '../shared/constants.js';
import {
  createInitialMotionState,
  getMotionFlags,
  stepPlayerPhysics,
  type MoveInput,
  type PhysicsStepEvents,
  type PlayerMotionState,
} from '../shared/physics.js';

const DT = PHYSICS_FIXED_DT;
const YAW_PLUS_X = -Math.PI / 2; // forward = (-sin yaw, -cos yaw) = (+1, 0)
const YAW_MINUS_Z = 0; // forward = (0, -1)

/**
 * Open test corridor along z = -44 (x in [6, 27]): floor at y=0, no geometry
 * within reach, and no deck overhead for x < 28.
 */
const LANE_Z = -44;

function input(overrides: Partial<MoveInput> = {}): MoveInput {
  return {
    forward: 0,
    right: 0,
    jumpPressed: false,
    jumpHeld: false,
    dashPressed: false,
    slideHeld: false,
    slidePressed: false,
    yaw: YAW_PLUS_X,
    pitch: 0,
    ...overrides,
  };
}

function horiz(s: PlayerMotionState): number {
  return Math.hypot(s.vel.x, s.vel.z);
}

function run(s: PlayerMotionState, inp: MoveInput, seconds: number, onStep?: (e: PhysicsStepEvents) => void): PhysicsStepEvents[] {
  const steps = Math.round(seconds / DT);
  const evs: PhysicsStepEvents[] = [];
  for (let i = 0; i < steps; i++) {
    const e = stepPlayerPhysics(s, inp, DT);
    evs.push(e);
    onStep?.(e);
  }
  return evs;
}

/** Player standing on the open lane floor (stopped on a frame where `grounded` is true). */
function grounded(x = 8): PlayerMotionState {
  const s = createInitialMotionState(x, 0.05, LANE_Z, YAW_PLUS_X);
  for (let i = 0; i < 60 && !s.grounded; i++) stepPlayerPhysics(s, input(), DT);
  expect(s.grounded).toBe(true);
  return s;
}

/** "On the ground" tolerant of the known per-frame grounded flicker (see KNOWN BUG test). */
function onGround(s: PlayerMotionState): boolean {
  return s.grounded || s.coyoteTimer > 0;
}

describe('physics: basics', () => {
  it('settles on the floor and walks at BASE_SPEED', () => {
    const s = grounded();
    expect(s.pos.y).toBeCloseTo(0, 5);
    run(s, input({ forward: 1 }), 0.6);
    expect(horiz(s)).toBeGreaterThan(BASE_SPEED * 0.97);
    expect(horiz(s)).toBeLessThanOrEqual(BASE_SPEED + 1e-6);
    expect(s.vel.x).toBeGreaterThan(0);
    expect(onGround(s)).toBe(true);
    expect(Math.abs(s.pos.y)).toBeLessThan(0.01);
  });

  it('reports FLAG_GROUNDED from motion state', () => {
    const s = grounded();
    expect(getMotionFlags(s) & FLAG_GROUNDED).toBe(FLAG_GROUNDED);
  });

  it('grounded is stable and ground friction stops a released player', () => {
    const s = grounded();
    let flips = 0;
    let prev = s.grounded;
    s.vel.x = 20;
    run(s, input(), 1, () => {
      if (s.grounded !== prev) flips++;
      prev = s.grounded;
    });
    expect(flips).toBe(0);
    expect(horiz(s)).toBeLessThan(1);
  });

  it('jumps with JUMP_SPEED and lands again', () => {
    const s = grounded();
    const e = stepPlayerPhysics(s, input({ jumpPressed: true, jumpHeld: true }), DT);
    expect(e.jumped).toBe(true);
    expect(s.vel.y).toBeCloseTo(JUMP_SPEED - GRAVITY * DT, 5);
    let landed = false;
    run(s, input(), 1.2, (ev) => (landed ||= ev.landed));
    expect(landed).toBe(true);
    expect(onGround(s)).toBe(true);
  });
});

describe('physics: dash', () => {
  it('bursts to DASH_SPEED, consumes a charge and flags dashing', () => {
    const s = grounded();
    const e = stepPlayerPhysics(s, input({ dashPressed: true }), DT);
    expect(e.dashed).toBe(true);
    expect(s.dashCharges).toBe(DASH_CHARGES - 1);
    expect(horiz(s)).toBeCloseTo(DASH_SPEED, 3);
    expect(s.vel.x).toBeGreaterThan(0);
    expect(getMotionFlags(s) & FLAG_DASHING).toBe(FLAG_DASHING);
  });

  it('has exactly 3 charges, then recharges one per DASH_RECHARGE_S', () => {
    const s = grounded();
    let dashes = 0;
    for (let i = 0; i < 4; i++) {
      const e = stepPlayerPhysics(s, input({ dashPressed: true }), DT);
      if (e.dashed) dashes++;
      run(s, input(), 0.18); // let the dash window expire
    }
    expect(dashes).toBe(3);
    expect(s.dashCharges).toBe(0);

    run(s, input(), DASH_RECHARGE_S - 4 * 0.18 - 0.05);
    expect(s.dashCharges).toBeLessThanOrEqual(1);
    run(s, input(), DASH_RECHARGE_S + 0.1);
    expect(s.dashCharges).toBeGreaterThanOrEqual(1);
    run(s, input(), DASH_RECHARGE_S * 3);
    expect(s.dashCharges).toBe(DASH_CHARGES);
  });
});

describe('physics: momentum combos', () => {
  /** Dash, then hold slide until the dash->slide combo fires (touch-down inside the post-dash window). */
  function dashIntoSlide(s: PlayerMotionState): PhysicsStepEvents | null {
    stepPlayerPhysics(s, input({ dashPressed: true }), DT);
    for (let i = 0; i < 48; i++) {
      const e = stepPlayerPhysics(s, input({ slideHeld: true, slidePressed: i === 0 }), DT);
      if (e.dashSlide) return e;
    }
    return null;
  }

  it('Dash -> Slide boosts beyond a plain dash (dashSlide)', () => {
    const plain = grounded();
    stepPlayerPhysics(plain, input({ dashPressed: true }), DT);
    const dashOnly = horiz(plain);
    expect(dashOnly).toBeCloseTo(DASH_SPEED, 3);

    const s = grounded();
    const e = dashIntoSlide(s);
    expect(e?.dashSlide).toBe(true);
    expect(s.sliding).toBe(true);
    expect(horiz(s)).toBeGreaterThan(dashOnly * 1.15);
    expect(horiz(s)).toBeLessThanOrEqual(MAX_HARD_SPEED);
    expect(getMotionFlags(s) & FLAG_SLIDING).toBe(FLAG_SLIDING);
  });

  it('Slide -> Jump (slideHop) preserves inertia instead of clamping to BASE_SPEED', () => {
    const s = grounded();
    expect(dashIntoSlide(s)?.dashSlide).toBe(true);
    // Press jump on the step right after a grounded frame while slide is held.
    for (let i = 0; i < 10 && !s.grounded; i++) stepPlayerPhysics(s, input({ slideHeld: true }), DT);
    expect(s.grounded).toBe(true);
    const before = horiz(s);
    expect(before).toBeGreaterThan(BASE_SPEED * 2);
    const e = stepPlayerPhysics(s, input({ jumpPressed: true, jumpHeld: true, slideHeld: true }), DT);
    expect(e.slideHop).toBe(true);
    expect(s.grounded).toBe(false);
    expect(s.vel.y).toBeGreaterThan(JUMP_SPEED * 0.9);
    expect(horiz(s)).toBeGreaterThan(before);
    // Airborne for a few frames: no friction / no clamp back to run speed.
    run(s, input({ forward: 1 }), 0.25);
    expect(s.grounded).toBe(false);
    expect(s.pos.y).toBeGreaterThan(0.5);
    expect(horiz(s)).toBeGreaterThan(BASE_SPEED * 2);
  });

  it('air-strafe curves the trajectory without braking horizontal speed', () => {
    const s = createInitialMotionState(0, 40, 0, YAW_PLUS_X);
    s.vel.x = 20;
    const startSpeed = horiz(s);
    const startHeading = Math.atan2(s.vel.z, s.vel.x);
    let yaw = YAW_PLUS_X;
    for (let i = 0; i < 60; i++) {
      yaw -= 0.012; // turn right with the mouse while holding strafe-right
      stepPlayerPhysics(s, input({ right: 1, yaw }), DT);
      expect(horiz(s)).toBeGreaterThanOrEqual(startSpeed - 1e-6);
    }
    const heading = Math.atan2(s.vel.z, s.vel.x);
    expect(Math.abs(heading - startHeading)).toBeGreaterThan(0.25);
    expect(horiz(s)).toBeGreaterThan(startSpeed);
  });
});

describe('physics: wallrun & wall-kick', () => {
  // Inner billboard x in [-21.5, -20.1], y in [1, 8.5], z in [-28, -12]
  function wallrunner(): PlayerMotionState {
    const s = createInitialMotionState(-19.4, 3, -14, YAW_MINUS_Z);
    s.vel.z = -16;
    s.vel.y = 0.5;
    return s;
  }

  it('attaches to a wall with reduced gravity', () => {
    const s = wallrunner();
    const e = stepPlayerPhysics(s, input({ forward: 1, yaw: YAW_MINUS_Z }), DT);
    expect(e.wallrunStart).toBe(true);
    expect(s.wallrunSide).toBe(-1); // wall on the left
    expect(getMotionFlags(s) & FLAG_WALLRUN_L).toBe(FLAG_WALLRUN_L);

    const vy0 = s.vel.y;
    run(s, input({ forward: 1, yaw: YAW_MINUS_Z }), 0.25);
    expect(s.wallrunSide).toBe(-1);
    const drop = vy0 - s.vel.y;
    expect(drop).toBeLessThan(GRAVITY * 0.25 * 0.5);
    expect(drop).toBeCloseTo(GRAVITY * WALLRUN_GRAVITY_SCALE * 0.25, 0);
    expect(horiz(s)).toBeGreaterThanOrEqual(BASE_SPEED);
  });

  it('wall-kick launches up and away from the wall', () => {
    const s = wallrunner();
    run(s, input({ forward: 1, yaw: YAW_MINUS_Z }), 0.1);
    expect(s.wallrunSide).not.toBe(0);
    const speedBefore = horiz(s);
    const e = stepPlayerPhysics(s, input({ forward: 1, yaw: YAW_MINUS_Z, jumpPressed: true, jumpHeld: true }), DT);
    expect(e.wallKick).toBe(true);
    expect(s.wallrunSide).toBe(0);
    expect(s.vel.y).toBeCloseTo(WALLKICK_UP - GRAVITY * DT, 3);
    expect(s.vel.x).toBeGreaterThan(2); // pushed off the wall (normal +X)
    expect(horiz(s)).toBeGreaterThan(speedBefore);
  });
});

describe('physics: aerial specials', () => {
  it('uppercut launches vertically while preserving horizontal speed', () => {
    const s = grounded();
    s.vel.x = 20;
    const e = stepPlayerPhysics(s, input({ uppercutTriggered: true }), DT);
    expect(e).toBeDefined();
    expect(s.grounded).toBe(false);
    expect(s.vel.y).toBeCloseTo(UPPERCUT_VY - GRAVITY * DT, 3);
    expect(horiz(s)).toBeCloseTo(20, 3);
  });

  it('FlashSlam dives, lands with impact speed and can slam-bounce', () => {
    const s = createInitialMotionState(12, 8, LANE_Z, YAW_PLUS_X);
    stepPlayerPhysics(s, input({ slamTriggered: true }), DT);
    expect(s.slamming).toBe(true);
    expect(s.vel.y).toBeLessThanOrEqual(SLAM_VY);

    let landedEvent: PhysicsStepEvents | null = null;
    for (let i = 0; i < 240 && !landedEvent; i++) {
      const e = stepPlayerPhysics(s, input(), DT);
      if (e.slamLanded) landedEvent = e;
    }
    expect(landedEvent).not.toBeNull();
    expect(landedEvent!.slamImpactSpeed).toBeGreaterThanOrEqual(Math.abs(SLAM_VY));
    expect(s.slamming).toBe(false);
    expect(s.slamBounceTimer).toBeGreaterThan(0);

    const bounce = stepPlayerPhysics(s, input({ forward: 1, jumpPressed: true, jumpHeld: true }), DT);
    expect(bounce.slamBounce).toBe(true);
    expect(s.vel.y).toBeGreaterThan(JUMP_SPEED);
    expect(horiz(s)).toBeGreaterThanOrEqual(BASE_SPEED * 1.85 - 1e-6);
  });

  it('slam-bounce window expires', () => {
    const s = createInitialMotionState(12, 4, LANE_Z, YAW_PLUS_X);
    stepPlayerPhysics(s, input({ slamTriggered: true }), DT);
    for (let i = 0; i < 240 && s.slamBounceTimer <= 0; i++) stepPlayerPhysics(s, input(), DT);
    run(s, input(), 0.3);
    const e = stepPlayerPhysics(s, input({ jumpPressed: true, jumpHeld: true }), DT);
    expect(e.slamBounce).toBe(false);
    expect(e.jumped).toBe(true);
  });
});

describe('physics: arena interactions', () => {
  it('jump pads launch upward with a forward boost and refund a dash', () => {
    const pad = getArenaData().jumpPads.find((p) => p.x === -14 && p.z === -14)!;
    const s = createInitialMotionState(pad.x, 0.02, pad.z, YAW_PLUS_X);
    s.dashCharges = 1;
    let fired: PhysicsStepEvents | null = null;
    for (let i = 0; i < 10 && !fired; i++) {
      const e = stepPlayerPhysics(s, input(), DT);
      if (e.jumpPad) fired = e;
    }
    expect(fired).not.toBeNull();
    expect(s.vel.y).toBeCloseTo(pad.boostY, 3);
    expect(horiz(s)).toBeGreaterThanOrEqual(BASE_SPEED * 1.45 - 1e-6);
    expect(s.dashCharges).toBe(2);
    expect(s.grounded).toBe(false);
  });

  it('detects falling into the void', () => {
    const s = createInitialMotionState(0, VOID_FALL_Y + 0.05, 80, 0);
    s.vel.y = -10;
    const e = stepPlayerPhysics(s, input(), DT);
    expect(e.fellInVoid).toBe(true);
  });

  it('off-map players fall (no floor beyond the rooftop)', () => {
    const s = createInitialMotionState(0, 2, 75, 0);
    let fell = false;
    run(s, input(), 3, (e) => (fell ||= e.fellInVoid));
    expect(fell).toBe(true);
  });

  it('never exceeds MAX_HARD_SPEED even when chaining everything', () => {
    const s = grounded(6);
    for (let i = 0; i < 6; i++) {
      stepPlayerPhysics(s, input({ dashPressed: true, forward: 1 }), DT);
      stepPlayerPhysics(s, input({ slideHeld: true, slidePressed: true, forward: 1 }), DT);
      stepPlayerPhysics(s, input({ jumpPressed: true, jumpHeld: true, slideHeld: true, forward: 1 }), DT);
      expect(horiz(s)).toBeLessThanOrEqual(MAX_HARD_SPEED + 1e-9);
    }
  });

  it('dead players do not move', () => {
    const s = createInitialMotionState(0, 5, 0, 0);
    s.dead = true;
    stepPlayerPhysics(s, input({ forward: 1 }), DT);
    expect(s.pos).toEqual({ x: 0, y: 5, z: 0 });
  });

  it('scales walk speed, dash speed, and dash charges via killstreak multipliers', () => {
    const s = grounded();
    for (let i = 0; i < Math.round(0.6 / DT); i++) {
      stepPlayerPhysics(s, input({ forward: 1 }), DT, undefined, 1.32, 5);
    }
    expect(horiz(s)).toBeGreaterThan(BASE_SPEED * 1.28);

    // Recharges up to maxDashes = 5
    for (let i = 0; i < Math.round((DASH_RECHARGE_S * 2 + 0.1) / DT); i++) {
      stepPlayerPhysics(s, input(), DT, undefined, 1.32, 5);
    }
    expect(s.dashCharges).toBe(5);
  });

  it('triggers Geometry Dash air orbs (jump, dash, boost) and refunds a dash charge', () => {
    const arena = getArenaData();
    const jumpOrb = arena.airOrbs.find((o) => o.kind === 'jump')!;
    const dashOrb = arena.airOrbs.find((o) => o.kind === 'dash')!;
    const boostOrb = arena.airOrbs.find((o) => o.kind === 'boost')!;

    // Jump orb triggers on jumpPressed while airborne
    const s1 = createInitialMotionState(jumpOrb.x, jumpOrb.y - 0.9, jumpOrb.z, 0);
    s1.dashCharges = 1;
    const e1 = stepPlayerPhysics(s1, input({ jumpPressed: true }), DT);
    expect(e1.airOrbTriggered).toBe('jump');
    expect(s1.vel.y).toBeCloseTo(15.8, 2);
    expect(s1.dashCharges).toBe(2);

    // Dash orb rockets along 3D look direction
    const s2 = createInitialMotionState(dashOrb.x, dashOrb.y - 0.9, dashOrb.z, 0);
    s2.dashCharges = 0;
    const e2 = stepPlayerPhysics(s2, input({ dashPressed: true, yaw: YAW_PLUS_X, pitch: 0.4 }), DT);
    expect(e2.airOrbTriggered).toBe('dash');
    expect(s2.vel.x).toBeGreaterThan(25);
    expect(s2.vel.y).toBeGreaterThan(6);
    expect(s2.dashCharges).toBe(1);

    // Boost orb auto-triggers when flying near center
    const s3 = createInitialMotionState(boostOrb.x, boostOrb.y - 0.9, boostOrb.z, 0);
    const e3 = stepPlayerPhysics(s3, input(), DT);
    expect(e3.airOrbTriggered).toBe('boost');
    expect(s3.vel.y).toBeCloseTo(19.5, 2);
  });

  it('triggers fellInVoid immediately when far out of horizontal bounds while keeping outer catwalks safe', () => {
    const oob = createInitialMotionState(VOID_OUT_OF_BOUNDS_XZ + 2, 5, 0, 0);
    const eOob = stepPlayerPhysics(oob, input(), DT);
    expect(eOob.fellInVoid).toBe(true);

    const catwalk = createInitialMotionState(60, -2.2, 0, 0);
    const eCatwalk = stepPlayerPhysics(catwalk, input(), DT);
    expect(eCatwalk.fellInVoid).toBe(false);
  });
});
