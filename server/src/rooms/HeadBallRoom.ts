import { Room, type Client } from '@colyseus/core';
import {
  CLIENT_MESSAGES,
  ERROR_CODES,
  MAX_SIMULATION_DEBT_MS,
  MAX_SIMULATION_STEPS_PER_FRAME,
  SERVER_MESSAGES,
  SIMULATION_DEBT_WARN_MS,
  normalizeRoomCode,
  sanitizeNickname,
  type PingMessage,
  type PlayerSlot,
  type RoomJoinOptions,
} from '@headball/shared';
import { loadServerConfig, type ServerConfig } from '../config.js';
import { logger } from '../logger.js';
import { MatchEngine } from '../simulation/MatchEngine.js';
import { ensureRapierInitialized } from '../simulation/PhysicsWorld.js';
import { HeadBallSchema, PlayerMetaSchema } from './HeadBallSchema.js';
import { roomRegistry } from './roomRegistry.js';

export interface HeadBallRoomCreateOptions extends Partial<RoomJoinOptions> {
  configOverrides?: Partial<ServerConfig>;
}

interface AuthResult {
  nickname: string;
}

export class HeadBallRoom extends Room<HeadBallSchema> {
  private config!: ServerConfig;
  private engine!: MatchEngine;
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private expiryTimer: ReturnType<typeof setInterval> | null = null;
  private lastLoopPerfMs = 0;
  private accumulatorMs = 0;
  private ticksSinceSnapshot = 0;
  private ticksPerSnapshot = 1;
  private lastTickDurationMs = 0;
  private lastLoopLatenessMs = 0;
  private lastStepsPerIteration = 0;
  private overloadCount = 0;
  private lastOverloadWarnMs = 0;
  private droppedTicks = 0;
  private waitingExpiresAtMs = 0;
  private disposed = false;

  async onCreate(options: HeadBallRoomCreateOptions): Promise<void> {
    const baseConfig = loadServerConfig(options?.configOverrides);
    const tickRateHz =
      typeof options?.tickRateHz === 'number' && Number.isFinite(options.tickRateHz)
        ? Math.max(20, Math.min(120, Math.round(options.tickRateHz)))
        : baseConfig.tickRateHz;
    const rawSnapshotRate =
      typeof options?.snapshotRateHz === 'number' && Number.isFinite(options.snapshotRateHz)
        ? Math.round(options.snapshotRateHz)
        : baseConfig.snapshotRateHz;
    const snapshotRateHz = Math.max(10, Math.min(tickRateHz, rawSnapshotRate));
    const matchDurationMs =
      typeof options?.matchDurationMs === 'number' && Number.isFinite(options.matchDurationMs)
        ? Math.max(15_000, Math.min(600_000, Math.round(options.matchDurationMs)))
        : baseConfig.matchDurationMs;

    this.config = {
      ...baseConfig,
      tickRateHz,
      snapshotRateHz,
      matchDurationMs,
    };
    this.maxClients = 2;
    this.autoDispose = true;
    this.ticksPerSnapshot = Math.max(1, Math.round(this.config.tickRateHz / this.config.snapshotRateHz));

    await ensureRapierInitialized();

    const state = new HeadBallSchema();
    const roomCode = roomRegistry.allocate(this.roomId, this.config.waitingRoomTtlMs);
    state.roomCode = roomCode;
    state.phase = 'WAITING';
    state.timeRemainingMs = this.config.matchDurationMs;
    state.tickRateHz = this.config.tickRateHz;
    state.snapshotRateHz = this.config.snapshotRateHz;
    this.setState(state);

    this.waitingExpiresAtMs = Date.now() + this.config.waitingRoomTtlMs;
    await this.setMetadata({ roomCode });

    this.engine = new MatchEngine({
      tickRateHz: this.config.tickRateHz,
      matchDurationMs: this.config.matchDurationMs,
    });

    this.registerMessageHandlers();
    this.startSimulationLoop();
    this.startWaitingExpirationCheck();

    logger.info('HeadBallRoom', 'Room created', {
      roomId: this.roomId,
      roomCode,
      tickRateHz: this.config.tickRateHz,
      snapshotRateHz: this.config.snapshotRateHz,
    });
  }

  private registerMessageHandlers(): void {
    this.onMessage(CLIENT_MESSAGES.INPUT, (client, payload) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      this.engine.acceptInput(player.slot, payload, performance.now());
    });

