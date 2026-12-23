import {
  COUNTDOWN_DURATION_MS,
  DEFAULT_MATCH_DURATION_MS,
  DEFAULT_TICK_RATE_HZ,
  GOAL_PAUSE_DURATION_MS,
  INPUT_TIMEOUT_MS,
  MAX_ACTION_AGE_MS,
  MAX_INPUT_LEAD_TICKS,
  MAX_INPUT_RATE_PER_SEC,
  MAX_KICK_REWIND_MS,
  MAX_SEEN_ACTION_IDS,
  MAX_STATE_HISTORY,
  type EndReason,
  type LagCompensatedBallLookup,
  type MatchPhase,
  type PlayerActionMessage,
  type PlayerActionType,
  type PlayerInputMessage,
  type PlayerSlot,
  type ServerEvent,
  type ServerSimTelemetry,
  type WorldSnapshot,
  validatePlayerAction,
  validatePlayerInput,
} from '@headball/shared';
import { PhysicsWorld, type PhysicsInputCommand } from './PhysicsWorld.js';

interface QueuedAction {
  type: PlayerActionType;
  scheduledTick: number;
  viewTick?: number;
}

interface StateHistoryEntry {
  snapshot: WorldSnapshot;
  resetGeneration: number;
}

export interface PlayerEngineSlot {
  slot: PlayerSlot;
  sessionId: string;
  connected: boolean;
  lastAckSeq: number;
  lastInputAtMs: number;
  lastInputAgeMs: number;
  activeInput: PhysicsInputCommand;
  lastContinuousJump: boolean;
  lastContinuousKick: boolean;
  latchedJump: boolean;
  latchedKick: boolean;
  latchedViewTick?: number;
  pendingActions: QueuedAction[];
  seenActionOrder: number[];
  seenActionSet: Set<number>;
  rateWindowStartMs: number;
  rateCount: number;
}

export interface MatchEngineOptions {
  tickRateHz?: number;
  matchDurationMs?: number;
  countdownDurationMs?: number;
  goalPauseDurationMs?: number;
}

export interface EngineTickResult {
  events: ServerEvent[];
  phaseChanged: boolean;
  matchEnded: boolean;
}

export class MatchEngine {
  readonly physics: PhysicsWorld;
  readonly tickRateHz: number;
  readonly tickDtMs: number;
  readonly matchDurationMs: number;
  readonly countdownDurationMs: number;
  readonly goalPauseDurationMs: number;

  tick = 0;
  phase: MatchPhase = 'WAITING';
  timeRemainingMs: number;
  countdownMs = 0;
  goalPauseMs = 0;
  scores: [number, number] = [0, 0];
  winnerSlot: PlayerSlot | -1 = -1;
  endReason: EndReason = 'NONE';
  pausedForDisconnect = false;

  private nextEventId = 1;
  private slots: [PlayerEngineSlot | null, PlayerEngineSlot | null] = [null, null];
  private goalAwardedThisRound = false;
  private stateHistory: StateHistoryEntry[] = [];
  private resetGeneration = 1;
  private lastBallKickTick = 0;
  private lastBallTouchTickBySlot: [number, number] = [0, 0];
  private lastResetTick = 0;
  private readonly maxKickRewindTicks: number;
  private readonly maxActionAgeTicks: number;
  private kickAcceptedCount = 0;
  private kickRejectedCount = 0;
  private kickPostTouchInvalidatedCount = 0;

