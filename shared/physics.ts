import { type AirOrbKind, checkAirOrbs, checkJumpPads, resolvePlayerCollisions } from './arena.js';
import {
  AIR_STRAFE_ACCEL,
  AIR_STRAFE_WISH_CAP,
  BASE_SPEED,
  BHOP_GRACE_S,
  DASH_BONUS,
  DASH_CHARGES,
  DASH_DURATION_S,
  DASH_RECHARGE_S,
  DASH_SPEED,
  FLAG_DASHING,
  FLAG_DEAD,
  FLAG_GROUNDED,
  FLAG_SLAMMING,
  FLAG_SLIDING,
  FLAG_WALLRUN_L,
  FLAG_WALLRUN_R,
  GRAVITY,
  GROUND_ACCEL,
  GROUND_FRICTION,
  JUMP_SPEED,
  MAX_HARD_SPEED,
  PLAYER_HEIGHT,
  PLAYER_RADIUS,
  SLAM_BOUNCE_BONUS,
  SLAM_BOUNCE_WINDOW,
  SLAM_VY,
  SLIDE_BOOST,
  SLIDE_FRICTION,
  SLIDE_HEIGHT,
  SLIDE_MIN_SPEED,
  SLIDE_SLOPE_ACCEL,
  UPPERCUT_VY,
  VOID_FALL_Y,
  VOID_OUT_OF_BOUNDS_XZ,
  WALLKICK_FWD_MULT,
  WALLKICK_OUT,
  WALLKICK_UP,
  WALLRUN_GRAVITY_SCALE,
  WALLRUN_MIN_SPEED,
  WALLRUN_SPEED_GAIN,
} from './constants.js';

export interface PlayerMotionState {
  pos: { x: number; y: number; z: number };
  vel: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  grounded: boolean;
  sliding: boolean;
  wallrunSide: -1 | 0 | 1;
  wallNormalX: number;
  wallNormalZ: number;
  dashCharges: number;
  dashRechargeTimer: number;
  dashTimer: number;
  postDashTimer: number;
  dashDirX: number;
  dashDirZ: number;
  coyoteTimer: number;
  wallCoyoteTimer: number;
  jumpBufferTimer: number;
  bhopGraceTimer: number;
  wallKickCooldown: number;
  slideBoostCooldown: number;
  jumpPadCooldown: number;
  slamming: boolean;
  slamPeakSpeed: number;
  slamBounceTimer: number;
  airOrbCooldown: number;
  lastAirOrbId: number;
  dead: boolean;
}

export interface MoveInput {
  forward: number; // -1..1 (W=+1, S=-1)
  right: number; // -1..1 (D=+1, A=-1)
  jumpPressed: boolean;
  jumpHeld: boolean;
  dashPressed: boolean;
  slideHeld: boolean;
  slidePressed: boolean;
  yaw: number;
  pitch: number;
  uppercutTriggered?: boolean;
  slamTriggered?: boolean;
}

export interface PhysicsStepEvents {
  dashed: boolean;
  dashSlide: boolean;
  slideHop: boolean;
  wallKick: boolean;
  wallrunStart: boolean;
  jumpPad: boolean;
  slamLanded: boolean;
  slamImpactSpeed: number;
  slamBounce: boolean;
  landed: boolean;
  jumped: boolean;
  fellInVoid: boolean;
  airOrbTriggered: AirOrbKind | null;
  nearAirOrb: AirOrbKind | null;
}

export function createInitialMotionState(x = 0, y = 2, z = 0, yaw = 0): PlayerMotionState {
  return {
    pos: { x, y, z },
    vel: { x: 0, y: 0, z: 0 },
    yaw,
    pitch: 0,
    grounded: false,
    sliding: false,
    wallrunSide: 0,
    wallNormalX: 0,
    wallNormalZ: 0,
    dashCharges: DASH_CHARGES,
    dashRechargeTimer: 0,
    dashTimer: 0,
    postDashTimer: 0,
    dashDirX: 0,
    dashDirZ: -1,
    coyoteTimer: 0,
    wallCoyoteTimer: 0,
    jumpBufferTimer: 0,
    bhopGraceTimer: 0,
    wallKickCooldown: 0,
    slideBoostCooldown: 0,
    jumpPadCooldown: 0,
    slamming: false,
    slamPeakSpeed: 0,
    slamBounceTimer: 0,
    airOrbCooldown: 0,
    lastAirOrbId: -1,
    dead: false,
  };
}

