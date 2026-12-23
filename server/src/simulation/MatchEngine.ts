import {
  COUNTDOWN_DURATION_MS,
  DEFAULT_MATCH_DURATION_MS,
  DEFAULT_TICK_RATE_HZ,
  GOAL_PAUSE_DURATION_MS,
  INPUT_TIMEOUT_MS,
  MAX_INPUT_LEAD_TICKS,
  MAX_INPUT_RATE_PER_SEC,
  MAX_KICK_REWIND_MS,
  MAX_STATE_HISTORY,
  type EndReason,
  type MatchPhase,
  type PlayerInputMessage,
  type PlayerSlot,
  type ServerEvent,
  type WorldSnapshot,
  validatePlayerInput,
} from '@headball/shared';
import { PhysicsWorld, type PhysicsInputCommand } from './PhysicsWorld.js';

export interface PlayerEngineSlot {
  slot: PlayerSlot;
  sessionId: string;
  connected: boolean;
  lastAckSeq: number;
  lastInputAtMs: number;
  activeInput: PhysicsInputCommand;
  latchedJump: boolean;
  latchedKick: boolean;
  tickInputs: Map<number, PhysicsInputCommand>;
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
  private stateHistory: WorldSnapshot[] = [];
  private lastBallKickTick = 0;
  private lastResetTick = 0;
  private readonly maxKickRewindTicks: number;