  constructor(options: MatchEngineOptions = {}) {
    this.tickRateHz = options.tickRateHz ?? DEFAULT_TICK_RATE_HZ;
    this.tickDtMs = 1000 / this.tickRateHz;
    this.maxKickRewindTicks = Math.max(
      1,
      Math.round((MAX_KICK_REWIND_MS / 1000) * this.tickRateHz)
    );
    this.maxActionAgeTicks = Math.max(
      this.maxKickRewindTicks,
      Math.round((MAX_ACTION_AGE_MS / 1000) * this.tickRateHz)
    );
    this.matchDurationMs = options.matchDurationMs ?? DEFAULT_MATCH_DURATION_MS;
    this.countdownDurationMs = options.countdownDurationMs ?? COUNTDOWN_DURATION_MS;
    this.goalPauseDurationMs = options.goalPauseDurationMs ?? GOAL_PAUSE_DURATION_MS;
    this.timeRemainingMs = this.matchDurationMs;
    this.physics = new PhysicsWorld(this.tickRateHz);
  }

  assignPlayer(slot: PlayerSlot, sessionId: string, nowMs: number): void {
    this.slots[slot] = {
      slot,
      sessionId,
      connected: true,
      lastAckSeq: 0,
      lastInputAtMs: nowMs,
      lastInputAgeMs: 0,
      activeInput: { move: 0, jump: false, kick: false },
      lastContinuousJump: false,
      lastContinuousKick: false,
      latchedJump: false,
      latchedKick: false,
      pendingActions: [],
      seenActionOrder: [],
      seenActionSet: new Set(),
      rateWindowStartMs: nowMs,
      rateCount: 0,
    };
  }

  setPlayerConnected(slot: PlayerSlot, connected: boolean, nowMs: number): void {
    const entry = this.slots[slot];
    if (!entry) return;
    entry.connected = connected;
    if (!connected) {
      entry.activeInput = { move: 0, jump: false, kick: false };
      entry.lastContinuousJump = false;
      entry.lastContinuousKick = false;
      entry.latchedJump = false;
      entry.latchedKick = false;
      entry.latchedViewTick = undefined;
      entry.pendingActions = [];
    } else {
      entry.lastInputAtMs = nowMs;
      this.resetGeneration += 1;
      this.lastResetTick = this.tick;
    }
    this.pausedForDisconnect = this.isAnyActivePlayerDisconnected();
  }

  clearPlayer(slot: PlayerSlot): void {
    this.slots[slot] = null;
    this.pausedForDisconnect = this.isAnyActivePlayerDisconnected();
  }

  private isAnyActivePlayerDisconnected(): boolean {
    if (this.phase === 'WAITING' || this.phase === 'ENDED') {
      return false;
    }
    return Boolean((this.slots[0] && !this.slots[0].connected) || (this.slots[1] && !this.slots[1].connected));
  }

  startCountdown(): void {
    this.phase = 'COUNTDOWN';
    this.countdownMs = this.countdownDurationMs;
    this.timeRemainingMs = this.matchDurationMs;
    this.goalPauseMs = 0;
    this.scores = [0, 0];
    this.winnerSlot = -1;
    this.endReason = 'NONE';
    this.goalAwardedThisRound = false;
    this.pausedForDisconnect = false;
    this.stateHistory = [];
    this.resetGeneration += 1;
    this.lastBallKickTick = this.tick;
    this.lastBallTouchTickBySlot = [this.tick, this.tick];
    this.lastResetTick = this.tick;
    this.kickAcceptedCount = 0;
    this.kickRejectedCount = 0;
    this.kickPostTouchInvalidatedCount = 0;
    this.physics.resetPositions();
    for (const slot of [0, 1] as const) {
      if (this.slots[slot]) {
        const s = this.slots[slot]!;
        s.activeInput = { move: 0, jump: false, kick: false };
        s.lastContinuousJump = false;
        s.lastContinuousKick = false;
        s.latchedJump = false;
        s.latchedKick = false;
        s.latchedViewTick = undefined;
        s.pendingActions = [];
      }
    }
  }

  resetForRematch(): void {
    this.startCountdown();
  }

