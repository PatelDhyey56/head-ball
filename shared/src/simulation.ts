import {
  CEILING_Y,
  GRAVITY,
  GROUND_Y,
  KICK_ANIM_DURATION_MS,
  KICK_COOLDOWN_MS,
  KICK_IMPULSE_X,
  KICK_IMPULSE_Y,
  KICK_RANGE,
  KICK_UPWARD_ASSIST,
  PLAYER_AIR_ACCEL,
  PLAYER_AIR_DECEL,
  PLAYER_GROUND_ACCEL,
  PLAYER_GROUND_DECEL,
  PLAYER_HALF_HEIGHT,
  PLAYER_JUMP_SPEED,
  PLAYER_MAX_SPEED,
  PLAYER_MAX_X,
  PLAYER_MIN_X,
} from './constants.js';
import type { MoveDirection } from './protocol.js';

export interface PlayerKinematicsState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  grounded: boolean;
  facing: -1 | 1;
  kickCooldownMs: number;
  kickAnimMs: number;
  prevJumpInput: boolean;
  prevKickInput: boolean;
}

export interface KinematicsInput {
  move: MoveDirection;
  jump: boolean;
  kick: boolean;
}

export interface KinematicsStepResult {
  state: PlayerKinematicsState;
  jumped: boolean;
  kicked: boolean;
}

export interface KickImpulseResult {
  inRange: boolean;
  impulseX: number;
  impulseY: number;
  power: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function moveTowards(current: number, target: number, maxDelta: number): number {
  if (Math.abs(target - current) <= maxDelta) {
    return target;
  }
  return current + Math.sign(target - current) * maxDelta;
}

/**
 * Pure deterministic player kinematics step shared between server and client prediction.
 * Horizontal velocity, gravity, grounded jumping, and one-shot edge triggers behave identically.
 */
export function stepPlayerKinematics(
  prev: PlayerKinematicsState,
  input: KinematicsInput,
  dtSeconds: number,
  integratePosition: boolean = true
): KinematicsStepResult {
  const dtMs = dtSeconds * 1000;
  let vx = prev.vx;
  let vy = prev.vy;
  let x = prev.x;
  let y = prev.y;
  let grounded = prev.grounded;
  let facing = prev.facing;

  if (input.move !== 0) {
    facing = input.move;
    const accel = grounded ? PLAYER_GROUND_ACCEL : PLAYER_AIR_ACCEL;
    const targetVx = input.move * PLAYER_MAX_SPEED;
    vx = moveTowards(vx, targetVx, accel * dtSeconds);
  } else {
    const decel = grounded ? PLAYER_GROUND_DECEL : PLAYER_AIR_DECEL;
    vx = moveTowards(vx, 0, decel * dtSeconds);
  }
  vx = clamp(vx, -PLAYER_MAX_SPEED, PLAYER_MAX_SPEED);

  // One-shot rising-edge jump only when grounded
  const jumpEdge = input.jump && !prev.prevJumpInput;
  let jumped = false;
  if (jumpEdge && grounded) {
    vy = -PLAYER_JUMP_SPEED;
    grounded = false;
    jumped = true;
  }

  // Gravity
  if (!grounded) {
    vy += GRAVITY * dtSeconds;
  } else if (!jumped && vy > 0) {
    vy = 0;
  }

  // Kick cooldown and one-shot rising-edge trigger
  let kickCooldownMs = Math.max(0, prev.kickCooldownMs - dtMs);
  let kickAnimMs = Math.max(0, prev.kickAnimMs - dtMs);
  const kickEdge = input.kick && !prev.prevKickInput;
  let kicked = false;
  if (kickEdge && kickCooldownMs <= 0) {
    kickCooldownMs = KICK_COOLDOWN_MS;
    kickAnimMs = KICK_ANIM_DURATION_MS;
    kicked = true;
  }

  if (integratePosition) {
    x += vx * dtSeconds;
    y += vy * dtSeconds;

    if (x < PLAYER_MIN_X) {
      x = PLAYER_MIN_X;
      if (vx < 0) vx = 0;
    } else if (x > PLAYER_MAX_X) {
      x = PLAYER_MAX_X;
      if (vx > 0) vx = 0;
    }

    const floorY = GROUND_Y - PLAYER_HALF_HEIGHT;
    if (y >= floorY) {
      y = floorY;
      if (vy > 0) vy = 0;
      grounded = true;
    } else if (y >= floorY - 0.025 && vy >= -0.35) {
      // Match Rapier physics ground skin tolerance so client prediction stays in lockstep
      grounded = true;
    } else {
      grounded = false;
    }

    const minY = CEILING_Y + PLAYER_HALF_HEIGHT;
    if (y < minY) {
      y = minY;
      if (vy < 0) vy = 0;
    }
  }

  return {
    state: {
      x,
      y,
      vx,
      vy,
      grounded,
      facing,
      kickCooldownMs,
      kickAnimMs,
      prevJumpInput: input.jump,
      prevKickInput: input.kick,
    },
    jumped,
    kicked,
  };
}

/**
 * Evaluates whether the ball is within kick reach and computes the kick impulse vector.
 */
export function computeKickImpulse(
  playerX: number,
  playerY: number,
  facing: -1 | 1,
  ballX: number,
  ballY: number
): KickImpulseResult {
  // Foot center slightly forward & lower than player center
  const footX = playerX + facing * 0.25;
  const footY = playerY + 0.22;
  const dx = ballX - footX;
  const dy = ballY - footY;
  const dist = Math.hypot(dx, dy);

  if (dist > KICK_RANGE) {
    return { inRange: false, impulseX: 0, impulseY: 0, power: 0 };
  }

  // Allow kicking balls slightly in front or overhead, disallow kicking far behind back
  const forwardDot = dx * facing;
  if (forwardDot < -0.45) {
    return { inRange: false, impulseX: 0, impulseY: 0, power: 0 };
  }

  // Normalized direction biased toward facing direction and upward arc
  const dirX = Math.abs(dx) > 0.08 ? Math.sign(dx) * 0.65 + facing * 0.35 : facing;
  const normLen = Math.hypot(dirX, dy * 0.4 - 0.65) || 1;
  const ux = dirX / normLen;
  const uy = (dy * 0.4 - 0.65) / normLen;

  const impulseX = ux * KICK_IMPULSE_X;
  const impulseY = uy * Math.abs(KICK_IMPULSE_Y) + KICK_UPWARD_ASSIST;
  const power = Math.hypot(impulseX, impulseY);

  return {
    inRange: true,
    impulseX,
    impulseY,
    power,
  };
}