  constructor(options: MatchEngineOptions = {}) {
    this.tickRateHz = options.tickRateHz ?? DEFAULT_TICK_RATE_HZ;
    this.tickDtMs = 1000 / this.tickRateHz;
    this.maxKickRewindTicks = Math.max(
      1,
      Math.round((MAX_KICK_REWIND_MS / 1000) * this.tickRateHz)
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
      activeInput: { move: 0, jump: false, kick: false },
      latchedJump: false,
      latchedKick: false,
      tickInputs: new Map(),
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
      entry.latchedJump = false;
      entry.latchedKick = false;
      entry.tickInputs.clear();
    } else {
      entry.lastInputAtMs = nowMs;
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
    this.lastBallKickTick = this.tick;
    this.lastResetTick = this.tick;
    this.physics.resetPositions();
    for (const slot of [0, 1] as const) {
      if (this.slots[slot]) {
        this.slots[slot]!.activeInput = { move: 0, jump: false, kick: false };
        this.slots[slot]!.latchedJump = false;
        this.slots[slot]!.latchedKick = false;
        this.slots[slot]!.tickInputs.clear();
      }
    }
  }

  resetForRematch(): void {
    this.startCountdown();
  }

  acceptInput(slot: PlayerSlot, rawInput: unknown, nowMs: number): boolean {
    const entry = this.slots[slot];
    if (!entry) return false;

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

    // Ignore stale or duplicate sequence numbers
    if (validated.seq <= entry.lastAckSeq) {
      return false;
    }

    entry.lastAckSeq = validated.seq;
    entry.lastInputAtMs = nowMs;
    const cmd: PhysicsInputCommand = {
      move: validated.move,
      jump: validated.jump,
      kick: validated.kick,
      ...(validated.viewTick !== undefined ? { viewTick: validated.viewTick } : {}),
    };
    entry.activeInput = cmd;

    // Schedule into bounded tick window if targetTick is provided; preserve sequential bursts without
    // overwriting earlier queued ticks, while executing immediately on nextTick when queue is empty
    if (validated.targetTick !== undefined && this.phase === 'PLAYING') {
      const nextTick = this.tick + 1;
      const maxTick = this.tick + MAX_INPUT_LEAD_TICKS;

      let minOrderedTick = nextTick;
      let hasFutureQueued = false;
      for (const tickKey of entry.tickInputs.keys()) {
        if (tickKey <= this.tick) {
          entry.tickInputs.delete(tickKey);
        } else {
          hasFutureQueued = true;
          if (tickKey >= minOrderedTick) {
            minOrderedTick = tickKey + 1;
          }
        }
      }

      let scheduledTick = Math.max(nextTick, Math.min(maxTick, validated.targetTick));
      if (!hasFutureQueued && scheduledTick > nextTick) {
        scheduledTick = nextTick;
      } else if (scheduledTick < minOrderedTick) {
        scheduledTick = Math.min(maxTick, minOrderedTick);
      }

      const existing = entry.tickInputs.get(scheduledTick);
      entry.tickInputs.set(scheduledTick, {
        move: cmd.move,
        jump: (existing?.jump ?? false) || cmd.jump,
        kick: (existing?.kick ?? false) || cmd.kick,
        viewTick: cmd.viewTick ?? existing?.viewTick,
      });
    } else {
      // Latch rising-edge taps so rapid jump/kick taps between server ticks are never lost without delaying move
      if (validated.jump) entry.latchedJump = true;
      if (validated.kick) entry.latchedKick = true;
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
          this.lastBallKickTick = this.tick;
          this.lastResetTick = this.tick;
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

    const physOut = this.physics.step(inputs, !this.goalAwardedThisRound, (viewTick) =>
      this.resolveLagCompensatedBall(viewTick)
    );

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

    // Record bounded authoritative state history ring
    this.stateHistory.push(this.buildSnapshot(nowMs));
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
    return this.stateHistory.find((s) => s.tick === targetTick) ?? null;
  }

  private resolveLagCompensatedBall(viewTick: number): { x: number; y: number } | null {
    if (this.phase !== 'PLAYING' || this.goalAwardedThisRound) {
      return null;
    }
    if (
      viewTick >= this.tick ||
      this.tick - viewTick > this.maxKickRewindTicks ||
      viewTick < this.lastResetTick ||
      viewTick < this.lastBallKickTick
    ) {
      return null;
    }
    const snap = this.getSnapshotAtTick(viewTick);
    if (!snap || snap.phase !== 'PLAYING') {
      return null;
    }
    return { x: snap.ball.x, y: snap.ball.y };
  }

  private resolvePlayerInput(slot: PlayerSlot, nowMs: number): PhysicsInputCommand {
    const entry = this.slots[slot];
    if (!entry || !entry.connected) {
      return { move: 0, jump: false, kick: false };
    }

    // Discard any expired tick-targeted entries from past ticks
    for (const tickKey of entry.tickInputs.keys()) {
      if (tickKey < this.tick) {
        entry.tickInputs.delete(tickKey);
      }
    }

    const scheduled = entry.tickInputs.get(this.tick);
    if (scheduled) {
      entry.tickInputs.delete(this.tick);
      entry.activeInput = scheduled;
      const jump = scheduled.jump || entry.latchedJump;
      const kick = scheduled.kick || entry.latchedKick;
      entry.latchedJump = false;
      entry.latchedKick = false;
      return {
        move: scheduled.move,
        jump,
        kick,
        ...(scheduled.viewTick !== undefined ? { viewTick: scheduled.viewTick } : {}),
      };
    }

    // Stop movement if input expired (e.g., network hiccup / stale held state)
    if (nowMs - entry.lastInputAtMs > INPUT_TIMEOUT_MS) {
      entry.activeInput.move = 0;
      entry.activeInput.jump = false;
      entry.activeInput.kick = false;
      entry.latchedJump = false;
      entry.latchedKick = false;
    }
    const jump = entry.activeInput.jump || entry.latchedJump;
    const kick = entry.activeInput.kick || entry.latchedKick;
    const viewTick = kick ? entry.activeInput.viewTick : undefined;
    entry.activeInput.viewTick = undefined;
    entry.latchedJump = false;
    entry.latchedKick = false;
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

  buildSnapshot(serverTime: number, tickDurationMs?: number, droppedTicks?: number): WorldSnapshot {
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
    };
  }

  destroy(): void {
    this.physics.destroy();
  }
}