  /**
   * Accepts continuous player state (move + jump held) and coalesces superseded
   * movement states when multiple messages arrive in a TCP burst, while latching
   * discrete action edges so a trailing movement packet cannot erase a jump/kick.
   */
  acceptInput(slot: PlayerSlot, rawInput: unknown, nowMs: number): boolean {
    const entry = this.slots[slot];
    if (!entry || !entry.connected || this.phase === 'ENDED') return false;

    const validated: PlayerInputMessage | null = validatePlayerInput(rawInput);
    if (!validated) return false;

    // Rate limiting per client
    if (nowMs - entry.rateWindowStartMs >= 1000) {
      entry.rateWindowStartMs = nowMs;
      entry.rateCount = 0;
    }
    entry.rateCount += 1;
    if (entry.rateCount > MAX_INPUT_RATE_PER_SEC) {
      return false;
    }

    // Extract redundant UDP discrete actions BEFORE rejecting out-of-order seq numbers so an
    // earlier input arriving slightly after a newer packet still delivers its jump/kick cleanly
    if (this.phase === 'PLAYING' && !this.pausedForDisconnect) {
      if (validated.recentActions && validated.recentActions.length > 0) {
        for (const rec of validated.recentActions) {
          if (this.rememberActionId(entry, rec.actionId)) {
            if (rec.type === 'JUMP_PRESS') {
              entry.latchedJump = true;
            } else if (rec.type === 'KICK') {
              entry.latchedKick = true;
              if (rec.viewTick !== undefined) {
                entry.latchedViewTick = rec.viewTick;
              }
            }
          }
        }
      }
      if (
        validated.jumpActionId !== undefined &&
        this.rememberActionId(entry, validated.jumpActionId)
      ) {
        entry.latchedJump = true;
      }
      if (
        validated.kickActionId !== undefined &&
        this.rememberActionId(entry, validated.kickActionId)
      ) {
        entry.latchedKick = true;
        if (validated.viewTick !== undefined) {
          entry.latchedViewTick = validated.viewTick;
        }
      }
    }

    // Ignore stale or duplicate sequence numbers for continuous movement state
    if (validated.seq <= entry.lastAckSeq) {
      return false;
    }

    entry.lastAckSeq = validated.seq;
    entry.lastInputAtMs = nowMs;

    if (validated.targetTick !== undefined) {
      const clampedTarget = Math.min(this.tick + MAX_INPUT_LEAD_TICKS, validated.targetTick);
      entry.lastInputAgeMs = Math.max(0, Math.round((this.tick - clampedTarget) * this.tickDtMs));
    }

    // Coalesce continuous movement/hold state to newest valid state
    entry.activeInput = {
      move: validated.move,
      jump: validated.jump,
      kick: validated.kick,
      ...(validated.viewTick !== undefined ? { viewTick: validated.viewTick } : {}),
    };

    // Preserve rising-edge discrete transitions inside bursts unless already processed via actionId
    if (this.phase === 'PLAYING' && !this.pausedForDisconnect) {
      if (
        validated.jump &&
        !entry.lastContinuousJump &&
        validated.jumpActionId === undefined
      ) {
        entry.latchedJump = true;
      }
      if (
        validated.kick &&
        !entry.lastContinuousKick &&
        validated.kickActionId === undefined
      ) {
        entry.latchedKick = true;
        if (validated.viewTick !== undefined) {
          entry.latchedViewTick = validated.viewTick;
        }
      }
    }
    entry.lastContinuousJump = validated.jump;
    entry.lastContinuousKick = validated.kick;
    return true;
  }

