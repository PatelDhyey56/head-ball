import RAPIER from '@dimforge/rapier2d-compat';
import {
  BALL_ANGULAR_DAMPING,
  BALL_FRICTION,
  BALL_LINEAR_DAMPING,
  BALL_MASS,
  BALL_MAX_SPEED,
  BALL_RADIUS,
  BALL_RESTITUTION,
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  CEILING_Y,
  COLLISION_GROUP_BALL,
  COLLISION_GROUP_GOAL_SENSOR,
  COLLISION_GROUP_PLAYER_0,
  COLLISION_GROUP_PLAYER_1,
  COLLISION_GROUP_WORLD,
  CROSSBAR_RADIUS,
  GOAL_TOP_Y,
  GRAVITY,
  GROUND_Y,
  KICK_RANGE,
  LEFT_ARENA_WALL_X,
  PITCH_LEFT_X,
  PITCH_RIGHT_X,
  PLAYER_HALF_HEIGHT,
  PLAYER_MASS,
  PLAYER_MAX_X,
  PLAYER_MIN_X,
  PLAYER_RADIUS,
  PLAYER_SPAWN_X,
  PLAYER_SPAWN_Y,
  RIGHT_ARENA_WALL_X,
  WORLD_WIDTH,
  makeCollisionGroups,
} from './constants.js';
import type { MoveDirection, PlayerSlot, PlayerSnapshot } from './protocol.js';
import type { KickOutcomeReason } from './telemetry.js';
import {
  computeKickImpulse,
  stepPlayerKinematics,
  type PlayerKinematicsState,
} from './simulation.js';

let rapierInitPromise: Promise<void> | null = null;
let rapierReady = false;

export function isRapierInitialized(): boolean {
  return rapierReady;
}

export async function ensureRapierInitialized(): Promise<void> {
  if (rapierReady) return;
  if (!rapierInitPromise) {
    rapierInitPromise = RAPIER.init().then(() => {
      rapierReady = true;
    });
  }
  await rapierInitPromise;
}

export interface PhysicsPlayerRuntime {
  slot: PlayerSlot;
  body: RAPIER.RigidBody;
  kinematics: PlayerKinematicsState;
}

export interface KickAttemptResult {
  slot: PlayerSlot;
  accepted: boolean;
  usedLagCompensation: boolean;
  reason: KickOutcomeReason;
}

export interface LagCompensatedBallLookup {
  ball: { x: number; y: number } | null;
  reason?: KickOutcomeReason;
}

export interface PhysicsStepOutput {
  jumpedSlots: PlayerSlot[];
  kickedSlots: Array<{ slot: PlayerSlot; power: number }>;
  touchedSlots: PlayerSlot[];
  kickAttempts: KickAttemptResult[];
  scoringSlot: PlayerSlot | null;
}

export interface PhysicsInputCommand {
  move: MoveDirection;
  jump: boolean;
  kick: boolean;
  viewTick?: number;
}

/**
 * Deterministic Rapier 2D physics world shared between the authoritative server,
 * offline practice mode, and client-side rollback prediction.
 */
export class PhysicsWorld {
  private readonly world: RAPIER.World;
  private readonly ballBody: RAPIER.RigidBody;
  private readonly ballCollider: RAPIER.Collider;
  private readonly leftGoalSensor: RAPIER.Collider;
  private readonly rightGoalSensor: RAPIER.Collider;
  private readonly players: [PhysicsPlayerRuntime, PhysicsPlayerRuntime];
  private stepDtSeconds: number;
  private passThroughSlot: PlayerSlot | null = null;
  private passThroughMs = 0;

