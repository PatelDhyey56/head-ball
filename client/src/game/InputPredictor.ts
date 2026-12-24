import {
  DEFAULT_TICK_RATE_HZ,
  MAX_INPUT_HISTORY,
  PLAYER_SPAWN_X,
  PLAYER_SPAWN_Y,
  PREDICTION_MATCH_POS_THRESHOLD,
  PREDICTION_MATCH_VX_THRESHOLD,
  PREDICTION_MATCH_VY_THRESHOLD,
  RECONCILIATION_DEADZONE,
  RECONCILIATION_SNAP_THRESHOLD,
  stepPlayerKinematics,
  type KinematicsInput,
  type PlayerInputMessage,
  type PlayerKinematicsState,
  type PlayerSlot,
  type PlayerSnapshot,
} from '@headball/shared';

interface QueuedInput {
  message: PlayerInputMessage;
}

interface PredictionHistoryEntry {
  seq: number;
  state: PlayerKinematicsState;
}

function isLocalStateMatching(
  serverPlayer: PlayerSnapshot,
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

export class InputPredictor {
  private fixedDtSeconds = 1 / DEFAULT_TICK_RATE_HZ;
  private seq = 0;
  private state: PlayerKinematicsState;
  private pendingInputs: QueuedInput[] = [];
  private predictionHistory: PredictionHistoryEntry[] = [];
  private lastAckedJump = false;
  private lastAckedKick = false;
  private visualOffsetX = 0;
  private visualOffsetY = 0;
  private lastReconciliationError = 0;

  constructor(slot: PlayerSlot = 0) {
    this.state = this.createInitialState(slot);
  }

  setTickRateHz(tickRateHz: number): void {
    if (Number.isFinite(tickRateHz) && tickRateHz > 0) {
      this.fixedDtSeconds = 1 / tickRateHz;
    }
  }

  private createInitialState(slot: PlayerSlot): PlayerKinematicsState {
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

  reset(slot: PlayerSlot, snapshotPlayer?: PlayerSnapshot | null): void {
    this.pendingInputs = [];
    this.predictionHistory = [];
    this.visualOffsetX = 0;
    this.visualOffsetY = 0;
    this.lastReconciliationError = 0;
    this.lastAckedJump = false;
    this.lastAckedKick = false;

    if (snapshotPlayer) {
      this.state = {
        x: snapshotPlayer.x,
        y: snapshotPlayer.y,
        vx: snapshotPlayer.vx,
        vy: snapshotPlayer.vy,
        grounded: snapshotPlayer.grounded,
        facing: snapshotPlayer.facing,
        kickCooldownMs: snapshotPlayer.kickCooldownMs,
        kickAnimMs: snapshotPlayer.kickAnimMs,
        prevJumpInput: false,
        prevKickInput: false,
      };
    } else {
      this.state = this.createInitialState(slot);
    }
  }

  stepLocalInput(
    input: KinematicsInput,
    nowMs: number,
    canControl: boolean,
    targetTick?: number,
    viewTick?: number
  ): PlayerInputMessage | null {
    const effectiveInput: KinematicsInput = canControl
      ? input
      : { move: 0, jump: false, kick: false };

    if (!canControl) {
      return null;
    }

    this.seq += 1;
    const message: PlayerInputMessage = {
      seq: this.seq,
      move: effectiveInput.move,
      jump: effectiveInput.jump,
      kick: effectiveInput.kick,
      clientTime: Math.round(nowMs),
      ...(targetTick !== undefined ? { targetTick } : {}),
      ...(viewTick !== undefined ? { viewTick } : {}),
    };

    const stepResult = stepPlayerKinematics(this.state, effectiveInput, this.fixedDtSeconds, true);
    this.state = stepResult.state;

    this.pendingInputs.push({ message });
    if (this.pendingInputs.length > MAX_INPUT_HISTORY) {
      this.pendingInputs.shift();
    }

    this.predictionHistory.push({ seq: this.seq, state: { ...this.state } });
    if (this.predictionHistory.length > MAX_INPUT_HISTORY) {
      this.predictionHistory.shift();
    }

    return message;
  }

  reconcile(serverPlayer: PlayerSnapshot, snapImmediate: boolean = false): void {
    const matchedEntry =
      !snapImmediate && serverPlayer.ackSeq > 0
        ? this.predictionHistory.find((entry) => entry.seq === serverPlayer.ackSeq)
        : undefined;
    const localMatched =
      matchedEntry !== undefined && isLocalStateMatching(serverPlayer, matchedEntry.state);

    // Track edge state of last acknowledged input so replayed inputs keep rising-edge parity
    while (this.pendingInputs.length > 0 && this.pendingInputs[0].message.seq <= serverPlayer.ackSeq) {
      const acked = this.pendingInputs.shift()!;
      this.lastAckedJump = acked.message.jump;
      this.lastAckedKick = acked.message.kick;
    }
    while (this.predictionHistory.length > 0 && this.predictionHistory[0].seq < serverPlayer.ackSeq) {
      this.predictionHistory.shift();
    }

    if (localMatched) {
      this.lastReconciliationError = 0;
      return;
    }

    const prevX = this.state.x + this.visualOffsetX;
    const prevY = this.state.y + this.visualOffsetY;

    let reconciled: PlayerKinematicsState = {
      x: serverPlayer.x,
      y: serverPlayer.y,
      vx: serverPlayer.vx,
      vy: serverPlayer.vy,
      grounded: serverPlayer.grounded,
      facing: serverPlayer.facing,
      kickCooldownMs: serverPlayer.kickCooldownMs,
      kickAnimMs: serverPlayer.kickAnimMs,
      prevJumpInput: this.lastAckedJump,
      prevKickInput: this.lastAckedKick,
    };

    // Replay unacknowledged inputs on top of server authoritative state (without side effects)
    for (const queued of this.pendingInputs) {
      const res = stepPlayerKinematics(
        reconciled,
        {
          move: queued.message.move,
          jump: queued.message.jump,
          kick: queued.message.kick,
        },
        this.fixedDtSeconds,
        true
      );
      reconciled = res.state;
      const hist = this.predictionHistory.find((entry) => entry.seq === queued.message.seq);
      if (hist) {
        hist.state = { ...reconciled };
      }
    }

    const error = Math.hypot(reconciled.x - this.state.x, reconciled.y - this.state.y);
    this.lastReconciliationError = error;
    this.state = reconciled;

    if (snapImmediate || error > RECONCILIATION_SNAP_THRESHOLD) {
      this.visualOffsetX = 0;
      this.visualOffsetY = 0;
    } else if (error < RECONCILIATION_DEADZONE) {
      // Ignore tiny sub-1.5cm float noise during high-RTT replay to keep motion silky smooth
      this.visualOffsetX *= 0.5;
      this.visualOffsetY *= 0.5;
    } else {
      this.visualOffsetX = prevX - reconciled.x;
      this.visualOffsetY = prevY - reconciled.y;
    }
  }

  decayVisualError(dtSeconds: number): void {
    const factor = Math.exp(-13 * dtSeconds);
    this.visualOffsetX *= factor;
    this.visualOffsetY *= factor;
    if (Math.abs(this.visualOffsetX) < 0.002) this.visualOffsetX = 0;
    if (Math.abs(this.visualOffsetY) < 0.002) this.visualOffsetY = 0;
  }

  getRenderState(): {
    x: number;
    y: number;
    vx: number;
    vy: number;
    facing: -1 | 1;
    kickAnimMs: number;
    kickCooldownMs: number;
    grounded: boolean;
  } {
    return {
      x: this.state.x + this.visualOffsetX,
      y: this.state.y + this.visualOffsetY,
      vx: this.state.vx,
      vy: this.state.vy,
      facing: this.state.facing,
      kickAnimMs: this.state.kickAnimMs,
      kickCooldownMs: this.state.kickCooldownMs,
      grounded: this.state.grounded,
    };
  }

  getReconciliationError(): number {
    return this.lastReconciliationError;
  }

  getPendingCount(): number {
    return this.pendingInputs.length;
  }
}