  /**
   * Accepts an independently identifiable discrete player action (KICK or JUMP_PRESS),
   * deduplicated by actionId and validated against active phase bounds.
   */
  acceptAction(slot: PlayerSlot, rawAction: unknown, nowMs: number): boolean {
    const entry = this.slots[slot];
    if (!entry || !entry.connected || this.phase !== 'PLAYING' || this.pausedForDisconnect) {
      return false;
    }

    const validated: PlayerActionMessage | null = validatePlayerAction(rawAction);
    if (!validated) return false;

    if (nowMs - entry.rateWindowStartMs >= 1000) {
      entry.rateWindowStartMs = nowMs;
      entry.rateCount = 0;
    }
    entry.rateCount += 1;
    if (entry.rateCount > MAX_INPUT_RATE_PER_SEC) {
      return false;
    }

    // Reject if explicit future clientTick scheduling is wildly out of bounds
    if (
      validated.clientTick !== undefined &&
      (this.tick - validated.clientTick > this.maxActionAgeTicks ||
        validated.clientTick - this.tick > MAX_INPUT_LEAD_TICKS)
    ) {
      return false;
    }

    if (!this.rememberActionId(entry, validated.actionId)) {
      return false;
    }

    entry.lastInputAtMs = nowMs;
    const nextTick = this.tick + 1;
    const maxLeadTick = this.tick + MAX_INPUT_LEAD_TICKS;
    const scheduledTick =
      validated.clientTick !== undefined
        ? Math.max(nextTick, Math.min(maxLeadTick, validated.clientTick))
        : nextTick;

    entry.pendingActions.push({
      type: validated.type,
      scheduledTick,
      ...(validated.viewTick !== undefined ? { viewTick: validated.viewTick } : {}),
    });
    if (entry.pendingActions.length > 16) {
      entry.pendingActions.shift();
    }
    return true;
  }

  private rememberActionId(entry: PlayerEngineSlot, actionId: number): boolean {
    if (entry.seenActionSet.has(actionId)) {
      return false;
    }
    entry.seenActionSet.add(actionId);
    entry.seenActionOrder.push(actionId);
    if (entry.seenActionOrder.length > MAX_SEEN_ACTION_IDS) {
      const oldestId = entry.seenActionOrder.shift()!;
      entry.seenActionSet.delete(oldestId);
    }
    return true;
  }

  forfeit(forfeitingSlot: PlayerSlot): ServerEvent {
    const winnerSlot: PlayerSlot = forfeitingSlot === 0 ? 1 : 0;
    this.phase = 'ENDED';
    this.winnerSlot = winnerSlot;
    this.endReason = 'FORFEIT';
    this.pausedForDisconnect = false;

    return {
      id: this.nextEventId++,
      type: 'MATCH_ENDED',
      tick: this.tick,
      winnerSlot,
      reason: 'FORFEIT',
      scores: [...this.scores] as [number, number],
    };
  }

