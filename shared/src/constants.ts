export const PIXELS_PER_METER = 80;

export const WORLD_WIDTH = 16.0; // 1280 px
export const WORLD_HEIGHT = 9.0; // 720 px

export const GROUND_Y = 7.75; // Top surface of pitch turf (620 px)
export const CEILING_Y = 0.35; // Arena ceiling

export const PITCH_LEFT_X = 1.25; // Left goal line
export const PITCH_RIGHT_X = 14.75; // Right goal line

export const GOAL_DEPTH = 1.0; // Goal net depth behind goal line
export const GOAL_HEIGHT = 2.45; // Opening height under crossbar
export const GOAL_TOP_Y = GROUND_Y - GOAL_HEIGHT; // 5.30m
export const CROSSBAR_RADIUS = 0.09;

export const LEFT_ARENA_WALL_X = PITCH_LEFT_X - GOAL_DEPTH; // 0.25m
export const RIGHT_ARENA_WALL_X = PITCH_RIGHT_X + GOAL_DEPTH; // 15.75m

// Player geometry & physics
export const PLAYER_RADIUS = 0.46; // Half-width for capsule/head collider
export const PLAYER_HEIGHT = 1.22; // Total collider height
export const PLAYER_HALF_HEIGHT = PLAYER_HEIGHT / 2;
export const PLAYER_MASS = 2.2;

export const PLAYER_MAX_SPEED = 5.4;
export const PLAYER_GROUND_ACCEL = 39.0;
export const PLAYER_AIR_ACCEL = 24.0;
export const PLAYER_GROUND_DECEL = 33.0;
export const PLAYER_AIR_DECEL = 6.0;
export const PLAYER_JUMP_SPEED = 11.5;

// Player movement horizontal clamping inside pitch + goal mouths
export const PLAYER_MIN_X = PITCH_LEFT_X - 0.35;
export const PLAYER_MAX_X = PITCH_RIGHT_X + 0.35;

export const PLAYER_SPAWN_X: readonly [number, number] = [4.2, 11.8];
export const PLAYER_SPAWN_Y = GROUND_Y - PLAYER_HALF_HEIGHT;

// Ball geometry & physics
export const BALL_RADIUS = 0.31;
export const BALL_MASS = 0.42;
export const BALL_RESTITUTION = 0.76;
export const BALL_FRICTION = 0.25;
export const BALL_LINEAR_DAMPING = 0.16;
export const BALL_ANGULAR_DAMPING = 0.32;
export const BALL_MAX_SPEED = 20.4;

export const BALL_SPAWN_X = WORLD_WIDTH / 2;
export const BALL_SPAWN_Y = 3.1;

// Global physics
export const GRAVITY = 27.0;

// Kick mechanics
export const KICK_RANGE = 1.42;
export const KICK_IMPULSE_X = 5.27;
export const KICK_IMPULSE_Y = -3.66;
export const KICK_UPWARD_ASSIST = -0.94;
export const KICK_COOLDOWN_MS = 380;
export const KICK_ANIM_DURATION_MS = 180;

// Collision bitmasks (upper 16 bits = membership, lower 16 bits = filter)
export const COLLISION_GROUP_WORLD = 0x0001;
export const COLLISION_GROUP_PLAYER = 0x0002;
export const COLLISION_GROUP_PLAYER_0 = 0x0002;
export const COLLISION_GROUP_PLAYER_1 = 0x0010;
export const COLLISION_GROUP_BALL = 0x0004;
export const COLLISION_GROUP_GOAL_SENSOR = 0x0008;

export function makeCollisionGroups(membership: number, filter: number): number {
  return ((membership & 0xffff) << 16) | (filter & 0xffff);
}

// Simulation & synchronization rates
export const DEFAULT_TICK_RATE_HZ = 60;
export const DEFAULT_SNAPSHOT_RATE_HZ = 30;
export const DEFAULT_UDP_PORT = 2568;
export const MAX_SIMULATION_STEPS_PER_FRAME = 5;

// Match lifecycle timers
export const DEFAULT_MATCH_DURATION_MS = 90_000;
export const COUNTDOWN_DURATION_MS = 3_000;
export const GOAL_PAUSE_DURATION_MS = 2_000;
export const DEFAULT_RECONNECT_GRACE_SECONDS = 15;
export const DEFAULT_WAITING_ROOM_TTL_MS = 600_000;

// Input & sync bounds
export const INPUT_TIMEOUT_MS = 500;
export const MAX_INPUT_HISTORY = 120;
export const MAX_INPUT_LEAD_TICKS = 6;
export const MAX_ROLLBACK_REPLAY_TICKS = 72;
export const MAX_STATE_HISTORY = 32;
export const MAX_SNAPSHOT_BUFFER = 32;
export const SNAPSHOT_INTERPOLATION_DELAY_MS = 45;
export const MAX_EXTRAPOLATION_MS = 150;
export const MAX_INPUT_RATE_PER_SEC = 240;
export const MAX_KICK_REWIND_MS = 180;
export const MAX_ACTION_AGE_MS = 260;
export const MAX_SEEN_ACTION_IDS = 128;
export const SIMULATION_DEBT_WARN_MS = 85;
export const MAX_SIMULATION_DEBT_MS = 500;
export const RECONCILIATION_DEADZONE = 0.015;
export const RECONCILIATION_SNAP_THRESHOLD = 1.6;
export const PREDICTION_MATCH_POS_THRESHOLD = 0.26;
export const PREDICTION_MATCH_VX_THRESHOLD = 1.4;
export const PREDICTION_MATCH_VY_THRESHOLD = 1.8;
export const BALL_MATCH_POS_THRESHOLD = 0.2;
export const BALL_MATCH_VEL_THRESHOLD = 1.0;

export const HEAD_BALL_ROOM_NAME = 'head_ball';

export const ERROR_CODES = {
  INVALID_CODE: 'INVALID_CODE',
  ROOM_NOT_FOUND: 'ROOM_NOT_FOUND',
  ROOM_FULL: 'ROOM_FULL',
  ROOM_STARTED: 'ROOM_STARTED',
  ROOM_EXPIRED: 'ROOM_EXPIRED',
  INVALID_INPUT: 'INVALID_INPUT',
} as const;