export function getMotionFlags(state: PlayerMotionState): number {
  let flags = 0;
  if (state.grounded) flags |= FLAG_GROUNDED;
  if (state.sliding) flags |= FLAG_SLIDING;
  if (state.wallrunSide === -1) flags |= FLAG_WALLRUN_L;
  if (state.wallrunSide === 1) flags |= FLAG_WALLRUN_R;
  if (state.dashTimer > 0) flags |= FLAG_DASHING;
  if (state.dead) flags |= FLAG_DEAD;
  if (state.slamming) flags |= FLAG_SLAMMING;
  return flags;
}

function clampHorizSpeed(vel: { x: number; y: number; z: number }, maxSpeed: number): void {
  const s = Math.hypot(vel.x, vel.z);
  if (s > maxSpeed && s > 0) {
    const k = maxSpeed / s;
    vel.x *= k;
    vel.z *= k;
  }
}

export function stepPlayerPhysics(
  state: PlayerMotionState,
  input: MoveInput,
  dt: number,
  brokenMask?: Uint8Array | readonly boolean[],
  speedMult = 1.0,
  maxDashes = DASH_CHARGES
): PhysicsStepEvents {
  const effMult = Math.max(0.5, speedMult);
  const effBaseSpeed = BASE_SPEED * effMult;
  const effDashSpeed = DASH_SPEED * effMult;
  const effHardSpeed = MAX_HARD_SPEED * effMult;
  const effMaxDashes = Math.max(1, maxDashes);

  const events: PhysicsStepEvents = {
    dashed: false,
    dashSlide: false,
    slideHop: false,
    wallKick: false,
    wallrunStart: false,
    jumpPad: false,
    slamLanded: false,
    slamImpactSpeed: 0,
    slamBounce: false,
    landed: false,
    jumped: false,
    fellInVoid: false,
    airOrbTriggered: null,
    nearAirOrb: null,
  };

  if (state.dead || dt <= 0) return events;

  state.yaw = input.yaw;
  state.pitch = input.pitch;

  // Recharge dash charges smoothly
  if (state.dashCharges < effMaxDashes) {
    state.dashRechargeTimer += dt;
    if (state.dashRechargeTimer >= DASH_RECHARGE_S) {
      state.dashRechargeTimer -= DASH_RECHARGE_S;
      state.dashCharges++;
      if (state.dashCharges >= effMaxDashes) {
        state.dashRechargeTimer = 0;
      }
    }
  } else {
    state.dashRechargeTimer = 0;
  }

  // Decrement timers
  if (state.dashTimer > 0) {
    state.dashTimer = Math.max(0, state.dashTimer - dt);
    if (state.dashTimer === 0) {
      state.postDashTimer = 0.16;
    }
  }
  if (state.postDashTimer > 0) state.postDashTimer = Math.max(0, state.postDashTimer - dt);
  if (state.coyoteTimer > 0) state.coyoteTimer = Math.max(0, state.coyoteTimer - dt);
  if (state.wallCoyoteTimer > 0) state.wallCoyoteTimer = Math.max(0, state.wallCoyoteTimer - dt);
  if (state.jumpBufferTimer > 0) state.jumpBufferTimer = Math.max(0, state.jumpBufferTimer - dt);
  if (state.bhopGraceTimer > 0) state.bhopGraceTimer = Math.max(0, state.bhopGraceTimer - dt);
  if (state.wallKickCooldown > 0) state.wallKickCooldown = Math.max(0, state.wallKickCooldown - dt);
  if (state.slideBoostCooldown > 0) state.slideBoostCooldown = Math.max(0, state.slideBoostCooldown - dt);
  if (state.jumpPadCooldown > 0) state.jumpPadCooldown = Math.max(0, state.jumpPadCooldown - dt);
  if (state.slamBounceTimer > 0) state.slamBounceTimer = Math.max(0, state.slamBounceTimer - dt);
  if (state.airOrbCooldown > 0) {
    state.airOrbCooldown = Math.max(0, state.airOrbCooldown - dt);
    if (state.airOrbCooldown === 0) state.lastAirOrbId = -1;
  }

  if (input.jumpPressed) {
    state.jumpBufferTimer = 0.14;
  }

  // Forward & right vectors (yaw=0 looks toward -Z)
  const sinY = Math.sin(state.yaw);
  const cosY = Math.cos(state.yaw);
  const fwdX = -sinY;
  const fwdZ = -cosY;
  const rightX = cosY;
  const rightZ = -sinY;

  // Normalized horizontal wish vector
  let wishX = fwdX * input.forward + rightX * input.right;
  let wishZ = fwdZ * input.forward + rightZ * input.right;
  const wishLen = Math.hypot(wishX, wishZ);
  if (wishLen > 1e-4) {
    wishX /= wishLen;
    wishZ /= wishLen;
  } else {
    wishX = 0;
    wishZ = 0;
  }

  // Uppercut vertical launch (preserves horizontal momentum!)
  if (input.uppercutTriggered) {
    state.vel.y = Math.max(state.vel.y, UPPERCUT_VY);
    state.grounded = false;
    state.sliding = false;
    state.slamming = false;
    state.wallrunSide = 0;
  }

  // Meteor Slam dive when airborne
  if (input.slamTriggered && !state.grounded) {
    state.slamming = true;
    state.sliding = false;
    state.wallrunSide = 0;
    state.dashTimer = 0;
    state.vel.y = Math.min(state.vel.y, SLAM_VY);
    state.slamPeakSpeed = Math.max(state.slamPeakSpeed, Math.abs(state.vel.y));
  }

  // Dash initiation
  if (input.dashPressed && state.dashCharges > 0 && state.dashTimer <= 0) {
    state.dashCharges--;
    state.slamming = false;
    const dx = wishLen > 1e-4 ? wishX : fwdX;
    const dz = wishLen > 1e-4 ? wishZ : fwdZ;
    const horiz = Math.hypot(state.vel.x, state.vel.z);
    const burst = Math.min(effHardSpeed, Math.max(effDashSpeed, horiz + DASH_BONUS * effMult));
    state.vel.x = dx * burst;
    state.vel.z = dz * burst;
    if (!state.grounded && state.vel.y < 1.5) {
      state.vel.y = 1.5;
    }
    state.dashTimer = DASH_DURATION_S;
    state.postDashTimer = 0;
    state.dashDirX = dx;
    state.dashDirZ = dz;
    events.dashed = true;
  }

  // Slide transitions & Dash-Slide combo
  const wantsSlide = input.slideHeld && state.grounded && !state.slamming;
  if (wantsSlide && !state.sliding) {
    state.sliding = true;
    const horiz = Math.hypot(state.vel.x, state.vel.z);
    if (state.dashTimer > 0 || state.postDashTimer > 0) {
      // DASH -> SLIDE combo! Carry and boost dash inertia!
      const boosted = Math.min(effHardSpeed, Math.max(effDashSpeed * 1.05, horiz * SLIDE_BOOST));
      const len = horiz > 1e-4 ? horiz : 1;
      const dirX = horiz > 1e-4 ? state.vel.x / len : state.dashDirX;
      const dirZ = horiz > 1e-4 ? state.vel.z / len : state.dashDirZ;
      state.vel.x = dirX * boosted;
      state.vel.z = dirZ * boosted;
      state.dashTimer = 0;
      state.postDashTimer = 0;
      events.dashSlide = true;
    } else if (state.slamBounceTimer > 0) {
      // SLAM-BOUNCE via Slide!
      const dirX = wishLen > 1e-4 ? wishX : fwdX;
      const dirZ = wishLen > 1e-4 ? wishZ : fwdZ;
      const bounceSpeed = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.9, horiz + SLAM_BOUNCE_BONUS));
      state.vel.x = dirX * bounceSpeed;
      state.vel.z = dirZ * bounceSpeed;
      state.vel.y = JUMP_SPEED * 0.9;
      state.grounded = false;
      state.slamBounceTimer = 0;
      events.slamBounce = true;
    } else if (horiz >= SLIDE_MIN_SPEED && state.slideBoostCooldown <= 0) {
      const boosted = Math.min(effHardSpeed, horiz * 1.12);
      const k = boosted / horiz;
      state.vel.x *= k;
      state.vel.z *= k;
      state.slideBoostCooldown = 0.55;
    }
  } else if (!input.slideHeld || !state.grounded) {
    state.sliding = false;
  }

  // Jump / Slide-Hop / Wall-Kick / Slam-Bounce
  if (state.jumpBufferTimer > 0) {
    if (state.slamBounceTimer > 0) {
      const horiz = Math.hypot(state.vel.x, state.vel.z);
      const dirX = wishLen > 1e-4 ? wishX : fwdX;
      const dirZ = wishLen > 1e-4 ? wishZ : fwdZ;
      const bounceSpeed = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.85, horiz + SLAM_BOUNCE_BONUS));
      state.vel.x = dirX * bounceSpeed;
      state.vel.z = dirZ * bounceSpeed;
      state.vel.y = JUMP_SPEED * 1.18;
      state.grounded = false;
      state.sliding = false;
      state.coyoteTimer = 0;
      state.jumpBufferTimer = 0;
      state.slamBounceTimer = 0;
      events.slamBounce = true;
      events.jumped = true;
    } else if (state.grounded || state.coyoteTimer > 0) {
      const wasSliding = state.sliding;
      state.vel.y = JUMP_SPEED;
      state.grounded = false;
      state.coyoteTimer = 0;
      state.jumpBufferTimer = 0;
      if (wasSliding) {
        // SLIDE-HOP! Preserves full slide velocity + slight forward kick
        const horiz = Math.hypot(state.vel.x, state.vel.z);
        if (horiz > 2) {
          const next = Math.min(effHardSpeed, horiz + 1.8);
          const k = next / horiz;
          state.vel.x *= k;
          state.vel.z *= k;
        }
        state.sliding = false;
        events.slideHop = true;
      } else {
        events.jumped = true;
      }
    } else if (state.wallrunSide !== 0 || state.wallCoyoteTimer > 0) {
      // WALL-KICK!
      const horiz = Math.hypot(state.vel.x, state.vel.z);
      const boostedFwd = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.25, horiz * WALLKICK_FWD_MULT));
      // Blend look forward with tangent so player launches where aiming away from wall
      let dirX = fwdX * 0.7 + state.wallNormalX * 0.45;
      let dirZ = fwdZ * 0.7 + state.wallNormalZ * 0.45;
      const dLen = Math.hypot(dirX, dirZ) || 1;
      dirX /= dLen;
      dirZ /= dLen;
      state.vel.x = dirX * boostedFwd + state.wallNormalX * (WALLKICK_OUT * 0.35);
      state.vel.z = dirZ * boostedFwd + state.wallNormalZ * (WALLKICK_OUT * 0.35);
      state.vel.y = WALLKICK_UP;
      state.wallrunSide = 0;
      state.wallCoyoteTimer = 0;
      state.jumpBufferTimer = 0;
      state.wallKickCooldown = 0.22;
      events.wallKick = true;
      events.jumped = true;
    }
  }

  // Horizontal velocity integration
  if (state.dashTimer <= 0) {
    if (state.grounded) {
      // Friction (skip during bhop grace so bunnyhopping never loses momentum!)
      if (state.bhopGraceTimer <= 0) {
        const speed = Math.hypot(state.vel.x, state.vel.z);
        if (speed > 0.001) {
          const friction = state.sliding ? SLIDE_FRICTION : GROUND_FRICTION;
          const drop = speed * friction * dt;
          const newSpeed = Math.max(0, speed - drop);
          const scale = newSpeed / speed;
          state.vel.x *= scale;
          state.vel.z *= scale;
        }
      }

      if (state.sliding) {
        // Gentle steering while sliding
        if (wishLen > 1e-4) {
          state.vel.x += wishX * 14 * dt;
          state.vel.z += wishZ * 14 * dt;
        }
      } else if (wishLen > 1e-4) {
        // Standard crisp ground accel without clamping excess momentum down abruptly
        const proj = state.vel.x * wishX + state.vel.z * wishZ;
        const add = effBaseSpeed - proj;
        if (add > 0) {
          const accel = Math.min(add, GROUND_ACCEL * effMult * dt);
          state.vel.x += wishX * accel;
          state.vel.z += wishZ * accel;
        }
      }
    } else if (state.wallrunSide !== 0) {
      // Maintain & gently build momentum along wall
      const tx = -state.wallNormalZ;
      const tz = state.wallNormalX;
      const dotT = state.vel.x * tx + state.vel.z * tz;
      const signT = dotT >= 0 ? 1 : -1;
      const tangX = tx * signT;
      const tangZ = tz * signT;
      const speed = Math.hypot(state.vel.x, state.vel.z);
      const nextSpeed = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.15, speed + WALLRUN_SPEED_GAIN * dt));
      state.vel.x = tangX * nextSpeed - state.wallNormalX * 2.0;
      state.vel.z = tangZ * nextSpeed - state.wallNormalZ * 2.0;
    } else {
      // Source/Quake Air-Strafe! Allows curving and gaining speed with zero hard cap below MAX_HARD_SPEED
      if (wishLen > 1e-4) {
        const proj = state.vel.x * wishX + state.vel.z * wishZ;
        const add = AIR_STRAFE_WISH_CAP - proj;
        if (add > 0) {
          const accel = Math.min(add, AIR_STRAFE_ACCEL * dt);
          state.vel.x += wishX * accel;
          state.vel.z += wishZ * accel;
        }
      }
    }
  }

  // Gravity
  if (state.dashTimer <= 0 && !state.grounded) {
    const gravScale = state.wallrunSide !== 0 ? WALLRUN_GRAVITY_SCALE : 1.0;
    state.vel.y -= GRAVITY * gravScale * dt;
    if (state.wallrunSide !== 0 && state.vel.y < -3.8) {
      state.vel.y = -3.8;
    }
  }

  if (state.slamming) {
    state.slamPeakSpeed = Math.max(state.slamPeakSpeed, Math.abs(state.vel.y));
  }

  clampHorizSpeed(state.vel, effHardSpeed);

  // Position integration
  state.pos.x += state.vel.x * dt;
  state.pos.y += state.vel.y * dt;
  state.pos.z += state.vel.z * dt;

  const height = state.sliding ? SLIDE_HEIGHT : PLAYER_HEIGHT;
  const wasGrounded = state.grounded;
  const prevWallSide = state.wallrunSide;

  const col = resolvePlayerCollisions(state.pos, state.vel, PLAYER_RADIUS, height, brokenMask);

  // Slope slide acceleration on ramps
  if (col.grounded && col.onRamp && state.sliding) {
    // Push down slope tangent
    const slopeDirX = col.rampNormalX;
    const slopeDirZ = col.rampNormalZ;
    const horizLen = Math.hypot(slopeDirX, slopeDirZ);
    if (horizLen > 1e-4) {
      state.vel.x += (slopeDirX / horizLen) * SLIDE_SLOPE_ACCEL * dt;
      state.vel.z += (slopeDirZ / horizLen) * SLIDE_SLOPE_ACCEL * dt;
      clampHorizSpeed(state.vel, effHardSpeed);
    }
  }

  state.grounded = col.grounded;

  if (state.grounded) {
    state.coyoteTimer = 0.11;
    state.wallrunSide = 0;
    if (!wasGrounded) {
      events.landed = true;
      state.bhopGraceTimer = BHOP_GRACE_S;
      if (state.slamming) {
        events.slamLanded = true;
        events.slamImpactSpeed = state.slamPeakSpeed;
        state.slamBounceTimer = SLAM_BOUNCE_WINDOW;
        state.slamming = false;
        state.slamPeakSpeed = 0;
      }
    }
  } else {
    state.slamPeakSpeed = Math.max(state.slamPeakSpeed, Math.abs(state.vel.y));

    // Check wallrun attachment when airborne
    const horizSpeed = Math.hypot(state.vel.x, state.vel.z);
    if (
      col.hasWallContact &&
      !state.slamming &&
      state.wallKickCooldown <= 0 &&
      horizSpeed >= WALLRUN_MIN_SPEED &&
      state.vel.y > -18
    ) {
      // Dot wall normal against player's right vector: >0 means wall is on LEFT side
      const sideDot = col.wallNormalX * rightX + col.wallNormalZ * rightZ;
      const newSide: -1 | 1 = sideDot >= 0 ? -1 : 1;
      if (prevWallSide === 0) {
        events.wallrunStart = true;
        if (state.vel.y < 2.0) state.vel.y = 2.0; // Slight upward snap when catching wall!
      }
      state.wallrunSide = newSide;
      state.wallNormalX = col.wallNormalX;
      state.wallNormalZ = col.wallNormalZ;
      state.wallCoyoteTimer = 0.14;
    } else {
      state.wallrunSide = 0;
    }
  }

  // Check Jump Pads
  if (state.jumpPadCooldown <= 0) {
    const pad = checkJumpPads(state.pos, PLAYER_RADIUS);
    if (pad) {
      state.vel.y = pad.boostY;
      const horiz = Math.hypot(state.vel.x, state.vel.z);
      const dirX = horiz > 1.5 ? state.vel.x / horiz : fwdX;
      const dirZ = horiz > 1.5 ? state.vel.z / horiz : fwdZ;
      const newHoriz = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.45, horiz + pad.boostFwd));
      state.vel.x = dirX * newHoriz;
      state.vel.z = dirZ * newHoriz;
      state.grounded = false;
      state.sliding = false;
      state.slamming = false;
      state.wallrunSide = 0;
      state.jumpPadCooldown = 0.35;
      state.dashCharges = Math.min(effMaxDashes, state.dashCharges + 1);
      events.jumpPad = true;
    }
  }

  // Intangible Geometry-Dash style aerial orbs
  if (!state.grounded && state.wallrunSide === 0 && !events.jumped && !events.wallKick) {
    const orb = checkAirOrbs({ x: state.pos.x, y: state.pos.y + 0.9, z: state.pos.z }, PLAYER_RADIUS);
    if (orb) {
      events.nearAirOrb = orb.kind;
      const canTrigger = orb.id !== state.lastAirOrbId || state.airOrbCooldown <= 0;
      const orbInputPressed =
        input.jumpPressed || input.dashPressed || (state.jumpBufferTimer > 0 && state.vel.y < 10.5);
      const distCenterSq =
        (state.pos.x - orb.x) * (state.pos.x - orb.x) +
        (state.pos.y + 0.9 - orb.y) * (state.pos.y + 0.9 - orb.y) +
        (state.pos.z - orb.z) * (state.pos.z - orb.z);
      const autoBoostHit = orb.kind === 'boost' && distCenterSq <= 1.2 * 1.2;
      if (canTrigger && (orbInputPressed || autoBoostHit)) {
        const horiz = Math.hypot(state.vel.x, state.vel.z);
        const dirX = horiz > 1.0 ? state.vel.x / horiz : fwdX;
        const dirZ = horiz > 1.0 ? state.vel.z / horiz : fwdZ;

        if (orb.kind === 'jump') {
          state.vel.y = 15.8;
          const nextH = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.25, horiz + 4.5));
          state.vel.x = dirX * nextH;
          state.vel.z = dirZ * nextH;
        } else if (orb.kind === 'dash') {
          const cosP = Math.cos(state.pitch);
          const lx = -sinY * cosP;
          const ly = Math.sin(state.pitch);
          const lz = -cosY * cosP;
          const speed3d = Math.min(effHardSpeed, Math.max(36 * effMult, horiz + 12));
          state.vel.x = lx * speed3d;
          state.vel.y = Math.max(6.0, ly * speed3d);
          state.vel.z = lz * speed3d;
          state.dashTimer = 0.22;
          state.dashDirX = fwdX;
          state.dashDirZ = fwdZ;
        } else {
          state.vel.y = 19.5;
          const nextH = Math.min(effHardSpeed, Math.max(effBaseSpeed * 1.45, horiz + 8.0));
          state.vel.x = dirX * nextH;
          state.vel.z = dirZ * nextH;
        }

        state.grounded = false;
        state.sliding = false;
        state.slamming = false;
        state.wallrunSide = 0;
        state.jumpBufferTimer = 0;
        state.dashCharges = Math.min(effMaxDashes, state.dashCharges + 1);
        state.airOrbCooldown = 0.22;
        state.lastAirOrbId = orb.id;
        events.airOrbTriggered = orb.kind;
      }
    }
  }

  // Void fall & out-of-bounds check
  if (
    state.pos.y < VOID_FALL_Y ||
    Math.abs(state.pos.x) > VOID_OUT_OF_BOUNDS_XZ ||
    Math.abs(state.pos.z) > VOID_OUT_OF_BOUNDS_XZ
  ) {
    events.fellInVoid = true;
  }

  return events;
}
