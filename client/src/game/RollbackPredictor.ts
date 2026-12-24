import {
  BALL_MATCH_POS_THRESHOLD,
  BALL_MATCH_VEL_THRESHOLD,
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  DEFAULT_TICK_RATE_HZ,
  MAX_INPUT_HISTORY,
  MAX_ROLLBACK_REPLAY_TICKS,
  PLAYER_SPAWN_X,
  PLAYER_SPAWN_Y,
  PREDICTION_MATCH_POS_THRESHOLD,
  PREDICTION_MATCH_VX_THRESHOLD,
  PREDICTION_MATCH_VY_THRESHOLD,
  PhysicsWorld,
  RECONCILIATION_DEADZONE,
  RECONCILIATION_SNAP_THRESHOLD,
  isRapierInitialized,
  stepPlayerKinematics,
  type BallSnapshot,
  type KinematicsInput,
  type MoveDirection,
  type PlayerInputMessage,
  type PlayerKinematicsState,
  type PlayerSlot,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '@headball/shared';

interface QueuedInput {
  message: PlayerInputMessage;
}

interface PredictionHistoryEntry {
  seq: number;
  localState: PlayerKinematicsState;
  ballState: BallSnapshot;
}

function isLocalPlayerMatching(
  serverPlayer: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    grounded: boolean;
    facing: -1 | 1;
  },
  predicted: PlayerKinematicsState
): boolean {
  if (serverPlayer.facing !== predicted.facing) {
    return false;
  }
  const posErr = Math.hypot(serverPlayer.x - predicted.x, serverPlayer.y - predicted.y);
  if (posErr > PREDICTION_MATCH_POS_THRESHOLD) {
    return false;
  }
  const vxErr = Math.abs(serverPlayer.vx - predicted.vx);
  const vyErr = Math.abs(serverPlayer.vy - predicted.vy);
  if (vxErr > PREDICTION_MATCH_VX_THRESHOLD || vyErr > PREDICTION_MATCH_VY_THRESHOLD) {
    return false;
  }
  if (serverPlayer.grounded !== predicted.grounded && Math.abs(serverPlayer.y - predicted.y) > 0.14) {
    return false;
  }
  return true;
}

function isBallMatching(serverBall: BallSnapshot, predictedBall: BallSnapshot): boolean {
  const posErr = Math.hypot(serverBall.x - predictedBall.x, serverBall.y - predictedBall.y);
  if (posErr > BALL_MATCH_POS_THRESHOLD) {
    return false;
  }
  const velErr = Math.hypot(serverBall.vx - predictedBall.vx, serverBall.vy - predictedBall.vy);
  return velErr <= BALL_MATCH_VEL_THRESHOLD;
}

export interface RollbackStepResult {
  message: PlayerInputMessage | null;
  localJumped: boolean;
  localKicked: boolean;
}

export interface RollbackRenderState {
  local: PlayerKinematicsState;
  remote: PlayerKinematicsState;
  ball: BallSnapshot;
}