  constructor(tickRateHz: number) {
    this.stepDtSeconds = 1 / tickRateHz;
    this.world = new RAPIER.World({ x: 0.0, y: GRAVITY });
    this.world.timestep = this.stepDtSeconds;

    const worldGroups = makeCollisionGroups(
      COLLISION_GROUP_WORLD,
      COLLISION_GROUP_PLAYER_0 | COLLISION_GROUP_PLAYER_1 | COLLISION_GROUP_BALL
    );
    const ballGroups = makeCollisionGroups(
      COLLISION_GROUP_BALL,
      COLLISION_GROUP_WORLD | COLLISION_GROUP_PLAYER_0 | COLLISION_GROUP_PLAYER_1 | COLLISION_GROUP_GOAL_SENSOR
    );
    const player0Groups = makeCollisionGroups(
      COLLISION_GROUP_PLAYER_0,
      COLLISION_GROUP_WORLD | COLLISION_GROUP_PLAYER_0 | COLLISION_GROUP_PLAYER_1 | COLLISION_GROUP_BALL
    );
    const player1Groups = makeCollisionGroups(
      COLLISION_GROUP_PLAYER_1,
      COLLISION_GROUP_WORLD | COLLISION_GROUP_PLAYER_0 | COLLISION_GROUP_PLAYER_1 | COLLISION_GROUP_BALL
    );
    const sensorGroups = makeCollisionGroups(COLLISION_GROUP_GOAL_SENSOR, COLLISION_GROUP_BALL);

    // Ground
    this.createStaticBox(
      WORLD_WIDTH / 2,
      GROUND_Y + 0.625,
      WORLD_WIDTH / 2 + 1,
      0.625,
      worldGroups,
      0.25,
      0.2
    );

    // Ceiling
    this.createStaticBox(WORLD_WIDTH / 2, CEILING_Y - 0.5, WORLD_WIDTH / 2 + 1, 0.5, worldGroups, 0.6, 0.0);

    // Upper arena walls above each goal crossbar
    const upperWallHeight = GOAL_TOP_Y - CROSSBAR_RADIUS - CEILING_Y;
    const upperWallCenterY = CEILING_Y + upperWallHeight / 2;
    this.createStaticBox(
      PITCH_LEFT_X - 0.25,
      upperWallCenterY,
      0.25,
      upperWallHeight / 2,
      worldGroups,
      0.65,
      0.0
    );
    this.createStaticBox(
      PITCH_RIGHT_X + 0.25,
      upperWallCenterY,
      0.25,
      upperWallHeight / 2,
      worldGroups,
      0.65,
      0.0
    );

    // Left and right goal back nets and roofs
    const goalHeight = GROUND_Y - GOAL_TOP_Y;
    const goalCenterY = GOAL_TOP_Y + goalHeight / 2;
    const goalDepth = PITCH_LEFT_X - LEFT_ARENA_WALL_X;

    this.createStaticBox(
      LEFT_ARENA_WALL_X - 0.25,
      goalCenterY,
      0.25,
      goalHeight / 2 + 0.2,
      worldGroups,
      0.25,
      0.4
    );
    this.createStaticBox(
      RIGHT_ARENA_WALL_X + 0.25,
      goalCenterY,
      0.25,
      goalHeight / 2 + 0.2,
      worldGroups,
      0.25,
      0.4
    );

    // Goal roofs
    this.createStaticBox(
      LEFT_ARENA_WALL_X + goalDepth / 2,
      GOAL_TOP_Y - 0.08,
      goalDepth / 2,
      0.08,
      worldGroups,
      0.4,
      0.2
    );
    this.createStaticBox(
      PITCH_RIGHT_X + goalDepth / 2,
      GOAL_TOP_Y - 0.08,
      goalDepth / 2,
      0.08,
      worldGroups,
      0.4,
      0.2
    );

    // Rounded crossbars for crisp deflection angles
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(CROSSBAR_RADIUS)
        .setTranslation(PITCH_LEFT_X, GOAL_TOP_Y)
        .setCollisionGroups(worldGroups)
        .setRestitution(0.75)
        .setFriction(0.1)
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(CROSSBAR_RADIUS)
        .setTranslation(PITCH_RIGHT_X, GOAL_TOP_Y)
        .setCollisionGroups(worldGroups)
        .setRestitution(0.75)
        .setFriction(0.1)
    );