  stepTick(nowMs: number): EngineTickResult {
    const events: ServerEvent[] = [];
    const initialPhase = this.phase;

    if (this.phase === 'WAITING' || this.phase === 'ENDED') {
      return { events, phaseChanged: false, matchEnded: false };
    }

    if (this.pausedForDisconnect) {
      return { events, phaseChanged: false, matchEnded: false };
    }

    this.tick += 1;

    // Countdown before kickoff
    if (this.phase === 'COUNTDOWN') {
      this.countdownMs = Math.max(0, this.countdownMs - this.tickDtMs);
      if (this.countdownMs <= 0) {
        this.phase = 'PLAYING';
        this.goalAwardedThisRound = false;
        events.push({
          id: this.nextEventId++,
          type: 'MATCH_STARTED',
          tick: this.tick,
        });
      }
      return {
        events,
        phaseChanged: this.phase !== initialPhase,
        matchEnded: false,
      };
    }

    // Goal pause between goal scored and kickoff reset
    if (this.phase === 'GOAL_PAUSE') {
      // Keep stepping physics gently without scoring again
      const idleInputs: [PhysicsInputCommand, PhysicsInputCommand] = [
        { move: 0, jump: false, kick: false },
        { move: 0, jump: false, kick: false },
      ];
      this.physics.step(idleInputs, false);

      let matchEnded = false;
      this.goalPauseMs = Math.max(0, this.goalPauseMs - this.tickDtMs);
      if (this.goalPauseMs <= 0) {
        if (this.timeRemainingMs <= 0) {
          events.push(this.concludeTimeUp());
          matchEnded = true;
        } else {
          this.phase = 'PLAYING';
          this.goalAwardedThisRound = false;
          this.physics.resetPositions();
          this.resetGeneration += 1;
          this.lastBallKickTick = this.tick;
          this.lastBallTouchTickBySlot = [this.tick, this.tick];
          this.lastResetTick = this.tick;
          for (const slot of [0, 1] as const) {
            if (this.slots[slot]) {
              this.slots[slot]!.pendingActions = [];
              this.slots[slot]!.latchedJump = false;
              this.slots[slot]!.latchedKick = false;
              this.slots[slot]!.latchedViewTick = undefined;
            }
          }
        }
      }

      return {
        events,
        phaseChanged: this.phase !== initialPhase,
        matchEnded,
      };
    }

    // PLAYING phase
    const inputs: [PhysicsInputCommand, PhysicsInputCommand] = [
      this.resolvePlayerInput(0, nowMs),
      this.resolvePlayerInput(1, nowMs),
    ];

    const physOut = this.physics.step(inputs, !this.goalAwardedThisRound, (viewTick, slot) =>
      this.resolveLagCompensatedBall(viewTick, slot)
    );

    for (const attempt of physOut.kickAttempts) {
      if (attempt.accepted) {
        this.kickAcceptedCount += 1;
      } else {
        this.kickRejectedCount += 1;
        if (attempt.reason === 'POST_TOUCH_INVALIDATED') {
          this.kickPostTouchInvalidatedCount += 1;
        }
      }
    }

    for (const touchedSlot of physOut.touchedSlots) {
      this.lastBallTouchTickBySlot[touchedSlot] = this.tick;
    }

    for (const jumpedSlot of physOut.jumpedSlots) {
      events.push({
        id: this.nextEventId++,
        type: 'PLAYER_JUMPED',
        tick: this.tick,
        slot: jumpedSlot,
      });
    }

    if (physOut.kickedSlots.length > 0) {
      this.lastBallKickTick = this.tick;
    }
    for (const kicked of physOut.kickedSlots) {
      this.lastBallTouchTickBySlot[kicked.slot] = this.tick;
      events.push({
        id: this.nextEventId++,
        type: 'BALL_KICKED',
        tick: this.tick,
        slot: kicked.slot,
        power: kicked.power,
      });
    }

    if (physOut.scoringSlot !== null && !this.goalAwardedThisRound) {
      this.goalAwardedThisRound = true;
      this.scores[physOut.scoringSlot] += 1;
      this.phase = 'GOAL_PAUSE';
      this.goalPauseMs = this.goalPauseDurationMs;
      events.push({
        id: this.nextEventId++,
        type: 'GOAL_SCORED',
        tick: this.tick,
        scoringSlot: physOut.scoringSlot,
        scores: [...this.scores] as [number, number],
      });
    }

    let matchEnded = false;
    // Advance match clock only while PLAYING
    if (this.phase === 'PLAYING') {
      this.timeRemainingMs = Math.max(0, this.timeRemainingMs - this.tickDtMs);
      if (this.timeRemainingMs <= 0) {
        events.push(this.concludeTimeUp());
        matchEnded = true;
      }
    }

    // Record bounded authoritative state history ring with segment generation
    this.stateHistory.push({
      snapshot: this.buildSnapshot(nowMs),
      resetGeneration: this.resetGeneration,
    });
    if (this.stateHistory.length > MAX_STATE_HISTORY) {
      this.stateHistory.shift();
    }

    return {
      events,
      phaseChanged: this.phase !== initialPhase,
      matchEnded,
    };
  }

  getHistoryLength(): number {
    return this.stateHistory.length;
  }

  getSnapshotAtTick(targetTick: number): WorldSnapshot | null {
    return this.stateHistory.find((entry) => entry.snapshot.tick === targetTick)?.snapshot ?? null;
  }

