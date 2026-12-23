import {
  BALL_ANGULAR_DAMPING,
  BALL_LINEAR_DAMPING,
  BALL_MASS,
  BALL_MAX_SPEED,
  BALL_RADIUS,
  BALL_RESTITUTION,
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  CEILING_Y,
  COUNTDOWN_DURATION_MS,
  CROSSBAR_RADIUS,
  DEFAULT_MATCH_DURATION_MS,
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  GOAL_PAUSE_DURATION_MS,
  GOAL_TOP_Y,
  GROUND_Y,
  KICK_RANGE,
  LEFT_ARENA_WALL_X,
  PITCH_LEFT_X,
  PITCH_RIGHT_X,
  PLAYER_HALF_HEIGHT,
  PLAYER_MAX_X,
  PLAYER_MIN_X,
  PLAYER_RADIUS,
  PLAYER_SPAWN_X,
  PLAYER_SPAWN_Y,
  RIGHT_ARENA_WALL_X,
  GRAVITY,
  PhysicsWorld,
  computeKickImpulse,
  isRapierInitialized,
  sanitizeNickname,
  stepPlayerKinematics,
  type BallSnapshot,
  type EndReason,
  type KinematicsInput,
  type MatchPhase,
  type NetworkTransportMode,
  type PlayerActionMessage,
  type PlayerInputMessage,
  type PlayerKinematicsState,
  type PlayerSlot,
  type RoomCreateConfig,
  type ServerEvent,
} from '@headball/shared';
import type { NetworkImpairmentConfig } from '../network/NetworkImpairment.js';
import type { GameTransport, RoomSessionInfo, TransportHandlers } from '../network/TransportAdapter.js';

export type BotDifficulty = 'easy' | 'medium' | 'hard';

export interface PracticeStartOptions {
  nickname: string;
  playerSlot: PlayerSlot;
  difficulty: BotDifficulty;
  matchDurationMs?: number;
  tickRateHz?: number;
  snapshotRateHz?: number;
}