    // Goal sensors inside left & right goal cavities
    const sensorWidth = goalDepth - BALL_RADIUS;
    const sensorHeight = goalHeight - CROSSBAR_RADIUS * 2;
    const sensorY = GOAL_TOP_Y + CROSSBAR_RADIUS + sensorHeight / 2;

    this.leftGoalSensor = this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(Math.max(0.1, sensorWidth / 2), Math.max(0.1, sensorHeight / 2))
        .setTranslation(LEFT_ARENA_WALL_X + sensorWidth / 2, sensorY)
        .setSensor(true)
        .setCollisionGroups(sensorGroups)
    );

    this.rightGoalSensor = this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(Math.max(0.1, sensorWidth / 2), Math.max(0.1, sensorHeight / 2))
        .setTranslation(RIGHT_ARENA_WALL_X - sensorWidth / 2, sensorY)
        .setSensor(true)
        .setCollisionGroups(sensorGroups)
    );

    // Ball body with CCD
    const ballDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(BALL_SPAWN_X, BALL_SPAWN_Y)
      .setLinearDamping(BALL_LINEAR_DAMPING)
      .setAngularDamping(BALL_ANGULAR_DAMPING)
      .setCcdEnabled(true);
    this.ballBody = this.world.createRigidBody(ballDesc);
    this.ballCollider = this.world.createCollider(
      RAPIER.ColliderDesc.ball(BALL_RADIUS)
        .setMass(BALL_MASS)
        .setRestitution(BALL_RESTITUTION)
        .setFriction(BALL_FRICTION)
        .setCollisionGroups(ballGroups),
      this.ballBody
    );

    // Players
    this.players = [
      this.createPlayerRuntime(0, player0Groups),
      this.createPlayerRuntime(1, player1Groups),
    ];
  }

  private applyBallCollisionFilter(): void {
    let filter =
      COLLISION_GROUP_WORLD |
      COLLISION_GROUP_PLAYER_0 |
      COLLISION_GROUP_PLAYER_1 |
      COLLISION_GROUP_GOAL_SENSOR;
    if (this.passThroughSlot === 0) {
      filter &= ~COLLISION_GROUP_PLAYER_0;
    } else if (this.passThroughSlot === 1) {
      filter &= ~COLLISION_GROUP_PLAYER_1;
    }
    this.ballCollider.setCollisionGroups(makeCollisionGroups(COLLISION_GROUP_BALL, filter));
  }

  setBallPassThrough(slot: PlayerSlot | null, durationMs = 220): void {
    this.passThroughSlot = slot;
    this.passThroughMs = slot !== null ? durationMs : 0;
    this.applyBallCollisionFilter();
  }

  private createStaticBox(
    cx: number,
    cy: number,
    hx: number,
    hy: number,
    collisionGroups: number,
    restitution: number,
    friction: number
  ): RAPIER.Collider {
    return this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy)
        .setTranslation(cx, cy)
        .setCollisionGroups(collisionGroups)
        .setRestitution(restitution)
        .setFriction(friction)
    );
  }

  private createPlayerRuntime(slot: PlayerSlot, collisionGroups: number): PhysicsPlayerRuntime {
    const spawnX = PLAYER_SPAWN_X[slot];
    const spawnY = PLAYER_SPAWN_Y;
    const facing: -1 | 1 = slot === 0 ? 1 : -1;

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(spawnX, spawnY)
      .lockRotations()
      .setGravityScale(0.0)
      .setCcdEnabled(true);

    const body = this.world.createRigidBody(bodyDesc);

    // Big head collider (top)
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(PLAYER_RADIUS * 0.91)
        .setTranslation(0, -0.19)
        .setMass(PLAYER_MASS * 0.55)
        .setRestitution(0.45)
        .setFriction(0.0)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setCollisionGroups(collisionGroups),
      body
    );

    // Lower torso/legs capsule collider (bottom reaches +PLAYER_HALF_HEIGHT = +0.61)
    this.world.createCollider(
      RAPIER.ColliderDesc.capsule(0.14, 0.30)
        .setTranslation(0, 0.17)
        .setMass(PLAYER_MASS * 0.45)
        .setRestitution(0.1)
        .setFriction(0.0)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setCollisionGroups(collisionGroups),
      body
    );

    return {
      slot,
      body,
      kinematics: {
        x: spawnX,
        y: spawnY,
        vx: 0,
        vy: 0,
        grounded: true,
        facing,
        kickCooldownMs: 0,
        kickAnimMs: 0,
        prevJumpInput: false,
        prevKickInput: false,
      },
    };
  }

  setTickRateHz(tickRateHz: number): void {
    if (Number.isFinite(tickRateHz) && tickRateHz > 0) {
      this.stepDtSeconds = 1 / tickRateHz;
      this.world.timestep = this.stepDtSeconds;
    }
  }

  resetPositions(): void {
    for (const slot of [0, 1] as const) {
      const p = this.players[slot];
      const spawnX = PLAYER_SPAWN_X[slot];
      const spawnY = PLAYER_SPAWN_Y;
      p.body.setTranslation({ x: spawnX, y: spawnY }, true);
      p.body.setLinvel({ x: 0, y: 0 }, true);
      p.kinematics = {
        x: spawnX,
        y: spawnY,
        vx: 0,
        vy: 0,
        grounded: true,
        facing: slot === 0 ? 1 : -1,
        kickCooldownMs: 0,
        kickAnimMs: 0,
        prevJumpInput: false,
        prevKickInput: false,
      };
    }

    this.ballBody.setTranslation({ x: BALL_SPAWN_X, y: BALL_SPAWN_Y }, true);
    this.ballBody.setLinvel({ x: 0, y: 0 }, true);
    this.ballBody.setAngvel(0, true);
    this.ballBody.setRotation(0, true);
    this.setBallPassThrough(null);
  }

  setBallState(
    x: number,
    y: number,
    vx: number,
    vy: number,
    angle = 0,
    angularVelocity = 0,
    passThroughSlot: PlayerSlot | null = null
  ): void {
    this.ballBody.setTranslation({ x, y }, true);
    this.ballBody.setLinvel({ x: vx, y: vy }, true);
    this.ballBody.setRotation(angle, true);
    this.ballBody.setAngvel(angularVelocity, true);
    this.setBallPassThrough(passThroughSlot, passThroughSlot !== null ? 220 : 0);
  }

  setPlayerState(slot: PlayerSlot, x: number, y: number, vx = 0, vy = 0): void {
    const p = this.players[slot];
    p.body.setTranslation({ x, y }, true);
    p.body.setLinvel({ x: vx, y: vy }, true);
    p.kinematics.x = x;
    p.kinematics.y = y;
    p.kinematics.vx = vx;
    p.kinematics.vy = vy;
    p.kinematics.grounded = y >= PLAYER_SPAWN_Y - 0.03;
  }

  restorePlayerFromSnapshot(
    slot: PlayerSlot,
    snap: PlayerSnapshot,
    prevJumpInput = false,
    prevKickInput = false
  ): void {
    const p = this.players[slot];
    p.body.setTranslation({ x: snap.x, y: snap.y }, true);
    p.body.setLinvel({ x: snap.vx, y: snap.vy }, true);
    p.kinematics = {
      x: snap.x,
      y: snap.y,
      vx: snap.vx,
      vy: snap.vy,
      grounded: snap.grounded,
      facing: snap.facing,
      kickCooldownMs: snap.kickCooldownMs,
      kickAnimMs: snap.kickAnimMs,
      prevJumpInput,
      prevKickInput,
    };
  }

  step(
    inputs: [PhysicsInputCommand, PhysicsInputCommand],
    checkGoals: boolean,
    resolveLagCompensatedBall?: (
      viewTick: number,
      slot: PlayerSlot
    ) => LagCompensatedBallLookup | { x: number; y: number } | null
  ): PhysicsStepOutput {
    const jumpedSlots: PlayerSlot[] = [];
    const kickedSlots: Array<{ slot: PlayerSlot; power: number }> = [];
    const kickAttempts: KickAttemptResult[] = [];
    const touchedSlots: PlayerSlot[] = [];
    const ballPosSnapshot = this.ballBody.translation();
    const pendingKicks: Array<{
      slot: PlayerSlot;
      facing: -1 | 1;
      impulseX: number;
      impulseY: number;
      power: number;
    }> = [];

    // 1. Update player kinematics and evaluate kicks symmetrically against the same pre-step ball state
    for (const slot of [0, 1] as const) {
      const player = this.players[slot];
      const pos = player.body.translation();
      const vel = player.body.linvel();
      const isGrounded = pos.y >= PLAYER_SPAWN_Y - 0.03 && vel.y >= -0.35;

      const syncedState: PlayerKinematicsState = {
        ...player.kinematics,
        x: pos.x,
        y: pos.y,
        vx: vel.x,
        vy: isGrounded && vel.y > 0 ? 0 : vel.y,
        grounded: isGrounded,
      };

      const prevCooldown = syncedState.kickCooldownMs;
      const kickPressed = !syncedState.prevKickInput && inputs[slot].kick;
      const stepRes = stepPlayerKinematics(syncedState, inputs[slot], this.stepDtSeconds, false);
      player.kinematics = stepRes.state;
      player.body.setLinvel({ x: stepRes.state.vx, y: stepRes.state.vy }, true);

      if (stepRes.jumped) {
        jumpedSlots.push(slot);
      }

      if (kickPressed && !stepRes.kicked && prevCooldown > 0) {
        kickAttempts.push({
          slot,
          accepted: false,
          usedLagCompensation: false,
          reason: 'COOLDOWN',
        });
      }

      if (stepRes.kicked) {
        let kick = computeKickImpulse(
          pos.x,
          pos.y,
          stepRes.state.facing,
          ballPosSnapshot.x,
          ballPosSnapshot.y
        );
        let usedLagCompensation = false;
        let rejectReason: KickOutcomeReason = 'OUT_OF_RANGE';

        if (!kick.inRange && inputs[slot].viewTick !== undefined && resolveLagCompensatedBall) {
          const lookupRaw = resolveLagCompensatedBall(inputs[slot].viewTick!, slot);
          const lookup: LagCompensatedBallLookup =
            lookupRaw && 'ball' in lookupRaw
              ? lookupRaw
              : { ball: lookupRaw as { x: number; y: number } | null };

          if (lookup.ball) {
            const currentDist = Math.hypot(ballPosSnapshot.x - pos.x, ballPosSnapshot.y - pos.y);
            if (currentDist <= KICK_RANGE * 2.2) {
              kick = computeKickImpulse(
                pos.x,
                pos.y,
                stepRes.state.facing,
                lookup.ball.x,
                lookup.ball.y
              );
              if (kick.inRange) {
                usedLagCompensation = true;
              }
            } else {
              rejectReason = 'OUT_OF_RANGE';
            }
          } else if (lookup.reason) {
            rejectReason = lookup.reason;
          }
        }

        if (kick.inRange) {
          kickAttempts.push({
            slot,
            accepted: true,
            usedLagCompensation,
            reason: usedLagCompensation ? 'REWIND_ACCEPTED' : 'DIRECT_ACCEPTED',
          });
          pendingKicks.push({
            slot,
            facing: stepRes.state.facing,
            impulseX: kick.impulseX,
            impulseY: kick.impulseY,
            power: kick.power,
          });
        } else {
          kickAttempts.push({
            slot,
            accepted: false,
            usedLagCompensation: false,
            reason: rejectReason,
          });
        }
      }
    }

    // Apply kick impulses deterministically (simultaneous kicks combine cleanly without slot-order bias)
    if (pendingKicks.length === 1) {
      const k = pendingKicks[0];
      const kickerPos = this.players[k.slot].body.translation();
      const otherSlot: PlayerSlot = k.slot === 0 ? 1 : 0;
      const otherPos = this.players[otherSlot].body.translation();
      const otherInFront = (otherPos.x - kickerPos.x) * k.facing > 0;
      const otherBlockingBall =
        otherInFront &&
        Math.abs(otherPos.x - ballPosSnapshot.x) <= PLAYER_RADIUS + BALL_RADIUS + 0.65 &&
        Math.abs(otherPos.y - ballPosSnapshot.y) <= PLAYER_HALF_HEIGHT + BALL_RADIUS + 0.45;

      let impulseX = k.impulseX;
      let impulseY = k.impulseY;
      if (otherBlockingBall) {
        // When both players pin the ball between them, let the kicked ball chip forward and pass the blocker
        impulseX *= 1.15;
        impulseY -= 0.85;
        this.setBallPassThrough(otherSlot, 220);
      }

      this.ballBody.applyImpulse({ x: impulseX, y: impulseY }, true);
      this.ballBody.applyTorqueImpulse(k.facing * 0.45, true);
      kickedSlots.push({ slot: k.slot, power: Number(Math.hypot(impulseX, impulseY).toFixed(2)) });
    } else if (pendingKicks.length === 2) {
      const [k0, k1] = pendingKicks;
      const combinedX = k0.impulseX + k1.impulseX;
      const combinedY = Math.min(k0.impulseY, k1.impulseY);
      this.ballBody.applyImpulse({ x: combinedX, y: combinedY }, true);
      this.ballBody.applyTorqueImpulse((k0.facing + k1.facing) * 0.45, true);
      kickedSlots.push(
        { slot: k0.slot, power: Number(k0.power.toFixed(2)) },
        { slot: k1.slot, power: Number(k1.power.toFixed(2)) }
      );
    } else if (this.passThroughSlot === null) {
      // Passive squeeze release: if both players pin a stalled ball between them, pop it slightly upward
      const p0Pos = this.players[0].body.translation();
      const p1Pos = this.players[1].body.translation();
      const leftX = Math.min(p0Pos.x, p1Pos.x);
      const rightX = Math.max(p0Pos.x, p1Pos.x);
      const ballVelNow = this.ballBody.linvel();
      const maxTouchDist = PLAYER_RADIUS + BALL_RADIUS + 0.16;
      const wedgedHorizontally =
        ballPosSnapshot.x >= leftX &&
        ballPosSnapshot.x <= rightX &&
        rightX - leftX <= (PLAYER_RADIUS + BALL_RADIUS) * 2.35 &&
        Math.abs(ballPosSnapshot.x - p0Pos.x) <= maxTouchDist &&
        Math.abs(ballPosSnapshot.x - p1Pos.x) <= maxTouchDist &&
        Math.abs(ballPosSnapshot.y - p0Pos.y) <= PLAYER_HALF_HEIGHT + BALL_RADIUS + 0.15 &&
        Math.abs(ballPosSnapshot.y - p1Pos.y) <= PLAYER_HALF_HEIGHT + BALL_RADIUS + 0.15;

      if (wedgedHorizontally && Math.abs(ballVelNow.x) < 1.2 && Math.abs(ballVelNow.y) < 1.2) {
        this.ballBody.applyImpulse({ x: 0, y: -0.95 }, true);
      }
    }

    // 2. Step Rapier 2D physics world
    this.world.step();

    // Update pass-through timer and restore full player-ball collision once ball clears the blocker
    if (this.passThroughSlot !== null) {
      this.passThroughMs -= this.stepDtSeconds * 1000;
      const blockerPos = this.players[this.passThroughSlot].body.translation();
      const newBallPos = this.ballBody.translation();
      const clearedBlocker =
        Math.hypot(newBallPos.x - blockerPos.x, newBallPos.y - blockerPos.y) >
        PLAYER_RADIUS + BALL_RADIUS + 0.22;
      if ((this.passThroughMs <= 0 && clearedBlocker) || this.passThroughMs <= -120) {
        this.setBallPassThrough(null);
      }
    }

    // 3. Enforce hard pitch bounds on players & speed cap on ball
    for (const slot of [0, 1] as const) {
      const player = this.players[slot];
      const pos = player.body.translation();
      const vel = player.body.linvel();
      let clampedX = pos.x;
      let clampedY = pos.y;
      let nextVx = vel.x;
      let nextVy = vel.y;
      let changed = false;

      if (clampedX < PLAYER_MIN_X) {
        clampedX = PLAYER_MIN_X;
        if (nextVx < 0) nextVx = 0;
        changed = true;
      } else if (clampedX > PLAYER_MAX_X) {
        clampedX = PLAYER_MAX_X;
        if (nextVx > 0) nextVx = 0;
        changed = true;
      }

      const maxPlayerY = GROUND_Y - PLAYER_HALF_HEIGHT;
      if (clampedY > maxPlayerY) {
        clampedY = maxPlayerY;
        if (nextVy > 0) nextVy = 0;
        changed = true;
      }

      if (changed) {
        player.body.setTranslation({ x: clampedX, y: clampedY }, true);
        player.body.setLinvel({ x: nextVx, y: nextVy }, true);
      }

      player.kinematics.x = clampedX;
      player.kinematics.y = clampedY;
      player.kinematics.vx = nextVx;
      player.kinematics.vy = nextVy;
      player.kinematics.grounded = clampedY >= PLAYER_SPAWN_Y - 0.03 && nextVy >= -0.35;
    }

    const ballVel = this.ballBody.linvel();
    const ballSpeed = Math.hypot(ballVel.x, ballVel.y);
    if (ballSpeed > BALL_MAX_SPEED) {
      const scale = BALL_MAX_SPEED / ballSpeed;
      this.ballBody.setLinvel({ x: ballVel.x * scale, y: ballVel.y * scale }, true);
    }

    // 4. Detect physical ball-player contact & Rapier goal sensors
    const postStepBallPos = this.ballBody.translation();
    for (const slot of [0, 1] as const) {
      if (this.passThroughSlot === slot) continue;
      const pPos = this.players[slot].body.translation();
      const contactDx = Math.abs(postStepBallPos.x - pPos.x);
      const contactDy = Math.abs(postStepBallPos.y - pPos.y);
      if (
        contactDx <= PLAYER_RADIUS + BALL_RADIUS + 0.08 &&
        contactDy <= PLAYER_HALF_HEIGHT + BALL_RADIUS + 0.08
      ) {
        touchedSlots.push(slot);
      }
    }

    let scoringSlot: PlayerSlot | null = null;
    if (checkGoals) {
      const ballPos = postStepBallPos;
      const inLeftGoalSensor = this.world.intersectionPair(this.ballCollider, this.leftGoalSensor);
      const inRightGoalSensor = this.world.intersectionPair(this.ballCollider, this.rightGoalSensor);

      if (
        inLeftGoalSensor &&
        ballPos.x + BALL_RADIUS <= PITCH_LEFT_X &&
        ballPos.y > GOAL_TOP_Y + CROSSBAR_RADIUS
      ) {
        // Ball entered left goal -> right player (slot 1) scores!
        scoringSlot = 1;
      } else if (
        inRightGoalSensor &&
        ballPos.x - BALL_RADIUS >= PITCH_RIGHT_X &&
        ballPos.y > GOAL_TOP_Y + CROSSBAR_RADIUS
      ) {
        // Ball entered right goal -> left player (slot 0) scores!
        scoringSlot = 0;
      }
    }

    return {
      jumpedSlots,
      kickedSlots,
      touchedSlots,
      kickAttempts,
      scoringSlot,
    };
  }

  getPlayerState(slot: PlayerSlot): PlayerKinematicsState {
    return { ...this.players[slot].kinematics };
  }

  getBallState(): {
    x: number;
    y: number;
    vx: number;
    vy: number;
    angle: number;
    angularVelocity: number;
    passThroughSlot: PlayerSlot | null;
  } {
    const pos = this.ballBody.translation();
    const vel = this.ballBody.linvel();
    return {
      x: pos.x,
      y: pos.y,
      vx: vel.x,
      vy: vel.y,
      angle: this.ballBody.rotation(),
      angularVelocity: this.ballBody.angvel(),
      passThroughSlot: this.passThroughSlot,
    };
  }

  destroy(): void {
    this.world.free();
  }
}