    this.onMessage(CLIENT_MESSAGES.ACTION, (client, payload) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      this.engine.acceptAction(player.slot, payload, performance.now());
    });

    this.onMessage(CLIENT_MESSAGES.READY, (client, payload: { ready?: boolean }) => {
      if (this.state.phase !== 'WAITING') return;
      const player = this.state.players.get(client.sessionId);
      if (!player) return;

      const nextReady = typeof payload?.ready === 'boolean' ? payload.ready : !player.ready;
      player.ready = nextReady;

      if (this.areBothPlayersReady()) {
        this.engine.startCountdown();
        this.syncSchemaFromEngine();
        roomRegistry.update(this.roomId, { phase: this.engine.phase });
        void this.lock();
        this.broadcastSnapshot();
        logger.info('HeadBallRoom', 'Match countdown started', {
          roomId: this.roomId,
          roomCode: this.state.roomCode,
        });
      }
    });

    this.onMessage(CLIENT_MESSAGES.REMATCH, (client, payload: { request?: boolean }) => {
      if (this.state.phase !== 'ENDED') return;
      const player = this.state.players.get(client.sessionId);
      if (!player) return;

      player.rematchRequested = typeof payload?.request === 'boolean' ? payload.request : true;

      if (this.areBothPlayersReadyForRematch()) {
        this.state.players.forEach((p) => {
          p.rematchRequested = false;
          p.score = 0;
        });
        this.engine.resetForRematch();
        this.syncSchemaFromEngine();
        roomRegistry.update(this.roomId, { phase: this.engine.phase });
        this.broadcastSnapshot();
        logger.info('HeadBallRoom', 'Rematch started', {
          roomId: this.roomId,
          roomCode: this.state.roomCode,
        });
      }
    });

    this.onMessage(CLIENT_MESSAGES.PING, (client, payload: PingMessage) => {
      const serverReceiveTime = performance.now();
      const clientTime = typeof payload?.clientTime === 'number' ? payload.clientTime : 0;
      client.send(SERVER_MESSAGES.PONG, {
        clientTime,
        serverReceiveTime,
        serverTime: performance.now(),
        serverTick: this.engine.tick,
      });
    });

    this.onMessage(CLIENT_MESSAGES.RESYNC, (client) => {
      client.send(
        SERVER_MESSAGES.SNAPSHOT,
        this.buildTelemetrySnapshot(performance.now())
      );
    });

    this.onMessage(CLIENT_MESSAGES.CONFIG, (_client, payload: { snapshotRateHz?: number }) => {
      if (typeof payload?.snapshotRateHz === 'number' && Number.isFinite(payload.snapshotRateHz)) {
        const nextSnapRate = Math.max(10, Math.min(this.config.tickRateHz, Math.round(payload.snapshotRateHz)));
        this.config.snapshotRateHz = nextSnapRate;
        this.ticksPerSnapshot = Math.max(1, Math.round(this.config.tickRateHz / nextSnapRate));
        this.state.snapshotRateHz = nextSnapRate;
        logger.info('HeadBallRoom', 'Room snapshot rate updated', {
          roomId: this.roomId,
          snapshotRateHz: nextSnapRate,
        });
      }
    });
  }

  onAuth(_client: Client, options: RoomJoinOptions): AuthResult {
    // Allow Colyseus reserved reconnections even if phase is PLAYING
    if (this.state.phase !== 'WAITING') {
      throw new Error(`${ERROR_CODES.ROOM_STARTED}: Match has already started.`);
    }

    if (Date.now() > this.waitingExpiresAtMs) {
      throw new Error(`${ERROR_CODES.ROOM_EXPIRED}: This room has expired.`);
    }

    if (this.state.players.size >= 2) {
      throw new Error(`${ERROR_CODES.ROOM_FULL}: Room is full (2/2 players).`);
    }

    if (options?.roomCode) {
      const normalized = normalizeRoomCode(options.roomCode);
      if (normalized !== this.state.roomCode) {
        throw new Error(`${ERROR_CODES.INVALID_CODE}: Room code does not match.`);
      }
    }

    return {
      nickname: sanitizeNickname(options?.nickname),
    };
  }

  onJoin(client: Client, options: RoomJoinOptions, auth?: AuthResult): void {
    const existing = this.state.players.get(client.sessionId);
    if (existing) {
      existing.connected = true;
      existing.reconnectDeadlineMs = 0;
      this.engine.setPlayerConnected(existing.slot, true, performance.now());
      this.syncSchemaFromEngine();
      client.send(SERVER_MESSAGES.SNAPSHOT, this.engine.buildSnapshot(performance.now()));
      return;
    }

    const usedSlots = new Set<number>();
    this.state.players.forEach((p) => usedSlots.add(p.slot));
    const slot: PlayerSlot = usedSlots.has(0) ? 1 : 0;

    const meta = new PlayerMetaSchema();
    meta.sessionId = client.sessionId;
    meta.slot = slot;
    meta.nickname = auth?.nickname ?? sanitizeNickname(options?.nickname);
    meta.ready = false;
    meta.connected = true;
    meta.score = 0;
    meta.rematchRequested = false;
    meta.reconnectDeadlineMs = 0;

    this.state.players.set(client.sessionId, meta);
    this.engine.assignPlayer(slot, client.sessionId, performance.now());
    roomRegistry.update(this.roomId, { playerCount: this.state.players.size });

    logger.info('HeadBallRoom', 'Player joined', {
      roomId: this.roomId,
      roomCode: this.state.roomCode,
      sessionId: client.sessionId,
      slot,
      nickname: meta.nickname,
    });
  }

  async onLeave(client: Client, consented: boolean): Promise<void> {
    const player = this.state.players.get(client.sessionId);
    if (!player) return;

    if (this.state.phase === 'WAITING') {
      this.state.players.delete(client.sessionId);
      this.engine.clearPlayer(player.slot);
      this.state.players.forEach((p) => {
        p.ready = false;
      });
      roomRegistry.update(this.roomId, { playerCount: this.state.players.size });
      logger.info('HeadBallRoom', 'Player left waiting room', {
        roomId: this.roomId,
        sessionId: client.sessionId,
      });
      return;
    }

    if (this.state.phase === 'ENDED') {
      player.connected = false;
      player.rematchRequested = false;
      return;
    }

    // Active match: handle intentional leave (forfeit) vs unexpected drop (reconnect grace)
    if (consented) {
      player.connected = false;
      const endEvent = this.engine.forfeit(player.slot);
      this.syncSchemaFromEngine();
      this.broadcast(SERVER_MESSAGES.EVENT, endEvent);
      this.broadcastSnapshot();
      roomRegistry.update(this.roomId, { phase: 'ENDED' });
      logger.info('HeadBallRoom', 'Player forfeited by leaving', {
        roomId: this.roomId,
        sessionId: client.sessionId,
        slot: player.slot,
      });
      return;
    }

    // Unexpected disconnect: hold seat during grace period
    player.connected = false;
    player.reconnectDeadlineMs = Date.now() + this.config.reconnectGraceSeconds * 1000;
    this.engine.setPlayerConnected(player.slot, false, performance.now());
    this.syncSchemaFromEngine();
    this.broadcastSnapshot();

    logger.warn('HeadBallRoom', 'Player disconnected, starting reconnect grace', {
      roomId: this.roomId,
      sessionId: client.sessionId,
      slot: player.slot,
      graceSeconds: this.config.reconnectGraceSeconds,
    });

    try {
      await this.allowReconnection(client, this.config.reconnectGraceSeconds);
      if (this.disposed) return;

      player.connected = true;
      player.reconnectDeadlineMs = 0;
      this.engine.setPlayerConnected(player.slot, true, performance.now());
      this.syncSchemaFromEngine();
      client.send(SERVER_MESSAGES.SNAPSHOT, this.engine.buildSnapshot(performance.now()));
      this.broadcastSnapshot();

      logger.info('HeadBallRoom', 'Player reconnected', {
        roomId: this.roomId,
        sessionId: client.sessionId,
        slot: player.slot,
      });
    } catch {
      if (this.disposed) return;
      if (this.engine.phase !== 'ENDED' && this.engine.phase !== 'WAITING') {
        const endEvent = this.engine.forfeit(player.slot);
        this.syncSchemaFromEngine();
        this.broadcast(SERVER_MESSAGES.EVENT, endEvent);
        this.broadcastSnapshot();
        roomRegistry.update(this.roomId, { phase: 'ENDED' });
        logger.warn('HeadBallRoom', 'Reconnect grace expired -> forfeit', {
          roomId: this.roomId,
          sessionId: client.sessionId,
          slot: player.slot,
        });
      }
    }
  }

  onDispose(): void {
    this.disposed = true;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
    roomRegistry.release(this.roomId);
    if (this.engine) {
      this.engine.destroy();
    }
    logger.info('HeadBallRoom', 'Room disposed', {
      roomId: this.roomId,
      roomCode: this.state?.roomCode,
    });
  }

  private areBothPlayersReady(): boolean {
    if (this.state.players.size !== 2) return false;
    let allReady = true;
    this.state.players.forEach((p) => {
      if (!p.connected || !p.ready) {
        allReady = false;
      }
    });
    return allReady;
  }

  private areBothPlayersReadyForRematch(): boolean {
    if (this.state.players.size !== 2) return false;
    let allReady = true;
    this.state.players.forEach((p) => {
      if (!p.connected || !p.rematchRequested) {
        allReady = false;
      }
    });
    return allReady;
  }

  private startSimulationLoop(): void {
    this.lastLoopPerfMs = performance.now();
    const pollIntervalMs = Math.max(2, Math.floor(1000 / (this.config.tickRateHz * 2)));

    this.loopTimer = setInterval(() => {
      if (this.disposed) return;

      const nowMs = performance.now();
      const elapsedMs = Math.max(0, nowMs - this.lastLoopPerfMs);
      this.lastLoopPerfMs = nowMs;
      this.lastLoopLatenessMs = Number(Math.max(0, elapsedMs - pollIntervalMs).toFixed(3));

      // Keep accumulator debt bounded up to MAX_SIMULATION_DEBT_MS so transient stalls recover cleanly
      // across bounded batches instead of silently discarding elapsed time at the 5-step cap
      this.accumulatorMs += elapsedMs;
      if (this.accumulatorMs > MAX_SIMULATION_DEBT_MS) {
        const overflowMs = this.accumulatorMs - MAX_SIMULATION_DEBT_MS;
        this.droppedTicks += Math.floor(overflowMs / this.engine.tickDtMs);
        this.accumulatorMs = MAX_SIMULATION_DEBT_MS;
        this.overloadCount += 1;
      }

      let stepsThisCycle = 0;
      let sentCriticalSnapshot = false;
      const tickStart = performance.now();

      while (
        this.accumulatorMs >= this.engine.tickDtMs &&
        stepsThisCycle < MAX_SIMULATION_STEPS_PER_FRAME
      ) {
        const tickResult = this.engine.stepTick(nowMs);
        this.accumulatorMs -= this.engine.tickDtMs;
        stepsThisCycle += 1;
        this.ticksSinceSnapshot += 1;

        for (const event of tickResult.events) {
          this.broadcast(SERVER_MESSAGES.EVENT, event);
        }

        if (tickResult.phaseChanged || tickResult.events.length > 0) {
          this.syncSchemaFromEngine();
          if (tickResult.matchEnded) {
            roomRegistry.update(this.roomId, { phase: 'ENDED' });
          }
          // Immediate snapshot on critical transitions (goal, start, end)
          this.broadcastSnapshot();
          this.ticksSinceSnapshot = 0;
          sentCriticalSnapshot = true;
        }
      }

      this.lastStepsPerIteration = stepsThisCycle;
      if (this.accumulatorMs >= SIMULATION_DEBT_WARN_MS) {
        this.overloadCount += 1;
        if (nowMs - this.lastOverloadWarnMs >= 5_000) {
          this.lastOverloadWarnMs = nowMs;
          logger.warn('HeadBallRoom', 'Simulation debt sustained', {
            roomId: this.roomId,
            debtMs: Number(this.accumulatorMs.toFixed(2)),
            loopLatenessMs: this.lastLoopLatenessMs,
            overloadCount: this.overloadCount,
            droppedTicks: this.droppedTicks,
          });
        }
      }

      if (stepsThisCycle > 0) {
        this.lastTickDurationMs = Number((performance.now() - tickStart).toFixed(3));
        if (
          !sentCriticalSnapshot &&
          this.engine.phase !== 'WAITING' &&
          this.ticksSinceSnapshot >= this.ticksPerSnapshot
        ) {
          this.ticksSinceSnapshot = 0;
          this.broadcastSnapshot();
        }
      }
    }, pollIntervalMs);
  }

  private startWaitingExpirationCheck(): void {
    this.expiryTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.state.phase === 'WAITING' && Date.now() > this.waitingExpiresAtMs) {
        logger.info('HeadBallRoom', 'Waiting room expired', {
          roomId: this.roomId,
          roomCode: this.state.roomCode,
        });
        void this.disconnect();
      }
    }, 5_000);
  }

  private syncSchemaFromEngine(): void {
    this.state.phase = this.engine.phase;
    this.state.countdownSeconds = Math.ceil(this.engine.countdownMs / 1000);
    this.state.timeRemainingMs = Math.round(this.engine.timeRemainingMs);
    this.state.winnerSlot = this.engine.winnerSlot;
    this.state.endReason = this.engine.endReason;
    this.state.pausedForDisconnect = this.engine.pausedForDisconnect;

    this.state.players.forEach((p) => {
      p.score = this.engine.scores[p.slot];
    });
  }

  private buildTelemetrySnapshot(nowMs: number) {
    return this.engine.buildSnapshot(nowMs, this.lastTickDurationMs, this.droppedTicks, {
      loopLatenessMs: this.lastLoopLatenessMs,
      debtMs: Number(this.accumulatorMs.toFixed(2)),
      stepsPerIteration: this.lastStepsPerIteration,
      overloadCount: this.overloadCount,
    });
  }

  private broadcastSnapshot(): void {
    const snap = this.buildTelemetrySnapshot(performance.now());
    this.broadcast(SERVER_MESSAGES.SNAPSHOT, snap);
  }
}