  getKickStats(): {
    kickAccepted: number;
    kickRejected: number;
    kickPostTouchInvalidated: number;
  } {
    return {
      kickAccepted: this.kickAcceptedCount,
      kickRejected: this.kickRejectedCount,
      kickPostTouchInvalidated: this.kickPostTouchInvalidatedCount,
    };
  }

  getInputMetrics(): { inputAgeMs: number; inputQueueDepth: number } {
    let maxAge = 0;
    let totalDepth = 0;
    for (const entry of this.slots) {
      if (!entry || !entry.connected) continue;
      if (entry.lastInputAgeMs > maxAge) maxAge = entry.lastInputAgeMs;
      totalDepth += entry.pendingActions.length;
    }
    return {
      inputAgeMs: maxAge,
      inputQueueDepth: totalDepth,
    };
  }

  private resolveLagCompensatedBall(
    viewTick: number,
    kickerSlot: PlayerSlot
  ): LagCompensatedBallLookup {
    if (this.phase !== 'PLAYING' || this.goalAwardedThisRound) {
      return { ball: null, reason: 'INACTIVE_PHASE' };
    }
    if (viewTick >= this.tick || this.tick - viewTick > this.maxKickRewindTicks) {
      return { ball: null, reason: 'OUT_OF_REWIND_WINDOW' };
    }
    if (viewTick < this.lastResetTick) {
      return { ball: null, reason: 'SEGMENT_BOUNDARY' };
    }

    const otherSlot: PlayerSlot = kickerSlot === 0 ? 1 : 0;
    if (
      this.lastBallKickTick > viewTick ||
      this.lastBallTouchTickBySlot[otherSlot] > viewTick
    ) {
      return { ball: null, reason: 'POST_TOUCH_INVALIDATED' };
    }

    const entry = this.stateHistory.find((item) => item.snapshot.tick === viewTick);
    if (
      !entry ||
      entry.resetGeneration !== this.resetGeneration ||
      entry.snapshot.phase !== 'PLAYING'
    ) {
      return { ball: null, reason: 'SEGMENT_BOUNDARY' };
    }
    return {
      ball: { x: entry.snapshot.ball.x, y: entry.snapshot.ball.y },
    };
  }

  private resolvePlayerInput(slot: PlayerSlot, nowMs: number): PhysicsInputCommand {
    const entry = this.slots[slot];
    if (!entry || !entry.connected) {
      return { move: 0, jump: false, kick: false };
    }

    // Stop movement if continuous input expired (e.g., network hiccup / stale held state)
    if (nowMs - entry.lastInputAtMs > INPUT_TIMEOUT_MS) {
      entry.activeInput.move = 0;
      entry.activeInput.jump = false;
      entry.activeInput.kick = false;
      entry.lastContinuousJump = false;
      entry.lastContinuousKick = false;
      entry.latchedJump = false;
      entry.latchedKick = false;
      entry.latchedViewTick = undefined;
    }

    let actionJump = false;
    let actionKick = false;
    let actionViewTick: number | undefined;
    if (entry.pendingActions.length > 0) {
      const remaining: QueuedAction[] = [];
      for (const action of entry.pendingActions) {
        if (action.scheduledTick <= this.tick) {
          if (action.type === 'JUMP_PRESS') {
            actionJump = true;
          } else if (action.type === 'KICK') {
            actionKick = true;
            if (action.viewTick !== undefined) {
              actionViewTick = action.viewTick;
            }
          }
        } else {
          remaining.push(action);
        }
      }
      entry.pendingActions = remaining;
    }

    const jump = entry.activeInput.jump || entry.latchedJump || actionJump;
    const kick = entry.activeInput.kick || entry.latchedKick || actionKick;
    const viewTick = kick
      ? actionViewTick ?? entry.latchedViewTick ?? entry.activeInput.viewTick
      : undefined;

    entry.activeInput.viewTick = undefined;
    entry.latchedJump = false;
    entry.latchedKick = false;
    entry.latchedViewTick = undefined;
    return {
      move: entry.activeInput.move,
      jump,
      kick,
      ...(viewTick !== undefined ? { viewTick } : {}),
    };
  }