interface BotState {
  decisionCounter: number;
  cachedMove: -1 | 0 | 1;
  cachedJump: boolean;
  cachedKick: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function makeInitialPlayer(slot: PlayerSlot): PlayerKinematicsState {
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

/**
 * 100% offline client-authoritative Practice Mode transport with 2D ball/goal physics
 * and a difficulty-scaled AI bot opponent (Messi vs Ronaldo).
 */
export class LocalPracticeTransport implements GameTransport {
  private handlers: TransportHandlers = {};
  private rafId: number | null = null;
  private timerId: number | null = null;
  private impairment: NetworkImpairmentConfig = {
    enabled: false,
    latencyMs: 0,
    jitterMs: 0,
    dropSnapshotPct: 0,
  };

  private tickRateHz = DEFAULT_TICK_RATE_HZ;
  private snapshotRateHz = DEFAULT_SNAPSHOT_RATE_HZ;
  private matchDurationMs = DEFAULT_MATCH_DURATION_MS;
  private tickDtMs = 1000 / DEFAULT_TICK_RATE_HZ;
  private ticksPerSnapshot = 2;

  private playerSlot: PlayerSlot = 0;
  private botSlot: PlayerSlot = 1;
  private difficulty: BotDifficulty = 'medium';
  private nicknames: [string, string] = ['Messi', 'Ronaldo (Bot)'];

  private tick = 0;
  private ticksSinceSnapshot = 0;
  private nextEventId = 1;
  private phase: MatchPhase = 'COUNTDOWN';
  private countdownMs = COUNTDOWN_DURATION_MS;
  private goalPauseMs = 0;
  private timeRemainingMs = DEFAULT_MATCH_DURATION_MS;
  private scores: [number, number] = [0, 0];
  private winnerSlot: PlayerSlot | -1 = -1;
  private endReason: EndReason = 'NONE';
  private goalAwardedThisRound = false;

  private players: [PlayerKinematicsState, PlayerKinematicsState] = [
    makeInitialPlayer(0),
    makeInitialPlayer(1),
  ];
  private ball: BallSnapshot = {
    x: BALL_SPAWN_X,
    y: BALL_SPAWN_Y,
    vx: 0,
    vy: 0,
    angle: 0,
    angularVelocity: 0,
  };

  private localAckSeq = 0;
  private lastQueuedSeq = 0;
  private seenActionIds = new Set<number>();
  private pendingLocalInputs: PlayerInputMessage[] = [];
  private localInput: KinematicsInput = { move: 0, jump: false, kick: false };
  private latchedLocalJump = false;
  private latchedLocalKick = false;
  private botState: BotState = {
    decisionCounter: 0,
    cachedMove: 0,
    cachedJump: false,
    cachedKick: false,
  };

  private lastLoopPerfMs = 0;
  private accumulatorMs = 0;
  private physics: PhysicsWorld | null = null;

  setHandlers(handlers: TransportHandlers): void {
    this.handlers = handlers;
  }

  setImpairmentConfig(config: Partial<NetworkImpairmentConfig>): void {
    this.impairment = { ...this.impairment, ...config };
  }

  getImpairmentConfig(): NetworkImpairmentConfig {
    return { ...this.impairment };
  }

  hasStoredSession(): { roomCode: string } | null {
    return null;
  }

  clearStoredSession(): void {}

  getTransportMode(): NetworkTransportMode {
    return 'LOCAL_PRACTICE';
  }

  async createRoom(_nickname: string, _config?: RoomCreateConfig): Promise<RoomSessionInfo> {
    throw new Error('Use startPractice for local bot matches.');
  }

  async joinRoomByCode(): Promise<RoomSessionInfo> {
    throw new Error('Use startPractice for local bot matches.');
  }

  async reconnectStoredSession(): Promise<RoomSessionInfo | null> {
    return null;
  }

  startPractice(options: PracticeStartOptions): RoomSessionInfo {
    this.stopLoop();

    this.tickRateHz = options.tickRateHz ?? DEFAULT_TICK_RATE_HZ;
    this.snapshotRateHz = Math.min(
      this.tickRateHz,
      options.snapshotRateHz ?? this.tickRateHz
    );
    this.matchDurationMs = options.matchDurationMs ?? DEFAULT_MATCH_DURATION_MS;
    this.tickDtMs = 1000 / this.tickRateHz;
    this.ticksPerSnapshot = Math.max(1, Math.round(this.tickRateHz / this.snapshotRateHz));

    this.playerSlot = options.playerSlot;
    this.botSlot = options.playerSlot === 0 ? 1 : 0;
    this.difficulty = options.difficulty;

    const cleanName = sanitizeNickname(options.nickname);
    const botLabel = `Bot (${options.difficulty[0].toUpperCase()}${options.difficulty.slice(1)})`;
    this.nicknames =
      this.playerSlot === 0 ? [cleanName, botLabel] : [botLabel, cleanName];

    if (this.physics) {
      this.physics.setTickRateHz(this.tickRateHz);
    } else if (isRapierInitialized()) {
      this.physics = new PhysicsWorld(this.tickRateHz);
    }

    this.resetMatchState();
    this.emitRoomState();
    this.emitSnapshot(performance.now());
    this.startLoop();

    return {
      roomId: 'practice-room',
      sessionId: 'practice_local',
      roomCode: 'PRACTICE',
    };
  }

  sendInput(input: PlayerInputMessage): void {
    if (input.seq <= this.lastQueuedSeq) return;
    this.lastQueuedSeq = input.seq;
    this.pendingLocalInputs.push(input);
    if (this.pendingLocalInputs.length > 60) {
      this.pendingLocalInputs.shift();
    }
  }

  sendAction(action: PlayerActionMessage): void {
    if (this.phase !== 'PLAYING') return;
    if (this.seenActionIds.has(action.actionId)) return;
    this.seenActionIds.add(action.actionId);
    if (this.seenActionIds.size > 128) {
      const oldest = this.seenActionIds.values().next().value;
      if (oldest !== undefined) {
        this.seenActionIds.delete(oldest);
      }
    }
    if (action.type === 'JUMP_PRESS') {
      this.latchedLocalJump = true;
    } else if (action.type === 'KICK') {
      this.latchedLocalKick = true;
    }
  }

  sendReady(): void {}

  sendRematch(request: boolean): void {
    if (!request || this.phase !== 'ENDED') return;
    this.resetMatchState();
    this.emitRoomState();
    this.emitSnapshot(performance.now());
  }

  sendPing(clientTime: number): void {
    this.handlers.onPong?.({
      clientTime,
      serverTime: performance.now(),
      serverTick: this.tick,
    });
  }

  sendResync(): void {
    this.emitSnapshot(performance.now());
  }

  sendConfig(config: { snapshotRateHz?: number }): void {
    if (typeof config.snapshotRateHz === 'number' && Number.isFinite(config.snapshotRateHz)) {
      this.snapshotRateHz = clamp(Math.round(config.snapshotRateHz), 10, this.tickRateHz);
      this.ticksPerSnapshot = Math.max(1, Math.round(this.tickRateHz / this.snapshotRateHz));
      this.emitRoomState();
    }
  }

  async leave(consented: boolean = true): Promise<void> {
    this.stopLoop();
    this.handlers.onDisconnect?.(1000, consented ? 'Left room' : 'Disconnected');
  }

  private resetMatchState(): void {
    this.tick = 0;
    this.ticksSinceSnapshot = 0;
    this.phase = 'COUNTDOWN';
    this.countdownMs = COUNTDOWN_DURATION_MS;
    this.goalPauseMs = 0;
    this.timeRemainingMs = this.matchDurationMs;
    this.scores = [0, 0];
    this.winnerSlot = -1;
    this.endReason = 'NONE';
    this.goalAwardedThisRound = false;
    this.localAckSeq = 0;
    this.lastQueuedSeq = 0;
    this.seenActionIds.clear();
    this.pendingLocalInputs = [];
    this.localInput = { move: 0, jump: false, kick: false };
    this.latchedLocalJump = false;
    this.latchedLocalKick = false;
    this.botState = {
      decisionCounter: 0,
      cachedMove: 0,
      cachedJump: false,
      cachedKick: false,
    };
    this.resetPositions();
  }

  private resetPositions(): void {
    this.players = [makeInitialPlayer(0), makeInitialPlayer(1)];
    this.ball = {
      x: BALL_SPAWN_X,
      y: BALL_SPAWN_Y,
      vx: 0,
      vy: 0,
      angle: 0,
      angularVelocity: 0,
    };
    this.physics?.resetPositions();
  }

  private startLoop(): void {
    this.lastLoopPerfMs = performance.now();
    this.accumulatorMs = 0;

    const tickFrame = (nowPerf: number) => {
      const elapsed = Math.min(100, Math.max(0, nowPerf - this.lastLoopPerfMs));
      this.lastLoopPerfMs = nowPerf;
      this.accumulatorMs += elapsed;

      let stepped = false;
      let critical = false;
      let steps = 0;

      while (this.accumulatorMs >= this.tickDtMs && steps < 6) {
        this.accumulatorMs -= this.tickDtMs;
        steps += 1;
        stepped = true;
        this.ticksSinceSnapshot += 1;

        const transitioned = this.stepTick(nowPerf);
        if (transitioned) {
          critical = true;
          this.ticksSinceSnapshot = 0;
          this.emitRoomState();
          this.emitSnapshot(nowPerf);
        }
      }

      if (stepped && !critical && this.ticksSinceSnapshot >= this.ticksPerSnapshot) {
        this.ticksSinceSnapshot = 0;
        this.emitSnapshot(nowPerf);
      }
    };

    const onRaf = () => {
      if (this.rafId === null) return;
      tickFrame(performance.now());
      if (this.rafId !== null) {
        this.rafId = window.requestAnimationFrame(onRaf);
      }
    };
    this.rafId = window.requestAnimationFrame(onRaf);

    // Fallback safety timer if tab is backgrounded while rAF pauses
    this.timerId = window.setInterval(() => {
      if (document.hidden) {
        tickFrame(performance.now());
      }
    }, 50);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.physics) {
      this.physics.destroy();
      this.physics = null;
    }
  }

  private stepTick(nowPerf: number): boolean {
    if (this.phase === 'ENDED') return false;
    const prevPhase = this.phase;
    this.tick += 1;

    if (this.phase === 'COUNTDOWN') {
      this.countdownMs = Math.max(0, this.countdownMs - this.tickDtMs);
      if (this.countdownMs <= 0) {
        this.phase = 'PLAYING';
        this.goalAwardedThisRound = false;
        this.emitEvent({ id: this.nextEventId++, type: 'MATCH_STARTED', tick: this.tick });
      }
      return this.phase !== prevPhase;
    }

    if (this.phase === 'GOAL_PAUSE') {
      this.stepPhysics(
        { move: 0, jump: false, kick: false },
        { move: 0, jump: false, kick: false },
        false
      );
      this.goalPauseMs = Math.max(0, this.goalPauseMs - this.tickDtMs);
      if (this.goalPauseMs <= 0) {
        if (this.timeRemainingMs <= 0) {
          this.concludeMatch();
        } else {
          this.phase = 'PLAYING';
          this.goalAwardedThisRound = false;
          this.resetPositions();
        }
      }
      return this.phase !== prevPhase;
    }

    // PLAYING: consume one queued local input per tick in strict 1:1 sequence with client prediction
    const nextQueued = this.pendingLocalInputs.shift();
    if (nextQueued) {
      this.localAckSeq = nextQueued.seq;
      this.localInput = {
        move: nextQueued.move,
        jump: nextQueued.jump,
        kick: nextQueued.kick,
      };
    }
    const localCmd: KinematicsInput = {
      move: this.localInput.move,
      jump: this.localInput.jump || this.latchedLocalJump,
      kick: this.localInput.kick || this.latchedLocalKick,
    };
    this.latchedLocalJump = false;
    this.latchedLocalKick = false;

    const botCmd = this.computeBotInput();
    const inputs: [KinematicsInput, KinematicsInput] =
      this.playerSlot === 0 ? [localCmd, botCmd] : [botCmd, localCmd];

    const scoringSlot = this.stepPhysics(inputs[0], inputs[1], !this.goalAwardedThisRound);

    if (scoringSlot !== null && !this.goalAwardedThisRound) {
      this.goalAwardedThisRound = true;
      this.scores[scoringSlot] += 1;
      this.phase = 'GOAL_PAUSE';
      this.goalPauseMs = GOAL_PAUSE_DURATION_MS;
      this.emitEvent({
        id: this.nextEventId++,
        type: 'GOAL_SCORED',
        tick: this.tick,
        scoringSlot,
        scores: [this.scores[0], this.scores[1]],
      });
    }

    if (this.phase === 'PLAYING') {
      this.timeRemainingMs = Math.max(0, this.timeRemainingMs - this.tickDtMs);
      if (this.timeRemainingMs <= 0) {
        this.concludeMatch();
      }
    }

    void nowPerf;
    return this.phase !== prevPhase;
  }

  private concludeMatch(): void {
    this.phase = 'ENDED';
    this.endReason = 'TIME_UP';
    if (this.scores[0] > this.scores[1]) {
      this.winnerSlot = 0;
    } else if (this.scores[1] > this.scores[0]) {
      this.winnerSlot = 1;
    } else {
      this.winnerSlot = -1;
    }
    this.emitEvent({
      id: this.nextEventId++,
      type: 'MATCH_ENDED',
      tick: this.tick,
      winnerSlot: this.winnerSlot,
      reason: 'TIME_UP',
      scores: [this.scores[0], this.scores[1]],
    });
  }

  private computeBotInput(): KinematicsInput {
    const reactionInterval =
      this.difficulty === 'hard' ? 2 : this.difficulty === 'medium' ? 5 : 10;
    this.botState.decisionCounter += 1;

    if (this.botState.decisionCounter < reactionInterval) {
      return {
        move: this.botState.cachedMove,
        jump: false,
        kick: false,
      };
    }
    this.botState.decisionCounter = 0;

    const bot = this.players[this.botSlot];
    const attackDir: -1 | 1 = this.botSlot === 0 ? 1 : -1;
    const ball = this.ball;

    // Position behind the ball relative to opponent goal to avoid kicking toward own goal
    const ballBehindBot = (ball.x - bot.x) * attackDir < -0.15;
    const desiredX = ballBehindBot
      ? ball.x - attackDir * 0.72
      : ball.x - attackDir * (this.difficulty === 'hard' ? 0.28 : 0.42);

    const dxTarget = desiredX - bot.x;
    const deadzone = this.difficulty === 'easy' ? 0.28 : 0.14;
    let move: -1 | 0 | 1 = 0;
    if (dxTarget > deadzone) move = 1;
    else if (dxTarget < -deadzone) move = -1;

    // Jump for headers or to block high shots
    const horizontalDist = Math.abs(ball.x - bot.x);
    const ballOverhead = ball.y < bot.y - 0.35 && ball.y > bot.y - 2.35;
    const shouldJump =
      bot.grounded &&
      horizontalDist < (this.difficulty === 'hard' ? 1.75 : 1.35) &&
      ballOverhead &&
      (this.difficulty !== 'easy' || Math.random() < 0.55);

    // Kick when ball is in front and within kick reach
    const distToBall = Math.hypot(ball.x - bot.x, ball.y - bot.y);
    const ballInFront = (ball.x - bot.x) * attackDir > -0.2;
    const kickAccuracyGate =
      this.difficulty === 'hard' ? 0.92 : this.difficulty === 'medium' ? 0.72 : 0.45;
    const shouldKick =
      bot.kickCooldownMs <= 0 &&
      distToBall <= KICK_RANGE + 0.1 &&
      ballInFront &&
      Math.random() < kickAccuracyGate;

    this.botState.cachedMove = move;
    this.botState.cachedJump = shouldJump;
    this.botState.cachedKick = shouldKick;

    return {
      move,
      jump: shouldJump,
      kick: shouldKick,
    };
  }

  private stepPhysics(
    input0: KinematicsInput,
    input1: KinematicsInput,
    checkGoals: boolean
  ): PlayerSlot | null {
    // Use the exact shared Rapier 2D PhysicsWorld once WASM is initialized so Practice matches Online physics 1:1
    if (!this.physics && isRapierInitialized()) {
      this.physics = new PhysicsWorld(this.tickRateHz);
      this.physics.setPlayerState(0, this.players[0].x, this.players[0].y, this.players[0].vx, this.players[0].vy);
      this.physics.setPlayerState(1, this.players[1].x, this.players[1].y, this.players[1].vx, this.players[1].vy);
      this.physics.setBallState(
        this.ball.x,
        this.ball.y,
        this.ball.vx,
        this.ball.vy,
        this.ball.angle,
        this.ball.angularVelocity
      );
    }

    if (this.physics) {
      const out = this.physics.step(
        [
          { move: input0.move, jump: input0.jump, kick: input0.kick },
          { move: input1.move, jump: input1.jump, kick: input1.kick },
        ],
        checkGoals
      );
      this.players[0] = this.physics.getPlayerState(0);
      this.players[1] = this.physics.getPlayerState(1);
      this.ball = this.physics.getBallState();

      for (const slot of out.jumpedSlots) {
        this.emitEvent({ id: this.nextEventId++, type: 'PLAYER_JUMPED', tick: this.tick, slot });
      }
      for (const kicked of out.kickedSlots) {
        this.emitEvent({
          id: this.nextEventId++,
          type: 'BALL_KICKED',
          tick: this.tick,
          slot: kicked.slot,
          power: kicked.power,
        });
      }
      return out.scoringSlot;
    }

    const dt = 1 / this.tickRateHz;
    const inputs: [KinematicsInput, KinematicsInput] = [input0, input1];

    // 1. Step both players with shared deterministic kinematics
    for (const slot of [0, 1] as const) {
      const res = stepPlayerKinematics(this.players[slot], inputs[slot], dt, true);
      this.players[slot] = res.state;
      if (res.jumped) {
        this.emitEvent({ id: this.nextEventId++, type: 'PLAYER_JUMPED', tick: this.tick, slot });
      }
      if (res.kicked) {
        const kick = computeKickImpulse(
          res.state.x,
          res.state.y,
          res.state.facing,
          this.ball.x,
          this.ball.y
        );
        if (kick.inRange) {
          this.ball.vx += kick.impulseX / BALL_MASS;
          this.ball.vy += kick.impulseY / BALL_MASS;
          this.ball.angularVelocity += res.state.facing * 6.0;
          this.emitEvent({
            id: this.nextEventId++,
            type: 'BALL_KICKED',
            tick: this.tick,
            slot,
            power: Number(kick.power.toFixed(2)),
          });
        }
      }
    }

    // 2. Player-vs-player horizontal separation
    const p0 = this.players[0];
    const p1 = this.players[1];
    if (Math.abs(p0.y - p1.y) < PLAYER_HALF_HEIGHT * 1.75) {
      const minSep = PLAYER_RADIUS * 1.85;
      const dx = p1.x - p0.x;
      const absDx = Math.abs(dx);
      if (absDx < minSep) {
        const dir = dx >= 0 ? 1 : -1;
        const overlap = (minSep - absDx) * 0.5;
        p0.x = clamp(p0.x - dir * overlap, PLAYER_MIN_X, PLAYER_MAX_X);
        p1.x = clamp(p1.x + dir * overlap, PLAYER_MIN_X, PLAYER_MAX_X);
        p0.vx *= 0.5;
        p1.vx *= 0.5;
      }
    }

    // 3. Sub-stepped ball integration & collisions (2 sub-steps for crisp bounces)
    const subSteps = 2;
    const subDt = dt / subSteps;
    for (let s = 0; s < subSteps; s++) {
      this.ball.vy += GRAVITY * subDt;
      const linDamp = Math.exp(-BALL_LINEAR_DAMPING * subDt);
      const angDamp = Math.exp(-BALL_ANGULAR_DAMPING * subDt);
      this.ball.vx *= linDamp;
      this.ball.vy *= linDamp;
      this.ball.angularVelocity *= angDamp;

      const speed = Math.hypot(this.ball.vx, this.ball.vy);
      if (speed > BALL_MAX_SPEED) {
        const scale = BALL_MAX_SPEED / speed;
        this.ball.vx *= scale;
        this.ball.vy *= scale;
      }

      this.ball.x += this.ball.vx * subDt;
      this.ball.y += this.ball.vy * subDt;
      this.ball.angle += this.ball.angularVelocity * subDt;

      // Ground & ceiling
      const floorY = GROUND_Y - BALL_RADIUS;
      if (this.ball.y >= floorY) {
        this.ball.y = floorY;
        if (this.ball.vy > 0) {
          this.ball.vy = this.ball.vy > 1.2 ? -this.ball.vy * BALL_RESTITUTION : 0;
        }
        this.ball.vx *= 0.992;
        this.ball.angularVelocity = this.ball.vx / BALL_RADIUS;
      } else if (this.ball.y <= CEILING_Y + BALL_RADIUS) {
        this.ball.y = CEILING_Y + BALL_RADIUS;
        if (this.ball.vy < 0) {
          this.ball.vy = -this.ball.vy * 0.72;
        }
      }

      // Upper walls above goal crossbars
      if (this.ball.y < GOAL_TOP_Y - CROSSBAR_RADIUS) {
        if (this.ball.x < PITCH_LEFT_X + BALL_RADIUS) {
          this.ball.x = PITCH_LEFT_X + BALL_RADIUS;
          if (this.ball.vx < 0) this.ball.vx = -this.ball.vx * 0.72;
        } else if (this.ball.x > PITCH_RIGHT_X - BALL_RADIUS) {
          this.ball.x = PITCH_RIGHT_X - BALL_RADIUS;
          if (this.ball.vx > 0) this.ball.vx = -this.ball.vx * 0.72;
        }
      } else {
        // Inside goal mouth height: bounce off back nets & goal roofs
        if (this.ball.x < LEFT_ARENA_WALL_X + BALL_RADIUS) {
          this.ball.x = LEFT_ARENA_WALL_X + BALL_RADIUS;
          if (this.ball.vx < 0) this.ball.vx = -this.ball.vx * 0.35;
        } else if (this.ball.x > RIGHT_ARENA_WALL_X - BALL_RADIUS) {
          this.ball.x = RIGHT_ARENA_WALL_X - BALL_RADIUS;
          if (this.ball.vx > 0) this.ball.vx = -this.ball.vx * 0.35;
        }
        if (
          (this.ball.x < PITCH_LEFT_X || this.ball.x > PITCH_RIGHT_X) &&
          this.ball.y - BALL_RADIUS < GOAL_TOP_Y &&
          this.ball.vy < 0
        ) {
          this.ball.y = GOAL_TOP_Y + BALL_RADIUS;
          this.ball.vy = -this.ball.vy * 0.45;
        }
      }

      // Crossbar circular collisions
      this.resolveCircleBallBounce(PITCH_LEFT_X, GOAL_TOP_Y, CROSSBAR_RADIUS, 0, 0, 0.78);
      this.resolveCircleBallBounce(PITCH_RIGHT_X, GOAL_TOP_Y, CROSSBAR_RADIUS, 0, 0, 0.78);

      // Player head + body collisions with ball
      for (const slot of [0, 1] as const) {
        const p = this.players[slot];
        this.resolveCircleBallBounce(p.x, p.y - 0.19, PLAYER_RADIUS * 0.91, p.vx, p.vy, 0.78);
        this.resolveCircleBallBounce(p.x, p.y + 0.18, 0.34, p.vx, p.vy, 0.65);
      }
    }

    if (checkGoals) {
      if (this.ball.x + BALL_RADIUS <= PITCH_LEFT_X && this.ball.y > GOAL_TOP_Y + CROSSBAR_RADIUS) {
        return 1;
      }
      if (this.ball.x - BALL_RADIUS >= PITCH_RIGHT_X && this.ball.y > GOAL_TOP_Y + CROSSBAR_RADIUS) {
        return 0;
      }
    }
    return null;
  }

  private resolveCircleBallBounce(
    cx: number,
    cy: number,
    cr: number,
    cvx: number,
    cvy: number,
    restitution: number
  ): void {
    const dx = this.ball.x - cx;
    const dy = this.ball.y - cy;
    const minDist = cr + BALL_RADIUS;
    const distSq = dx * dx + dy * dy;
    if (distSq >= minDist * minDist || distSq < 1e-8) return;

    const dist = Math.sqrt(distSq);
    const nx = dx / dist;
    const ny = dy / dist;
    const penetration = minDist - dist;

    this.ball.x += nx * penetration;
    this.ball.y += ny * penetration;

    const relVx = this.ball.vx - cvx;
    const relVy = this.ball.vy - cvy;
    const relDot = relVx * nx + relVy * ny;
    if (relDot < 0) {
      const bounce = -(1 + restitution) * relDot;
      this.ball.vx += nx * bounce + cvx * 0.28;
      this.ball.vy += ny * bounce + cvy * 0.18;
      this.ball.angularVelocity += (relVx * ny - relVy * nx) * 0.35;
    }
  }

  private emitEvent(event: ServerEvent): void {
    this.handlers.onEvent?.(event);
  }

  private emitRoomState(): void {
    this.handlers.onStateChange?.({
      roomCode: 'PRACTICE',
      phase: this.phase,
      countdownSeconds: Math.ceil(this.countdownMs / 1000),
      timeRemainingMs: Math.round(this.timeRemainingMs),
      winnerSlot: this.winnerSlot,
      endReason: this.endReason,
      pausedForDisconnect: false,
      tickRateHz: this.tickRateHz,
      snapshotRateHz: this.snapshotRateHz,
      players: [
        {
          sessionId: this.playerSlot === 0 ? 'practice_local' : 'practice_bot',
          slot: 0,
          nickname: this.nicknames[0],
          ready: true,
          connected: true,
          score: this.scores[0],
          rematchRequested: this.phase === 'ENDED' && this.playerSlot !== 0,
          reconnectDeadlineMs: 0,
        },
        {
          sessionId: this.playerSlot === 1 ? 'practice_local' : 'practice_bot',
          slot: 1,
          nickname: this.nicknames[1],
          ready: true,
          connected: true,
          score: this.scores[1],
          rematchRequested: this.phase === 'ENDED' && this.playerSlot !== 1,
          reconnectDeadlineMs: 0,
        },
      ],
    });
  }

  private emitSnapshot(nowPerf: number): void {
    const buildP = (slot: PlayerSlot) => {
      const k = this.players[slot];
      return {
        slot,
        sessionId: slot === this.playerSlot ? 'practice_local' : 'practice_bot',
        x: k.x,
        y: k.y,
        vx: k.vx,
        vy: k.vy,
        grounded: k.grounded,
        facing: k.facing,
        move: slot === this.playerSlot ? this.localInput.move : this.botState.cachedMove,
        kickCooldownMs: Math.round(k.kickCooldownMs),
        kickAnimMs: Math.round(k.kickAnimMs),
        ackSeq: slot === this.playerSlot ? this.localAckSeq : 0,
        connected: true,
      };
    };

    this.handlers.onSnapshot?.({
      tick: this.tick,
      serverTime: nowPerf,
      phase: this.phase,
      timeRemainingMs: Math.round(this.timeRemainingMs),
      countdownMs: Math.round(this.countdownMs),
      scores: [this.scores[0], this.scores[1]],
      players: [buildP(0), buildP(1)],
      ball: { ...this.ball },
      pausedForDisconnect: false,
      tickDurationMs: 0.4,
      droppedTicks: 0,
    });
  }
}