function createInitialKinematics(slot: PlayerSlot): PlayerKinematicsState {
  return {
    x: PLAYER_SPAWN_X[slot],
    y: PLAYER_SPAWN_Y,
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

function createInitialBall(): BallSnapshot {
  return {
    x: BALL_SPAWN_X,
    y: BALL_SPAWN_Y,
    vx: 0,
    vy: 0,
    angle: 0,
    angularVelocity: 0,
  };
}

function applyVisualOffset(
  offset: { x: number; y: number },
  prevVisualX: number,
  prevVisualY: number,
  nextRawX: number,
  nextRawY: number,
  deadzone: number,
  snapThreshold: number,
  snapImmediate: boolean
): void {
  const err = Math.hypot(nextRawX - prevVisualX, nextRawY - prevVisualY);
  if (snapImmediate || err > snapThreshold) {
    offset.x = 0;
    offset.y = 0;
  } else if (err < deadzone) {
    offset.x *= 0.5;
    offset.y *= 0.5;
  } else {
    offset.x = prevVisualX - nextRawX;
    offset.y = prevVisualY - nextRawY;
  }
}

/**
 * GGPO-style client-side full-world rollback predictor using the shared Rapier 2D PhysicsWorld.
 * Predicts local player, ball interactions, and opponent motion at frame 0, then rolls back
 * to incoming authoritative server snapshots and fast-forwards unacknowledged inputs.
 */
export class RollbackPredictor {
  private tickRateHz = DEFAULT_TICK_RATE_HZ;
  private fixedDtSeconds = 1 / DEFAULT_TICK_RATE_HZ;
  private localSlot: PlayerSlot;
  private remoteSlot: PlayerSlot;
  private physics: PhysicsWorld | null = null;

  private seq = 0;
  private pendingInputs: QueuedInput[] = [];
  private predictionHistory = new Map<number, PredictionHistoryEntry>();
  private lastAckedJump = false;
  private lastAckedKick = false;
  private lastRemoteMove: MoveDirection = 0;
  private remoteStepHorizon = 0;
  private predictedTick = 0;
  private lastReconciliationError = 0;
  private lastBallCorrectionDistance = 0;
  private lastReplayDepth = 0;
  private lastWasResetCorrection = false;
  private ignoredCorrections = 0;

  private localState: PlayerKinematicsState;
  private remoteState: PlayerKinematicsState;
  private ballState: BallSnapshot;
  private prevLocalState: PlayerKinematicsState;
  private prevRemoteState: PlayerKinematicsState;
  private prevBallState: BallSnapshot;

  private localOffset = { x: 0, y: 0 };
  private remoteOffset = { x: 0, y: 0 };
  private ballOffset = { x: 0, y: 0 };
  private ballAngleOffset = 0;

  constructor(localSlot: PlayerSlot = 0) {
    this.localSlot = localSlot;
    this.remoteSlot = localSlot === 0 ? 1 : 0;
    this.localState = createInitialKinematics(this.localSlot);
    this.remoteState = createInitialKinematics(this.remoteSlot);
    this.ballState = createInitialBall();
    this.prevLocalState = { ...this.localState };
    this.prevRemoteState = { ...this.remoteState };
    this.prevBallState = { ...this.ballState };
    this.initPhysics();
  }

  initPhysics(): boolean {
    if (this.physics) return true;
    if (!isRapierInitialized()) return false;

    this.physics = new PhysicsWorld(this.tickRateHz);
    this.syncIntoPhysics();
    return true;
  }

  isPhysicsReady(): boolean {
    return this.physics !== null;
  }

  setTickRateHz(tickRateHz: number): void {
    if (Number.isFinite(tickRateHz) && tickRateHz > 0) {
      this.tickRateHz = Math.round(tickRateHz);
      this.fixedDtSeconds = 1 / this.tickRateHz;
      this.physics?.setTickRateHz(this.tickRateHz);
    }
  }

  reset(
    slot: PlayerSlot,
    snapshot?: WorldSnapshot | null
  ): void {
    this.localSlot = slot;
    this.remoteSlot = slot === 0 ? 1 : 0;
    this.pendingInputs = [];
    this.predictionHistory.clear();
    this.lastAckedJump = false;
    this.lastAckedKick = false;
    this.lastRemoteMove = 0;
    this.remoteStepHorizon = 0;
    this.lastReconciliationError = 0;
    this.lastBallCorrectionDistance = 0;
    this.lastReplayDepth = 0;
    this.lastWasResetCorrection = false;
    this.ignoredCorrections = 0;
    this.localOffset = { x: 0, y: 0 };
    this.remoteOffset = { x: 0, y: 0 };
    this.ballOffset = { x: 0, y: 0 };
    this.ballAngleOffset = 0;

    const localSnap = snapshot?.players[this.localSlot] ?? null;
    const remoteSnap = snapshot?.players[this.remoteSlot] ?? null;

    if (localSnap) {
      this.localState = {
        x: localSnap.x,
        y: localSnap.y,
        vx: localSnap.vx,
        vy: localSnap.vy,
        grounded: localSnap.grounded,
        facing: localSnap.facing,
        kickCooldownMs: localSnap.kickCooldownMs,
        kickAnimMs: localSnap.kickAnimMs,
        prevJumpInput: false,
        prevKickInput: false,
      };
    } else {
      this.localState = createInitialKinematics(this.localSlot);
    }

    if (remoteSnap) {
      this.lastRemoteMove = remoteSnap.move ?? 0;
      this.remoteStepHorizon = 0;
      this.remoteState = {
        x: remoteSnap.x,
        y: remoteSnap.y,
        vx: remoteSnap.vx,
        vy: remoteSnap.vy,
        grounded: remoteSnap.grounded,
        facing: remoteSnap.facing,
        kickCooldownMs: remoteSnap.kickCooldownMs,
        kickAnimMs: remoteSnap.kickAnimMs,
        prevJumpInput: false,
        prevKickInput: false,
      };
    } else {
      this.lastRemoteMove = 0;
      this.remoteStepHorizon = 0;
      this.remoteState = createInitialKinematics(this.remoteSlot);
    }

    this.ballState = snapshot ? { ...snapshot.ball } : createInitialBall();
    this.prevLocalState = { ...this.localState };
    this.prevRemoteState = { ...this.remoteState };
    this.prevBallState = { ...this.ballState };
    this.predictedTick = snapshot ? snapshot.tick : 0;

    if (!this.physics) {
      this.initPhysics();
    } else {
      this.syncIntoPhysics();
    }
  }

  stepLocalInput(
    input: KinematicsInput,
    nowMs: number,
    canControl: boolean,
    targetTick?: number
  ): RollbackStepResult {
    if (!canControl) {
      return { message: null, localJumped: false, localKicked: false };
    }

    this.initPhysics();
    this.seq += 1;

    const message: PlayerInputMessage = {
      seq: this.seq,
      move: input.move,
      jump: input.jump,
      kick: input.kick,
      clientTime: Math.round(nowMs),
      ...(targetTick !== undefined ? { targetTick } : {}),
      ...(this.predictedTick > 0 ? { viewTick: this.predictedTick } : {}),
    };

    let localJumped = false;
    let localKicked = false;

    this.prevLocalState = { ...this.localState };
    this.prevRemoteState = { ...this.remoteState };
    this.prevBallState = { ...this.ballState };

    this.remoteStepHorizon += 1;
    const boundedRemoteMove: MoveDirection =
      this.remoteStepHorizon <= 3 ? this.lastRemoteMove : 0;

    if (this.physics) {
      const localCmd = { move: input.move, jump: input.jump, kick: input.kick };
      // Bounded short-horizon inertia (<= 3 ticks) prevents freezing the opponent on frame 0
      // while avoiding long-horizon stale input prediction.
      const remoteCmd: { move: MoveDirection; jump: boolean; kick: boolean } = {
        move: boundedRemoteMove,
        jump: false,
        kick: false,
      };
      const inputs: [typeof localCmd, typeof remoteCmd] =
        this.localSlot === 0 ? [localCmd, remoteCmd] : [remoteCmd, localCmd];

      const stepOut = this.physics.step(inputs, false);
      this.localState = this.physics.getPlayerState(this.localSlot);
      this.remoteState = this.physics.getPlayerState(this.remoteSlot);
      this.ballState = this.physics.getBallState();
      localJumped = stepOut.jumpedSlots.includes(this.localSlot);
      localKicked = stepOut.kickedSlots.some((k) => k.slot === this.localSlot);
    } else {
      const localRes = stepPlayerKinematics(this.localState, input, this.fixedDtSeconds, true);
      this.localState = localRes.state;
      localJumped = localRes.jumped;

      const remoteRes = stepPlayerKinematics(
        this.remoteState,
        { move: boundedRemoteMove, jump: false, kick: false },
        this.fixedDtSeconds,
        true
      );
      this.remoteState = remoteRes.state;
    }

    if (this.predictedTick > 0) {
      this.predictedTick += 1;
    }

    this.pendingInputs.push({ message });
    if (this.pendingInputs.length > MAX_INPUT_HISTORY) {
      this.pendingInputs.shift();
    }

    this.predictionHistory.set(this.seq, {
      seq: this.seq,
      localState: { ...this.localState },
      ballState: { ...this.ballState },
    });
    while (this.predictionHistory.size > MAX_INPUT_HISTORY) {
      const oldestKey = this.predictionHistory.keys().next().value;
      if (oldestKey === undefined) break;
      this.predictionHistory.delete(oldestKey);
    }

    return { message, localJumped, localKicked };
  }

  reconcile(snapshot: WorldSnapshot, snapImmediate: boolean = false, renderAlpha: number = 1): void {
    const localSnap = snapshot.players[this.localSlot];
    if (!localSnap) return;
    const remoteSnap = snapshot.players[this.remoteSlot];

    this.initPhysics();

    // Check incoming authoritative server state against saved local prediction at ackSeq
    let matchedEntry: PredictionHistoryEntry | undefined;
    let localMatched = false;
    if (!snapImmediate && localSnap.ackSeq > 0) {
      const directEntry = this.predictionHistory.get(localSnap.ackSeq);
      if (directEntry && isLocalPlayerMatching(localSnap, directEntry.localState)) {
        matchedEntry = directEntry;
        localMatched = true;
      } else {
        // Handle discrete ACTION arriving 1 tick before INPUT seq incremented ackSeq
        const nextEntry = this.predictionHistory.get(localSnap.ackSeq + 1);
        const nextQueued = this.pendingInputs.find((q) => q.message.seq === localSnap.ackSeq + 1);
        if (
          nextEntry &&
          nextQueued &&
          (nextQueued.message.jump || nextQueued.message.kick) &&
          isLocalPlayerMatching(localSnap, nextEntry.localState)
        ) {
          matchedEntry = nextEntry;
          localMatched = true;
        }
      }
    }

    const ballMatched =
      matchedEntry !== undefined && isBallMatching(snapshot.ball, matchedEntry.ballState);

    while (this.pendingInputs.length > 0 && this.pendingInputs[0].message.seq <= localSnap.ackSeq) {
      const acked = this.pendingInputs.shift()!;
      this.lastAckedJump = acked.message.jump;
      this.lastAckedKick = acked.message.kick;
    }

    for (const seqKey of this.predictionHistory.keys()) {
      if (seqKey < localSnap.ackSeq) {
        this.predictionHistory.delete(seqKey);
      } else {
        break;
      }
    }

    this.lastRemoteMove = remoteSnap?.move ?? 0;

    // Fast path: server state matches our local history -> ignore rollback/re-simulation completely
    if (!snapImmediate && localMatched && ballMatched) {
      this.predictedTick = snapshot.tick + this.pendingInputs.length;
      this.lastReplayDepth = 0;
      this.lastReconciliationError = 0;
      this.lastBallCorrectionDistance = 0;
      this.lastWasResetCorrection = false;
      this.ignoredCorrections += 1;
      return;
    }

    const prevRendered = this.getRenderState(renderAlpha);
    const prevLocalRawX = this.localState.x;
    const prevLocalRawY = this.localState.y;
    const prevBallRawX = this.ballState.x;
    const prevBallRawY = this.ballState.y;
    const prevLocalVisX = prevRendered.local.x;
    const prevLocalVisY = prevRendered.local.y;
    const prevRemoteVisX = prevRendered.remote.x;
    const prevRemoteVisY = prevRendered.remote.y;
    const prevBallVisX = prevRendered.ball.x;
    const prevBallVisY = prevRendered.ball.y;
    const prevBallVisAngle = prevRendered.ball.angle;

    const replayQueue =
      this.pendingInputs.length > MAX_ROLLBACK_REPLAY_TICKS
        ? this.pendingInputs.slice(this.pendingInputs.length - MAX_ROLLBACK_REPLAY_TICKS)
        : this.pendingInputs;

    this.remoteStepHorizon = Math.min(3, replayQueue.length);

    let replayedLocal: PlayerKinematicsState;
    let replayedRemote: PlayerKinematicsState;
    let replayedBall: BallSnapshot;
    let prevReplayedLocal: PlayerKinematicsState;
    let prevReplayedRemote: PlayerKinematicsState;
    let prevReplayedBall: BallSnapshot;

    if (this.physics) {
      this.physics.restorePlayerFromSnapshot(
        this.localSlot,
        localSnap,
        this.lastAckedJump,
        this.lastAckedKick
      );
      if (remoteSnap) {
        this.physics.restorePlayerFromSnapshot(this.remoteSlot, remoteSnap, false, false);
      }
      this.physics.setBallState(
        snapshot.ball.x,
        snapshot.ball.y,
        snapshot.ball.vx,
        snapshot.ball.vy,
        snapshot.ball.angle,
        snapshot.ball.angularVelocity,
        snapshot.ball.passThroughSlot ?? null
      );

      prevReplayedLocal = this.physics.getPlayerState(this.localSlot);
      prevReplayedRemote = this.physics.getPlayerState(this.remoteSlot);
      prevReplayedBall = this.physics.getBallState();

      for (let i = 0; i < replayQueue.length; i++) {
        if (i === replayQueue.length - 1) {
          prevReplayedLocal = this.physics.getPlayerState(this.localSlot);
          prevReplayedRemote = this.physics.getPlayerState(this.remoteSlot);
          prevReplayedBall = this.physics.getBallState();
        }
        const queued = replayQueue[i];
        const localCmd = {
          move: queued.message.move,
          jump: queued.message.jump,
          kick: queued.message.kick,
        };
        const remoteCmd: { move: MoveDirection; jump: boolean; kick: boolean } = {
          move: i < 3 ? this.lastRemoteMove : 0,
          jump: false,
          kick: false,
        };
        const inputs: [typeof localCmd, typeof remoteCmd] =
          this.localSlot === 0 ? [localCmd, remoteCmd] : [remoteCmd, localCmd];
        this.physics.step(inputs, false);

        const hist = this.predictionHistory.get(queued.message.seq);
        if (hist) {
          hist.ballState = this.physics.getBallState();
          if (!localMatched || snapImmediate) {
            hist.localState = this.physics.getPlayerState(this.localSlot);
          }
        }
      }

      replayedLocal = this.physics.getPlayerState(this.localSlot);
      replayedRemote = this.physics.getPlayerState(this.remoteSlot);
      replayedBall = this.physics.getBallState();
    } else {
      let nextLocal: PlayerKinematicsState = {
        x: localSnap.x,
        y: localSnap.y,
        vx: localSnap.vx,
        vy: localSnap.vy,
        grounded: localSnap.grounded,
        facing: localSnap.facing,
        kickCooldownMs: localSnap.kickCooldownMs,
        kickAnimMs: localSnap.kickAnimMs,
        prevJumpInput: this.lastAckedJump,
        prevKickInput: this.lastAckedKick,
      };
      let nextRemote: PlayerKinematicsState = remoteSnap
        ? {
            x: remoteSnap.x,
            y: remoteSnap.y,
            vx: remoteSnap.vx,
            vy: remoteSnap.vy,
            grounded: remoteSnap.grounded,
            facing: remoteSnap.facing,
            kickCooldownMs: remoteSnap.kickCooldownMs,
            kickAnimMs: remoteSnap.kickAnimMs,
            prevJumpInput: false,
            prevKickInput: false,
          }
        : createInitialKinematics(this.remoteSlot);

      prevReplayedLocal = { ...nextLocal };
      prevReplayedRemote = { ...nextRemote };
      prevReplayedBall = { ...snapshot.ball };

      for (let i = 0; i < replayQueue.length; i++) {
        if (i === replayQueue.length - 1) {
          prevReplayedLocal = { ...nextLocal };
          prevReplayedRemote = { ...nextRemote };
        }
        const queued = replayQueue[i];
        nextLocal = stepPlayerKinematics(
          nextLocal,
          {
            move: queued.message.move,
            jump: queued.message.jump,
            kick: queued.message.kick,
          },
          this.fixedDtSeconds,
          true
        ).state;
        nextRemote = stepPlayerKinematics(
          nextRemote,
          { move: i < 3 ? this.lastRemoteMove : 0, jump: false, kick: false },
          this.fixedDtSeconds,
          true
        ).state;

        const hist = this.predictionHistory.get(queued.message.seq);
        if (hist && (!localMatched || snapImmediate)) {
          hist.localState = { ...nextLocal };
        }
      }
      replayedLocal = nextLocal;
      replayedRemote = nextRemote;
      replayedBall = { ...snapshot.ball };
    }

    const alphaT = Math.max(0, Math.min(1, renderAlpha));

    // If our local player matched server state at ackSeq AND the replayed ball did not collide
    // with our player to alter our trajectory, preserve smooth local player state/animation.
    const preserveLocal =
      !snapImmediate && localMatched && isLocalPlayerMatching(replayedLocal, this.localState);

    if (preserveLocal) {
      this.syncLocalPlayerIntoPhysics();
      this.lastReconciliationError = 0;
      this.ignoredCorrections += 1;
    } else {
      this.localState = replayedLocal;
      this.prevLocalState = prevReplayedLocal;
      this.lastReconciliationError = Math.hypot(
        this.localState.x - prevLocalRawX,
        this.localState.y - prevLocalRawY
      );
      const targetLocalX =
        this.prevLocalState.x + (this.localState.x - this.prevLocalState.x) * alphaT;
      const targetLocalY =
        this.prevLocalState.y + (this.localState.y - this.prevLocalState.y) * alphaT;
      applyVisualOffset(
        this.localOffset,
        prevLocalVisX,
        prevLocalVisY,
        targetLocalX,
        targetLocalY,
        RECONCILIATION_DEADZONE,
        RECONCILIATION_SNAP_THRESHOLD,
        snapImmediate
      );
    }

    this.remoteState = replayedRemote;
    this.ballState = replayedBall;
    this.prevRemoteState = prevReplayedRemote;
    this.prevBallState = prevReplayedBall;
    this.predictedTick = snapshot.tick + replayQueue.length;
    this.lastReplayDepth = replayQueue.length;
    this.lastBallCorrectionDistance = Math.hypot(
      this.ballState.x - prevBallRawX,
      this.ballState.y - prevBallRawY
    );
    this.lastWasResetCorrection = snapImmediate || this.lastBallCorrectionDistance > 3.5;

    const targetRemoteX =
      this.prevRemoteState.x + (this.remoteState.x - this.prevRemoteState.x) * alphaT;
    const targetRemoteY =
      this.prevRemoteState.y + (this.remoteState.y - this.prevRemoteState.y) * alphaT;
    const targetBallX =
      this.prevBallState.x + (this.ballState.x - this.prevBallState.x) * alphaT;
    const targetBallY =
      this.prevBallState.y + (this.ballState.y - this.prevBallState.y) * alphaT;
    const ballAngleStep = Math.atan2(
      Math.sin(this.ballState.angle - this.prevBallState.angle),
      Math.cos(this.ballState.angle - this.prevBallState.angle)
    );
    const targetBallAngle = this.prevBallState.angle + ballAngleStep * alphaT;

    applyVisualOffset(
      this.remoteOffset,
      prevRemoteVisX,
      prevRemoteVisY,
      targetRemoteX,
      targetRemoteY,
      RECONCILIATION_DEADZONE,
      2.8,
      snapImmediate
    );
    applyVisualOffset(
      this.ballOffset,
      prevBallVisX,
      prevBallVisY,
      targetBallX,
      targetBallY,
      0.015,
      4.8,
      snapImmediate
    );

    if (snapImmediate || Math.hypot(this.ballOffset.x, this.ballOffset.y) === 0) {
      this.ballAngleOffset = 0;
    } else {
      const angleDiff = Math.atan2(
        Math.sin(prevBallVisAngle - targetBallAngle),
        Math.cos(prevBallVisAngle - targetBallAngle)
      );
      this.ballAngleOffset = angleDiff;
    }
  }

  decayVisualErrors(dtSeconds: number): void {
    const clampedDt = Math.max(0.001, Math.min(0.1, dtSeconds));
    const playerFactor = Math.exp(-13 * clampedDt);
    const ballFactor = Math.exp(-12 * clampedDt);

    this.localOffset.x *= playerFactor;
    this.localOffset.y *= playerFactor;
    if (Math.abs(this.localOffset.x) < 0.002) this.localOffset.x = 0;
    if (Math.abs(this.localOffset.y) < 0.002) this.localOffset.y = 0;

    this.remoteOffset.x *= playerFactor;
    this.remoteOffset.y *= playerFactor;
    if (Math.abs(this.remoteOffset.x) < 0.002) this.remoteOffset.x = 0;
    if (Math.abs(this.remoteOffset.y) < 0.002) this.remoteOffset.y = 0;

    this.ballOffset.x *= ballFactor;
    this.ballOffset.y *= ballFactor;
    this.ballAngleOffset *= ballFactor;
    if (Math.abs(this.ballOffset.x) < 0.002) this.ballOffset.x = 0;
    if (Math.abs(this.ballOffset.y) < 0.002) this.ballOffset.y = 0;
    if (Math.abs(this.ballAngleOffset) < 0.005) this.ballAngleOffset = 0;
  }

  getRenderState(alpha: number = 1): RollbackRenderState {
    const t = Math.max(0, Math.min(1, alpha));
    const lerpNum = (a: number, b: number) => a + (b - a) * t;
    const lerpAngle = (a: number, b: number) => {
      const diff = Math.atan2(Math.sin(b - a), Math.cos(b - a));
      return a + diff * t;
    };

    return {
      local: {
        ...this.localState,
        x: lerpNum(this.prevLocalState.x, this.localState.x) + this.localOffset.x,
        y: lerpNum(this.prevLocalState.y, this.localState.y) + this.localOffset.y,
      },
      remote: {
        ...this.remoteState,
        x: lerpNum(this.prevRemoteState.x, this.remoteState.x) + this.remoteOffset.x,
        y: lerpNum(this.prevRemoteState.y, this.remoteState.y) + this.remoteOffset.y,
      },
      ball: {
        ...this.ballState,
        x: lerpNum(this.prevBallState.x, this.ballState.x) + this.ballOffset.x,
        y: lerpNum(this.prevBallState.y, this.ballState.y) + this.ballOffset.y,
        angle: lerpAngle(this.prevBallState.angle, this.ballState.angle) + this.ballAngleOffset,
      },
    };
  }

  getReconciliationError(): number {
    return this.lastReconciliationError;
  }

  getBallCorrectionDistance(): number {
    return this.lastBallCorrectionDistance;
  }

  getReplayDepth(): number {
    return this.lastReplayDepth;
  }

  wasLastCorrectionReset(): boolean {
    return this.lastWasResetCorrection;
  }

  getPendingCount(): number {
    return this.pendingInputs.length;
  }

  getIgnoredCorrections(): number {
    return this.ignoredCorrections;
  }

  destroy(): void {
    if (this.physics) {
      this.physics.destroy();
      this.physics = null;
    }
  }

  private syncLocalPlayerIntoPhysics(): void {
    if (!this.physics) return;
    const snapLocal: PlayerSnapshot = {
      slot: this.localSlot,
      sessionId: '',
      x: this.localState.x,
      y: this.localState.y,
      vx: this.localState.vx,
      vy: this.localState.vy,
      grounded: this.localState.grounded,
      facing: this.localState.facing,
      kickCooldownMs: this.localState.kickCooldownMs,
      kickAnimMs: this.localState.kickAnimMs,
      ackSeq: 0,
      connected: true,
    };
    this.physics.restorePlayerFromSnapshot(
      this.localSlot,
      snapLocal,
      this.localState.prevJumpInput,
      this.localState.prevKickInput
    );
  }

  private syncIntoPhysics(): void {
    if (!this.physics) return;
    this.syncLocalPlayerIntoPhysics();
    const snapRemote: PlayerSnapshot = {
      slot: this.remoteSlot,
      sessionId: '',
      x: this.remoteState.x,
      y: this.remoteState.y,
      vx: this.remoteState.vx,
      vy: this.remoteState.vy,
      grounded: this.remoteState.grounded,
      facing: this.remoteState.facing,
      kickCooldownMs: this.remoteState.kickCooldownMs,
      kickAnimMs: this.remoteState.kickAnimMs,
      ackSeq: 0,
      connected: true,
    };
    this.physics.restorePlayerFromSnapshot(this.remoteSlot, snapRemote, false, false);
    this.physics.setBallState(
      this.ballState.x,
      this.ballState.y,
      this.ballState.vx,
      this.ballState.vy,
      this.ballState.angle,
      this.ballState.angularVelocity,
      this.ballState.passThroughSlot ?? null
    );
  }
}