  private concludeTimeUp(): ServerEvent {
    this.phase = 'ENDED';
    this.endReason = 'TIME_UP';
    if (this.scores[0] > this.scores[1]) {
      this.winnerSlot = 0;
    } else if (this.scores[1] > this.scores[0]) {
      this.winnerSlot = 1;
    } else {
      this.winnerSlot = -1; // Draw
    }
    return {
      id: this.nextEventId++,
      type: 'MATCH_ENDED',
      tick: this.tick,
      winnerSlot: this.winnerSlot,
      reason: 'TIME_UP',
      scores: [...this.scores] as [number, number],
    };
  }

  buildSnapshot(
    serverTime: number,
    tickDurationMs?: number,
    droppedTicks?: number,
    extraTelemetry?: Partial<ServerSimTelemetry>
  ): WorldSnapshot {
    const buildPlayerSnap = (slot: PlayerSlot) => {
      const meta = this.slots[slot];
      if (!meta) return null;
      const k = this.physics.getPlayerState(slot);
      return {
        slot,
        sessionId: meta.sessionId,
        x: Number(k.x.toFixed(4)),
        y: Number(k.y.toFixed(4)),
        vx: Number(k.vx.toFixed(4)),
        vy: Number(k.vy.toFixed(4)),
        grounded: k.grounded,
        facing: k.facing,
        move: meta.activeInput.move,
        kickCooldownMs: Math.round(k.kickCooldownMs),
        kickAnimMs: Math.round(k.kickAnimMs),
        ackSeq: meta.lastAckSeq,
        connected: meta.connected,
      };
    };

    const ball = this.physics.getBallState();
    const inputMetrics = this.getInputMetrics();
    const simTelemetry: ServerSimTelemetry | undefined =
      tickDurationMs !== undefined || extraTelemetry !== undefined
        ? {
            tickDurationMs: tickDurationMs ?? extraTelemetry?.tickDurationMs ?? 0,
            loopLatenessMs: extraTelemetry?.loopLatenessMs ?? 0,
            debtMs: extraTelemetry?.debtMs ?? 0,
            stepsPerIteration: extraTelemetry?.stepsPerIteration ?? 0,
            overloadCount: extraTelemetry?.overloadCount ?? 0,
            droppedTicks: droppedTicks ?? extraTelemetry?.droppedTicks ?? 0,
            inputAgeMs: inputMetrics.inputAgeMs,
            inputQueueDepth: inputMetrics.inputQueueDepth,
            kickAccepted: this.kickAcceptedCount,
            kickRejected: this.kickRejectedCount,
            kickPostTouchInvalidated: this.kickPostTouchInvalidatedCount,
          }
        : undefined;

    return {
      tick: this.tick,
      serverTime,
      phase: this.phase,
      timeRemainingMs: Math.round(this.timeRemainingMs),
      countdownMs: Math.round(this.countdownMs),
      scores: [this.scores[0], this.scores[1]],
      players: [buildPlayerSnap(0), buildPlayerSnap(1)],
      ball: {
        x: Number(ball.x.toFixed(4)),
        y: Number(ball.y.toFixed(4)),
        vx: Number(ball.vx.toFixed(4)),
        vy: Number(ball.vy.toFixed(4)),
        angle: Number(ball.angle.toFixed(4)),
        angularVelocity: Number(ball.angularVelocity.toFixed(4)),
        ...(ball.passThroughSlot !== null ? { passThroughSlot: ball.passThroughSlot } : {}),
      },
      pausedForDisconnect: this.pausedForDisconnect,
      tickDurationMs,
      droppedTicks,
      ...(simTelemetry ? { simTelemetry } : {}),
    };
  }

  destroy(): void {
    this.physics.destroy();
  }
}
