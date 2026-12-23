import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  ERROR_CODES,
  MAX_SIMULATION_DEBT_MS,
  MAX_SIMULATION_STEPS_PER_FRAME,
  SIMULATION_DEBT_WARN_MS,
  normalizeRoomCode,
  sanitizeNickname,
  type ControlClientMessage,
  type ControlServerMessage,
  type MatchPhase,
  type PingMessage,
  type PlayerMeta,
  type PlayerSlot,
  type RoomCreateConfig,
  type RoomStateSummary,
  type ServerEvent,
  type UdpWirePacket,
} from '@headball/shared';
import type { ServerConfig } from '../config.js';
import { logger } from '../logger.js';
import type { NativeUdpServer } from '../network/NativeUdpServer.js';
import type { WebRtcUdpBridge } from '../network/WebRtcUdpBridge.js';
import { MatchEngine } from '../simulation/MatchEngine.js';
import { roomRegistry } from './roomRegistry.js';

export interface RoomPlayerSession {
  sessionId: string;
  slot: PlayerSlot;
  nickname: string;
  ready: boolean;
  connected: boolean;
  score: number;
  rematchRequested: boolean;
  reconnectDeadlineMs: number;
  reconnectionToken: string;
  udpToken: string;
  ws: WebSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

export interface MatchRoomJoinResult {
  roomId: string;
  sessionId: string;
  roomCode: string;
  reconnectionToken: string;
  udpToken: string;
  state: RoomStateSummary;
}

export class MatchRoom {
  readonly roomId: string;
  readonly roomCode: string;
  readonly config: ServerConfig;

  private readonly engine: MatchEngine;
  private readonly udpServer: NativeUdpServer;
  private readonly webrtcBridge: WebRtcUdpBridge;
  private readonly onDisposeCallback: (roomId: string, tokens: string[]) => void;

  private players = new Map<string, RoomPlayerSession>();
  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private expiryTimer: ReturnType<typeof setInterval> | null = null;
  private lastLoopPerfMs = 0;
  private accumulatorMs = 0;
  private ticksSinceSnapshot = 0;
  private ticksPerSnapshot = 1;
  private hasManualSnapshotConfig = false;
  private lastTickDurationMs = 0;
  private lastLoopLatenessMs = 0;
  private lastStepsPerIteration = 0;
  private overloadCount = 0;
  private lastOverloadWarnMs = 0;
  private droppedTicks = 0;
  private waitingExpiresAtMs = 0;
  private disposed = false;

  constructor(
    baseConfig: ServerConfig,
    options: RoomCreateConfig | undefined,
    udpServer: NativeUdpServer,
    webrtcBridge: WebRtcUdpBridge,
    onDisposeCallback: (roomId: string, tokens: string[]) => void
  ) {
    this.roomId = randomBytes(6).toString('base64url');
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
    this.ticksPerSnapshot = Math.max(1, Math.round(this.config.tickRateHz / this.config.snapshotRateHz));
    this.udpServer = udpServer;
    this.webrtcBridge = webrtcBridge;
    this.onDisposeCallback = onDisposeCallback;

    this.roomCode = roomRegistry.allocate(this.roomId, this.config.waitingRoomTtlMs);
    this.waitingExpiresAtMs = Date.now() + this.config.waitingRoomTtlMs;

    this.engine = new MatchEngine({
      tickRateHz: this.config.tickRateHz,
      matchDurationMs: this.config.matchDurationMs,
    });

    this.startSimulationLoop();
    this.startWaitingExpirationCheck();

    logger.info('MatchRoom', 'Room created (UDP + WebRTC)', {
      roomId: this.roomId,
      roomCode: this.roomCode,
      tickRateHz: this.config.tickRateHz,
      snapshotRateHz: this.config.snapshotRateHz,
      udpPort: this.udpServer.getBoundPort(),
    });
  }

  getPhase(): MatchPhase {
    return this.engine.phase;
  }

  getPlayerCount(): number {
    return this.players.size;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  joinPlayer(nicknameRaw: string, roomCodeRaw: string | undefined, ws: WebSocket): MatchRoomJoinResult {
    if (this.disposed) {
      throw new Error(`${ERROR_CODES.ROOM_EXPIRED}: This room has closed.`);
    }
    if (this.engine.phase !== 'WAITING') {
      throw new Error(`${ERROR_CODES.ROOM_STARTED}: Match has already started.`);
    }
    if (Date.now() > this.waitingExpiresAtMs) {
      throw new Error(`${ERROR_CODES.ROOM_EXPIRED}: This room has expired.`);
    }
    if (this.players.size >= 2) {
      throw new Error(`${ERROR_CODES.ROOM_FULL}: Room is full (2/2 players).`);
    }
    if (roomCodeRaw) {
      const normalized = normalizeRoomCode(roomCodeRaw);
      if (normalized !== this.roomCode) {
        throw new Error(`${ERROR_CODES.INVALID_CODE}: Room code does not match.`);
      }
    }

    const usedSlots = new Set<number>();
    this.players.forEach((p) => usedSlots.add(p.slot));
    const slot: PlayerSlot = usedSlots.has(0) ? 1 : 0;

    const sessionId = randomBytes(6).toString('base64url');
    const reconnectionToken = randomUUID();
    const udpToken = randomBytes(16).toString('hex');
    const nickname = sanitizeNickname(nicknameRaw);

    const session: RoomPlayerSession = {
      sessionId,
      slot,
      nickname,
      ready: false,
      connected: true,
      score: 0,
      rematchRequested: false,
      reconnectDeadlineMs: 0,
      reconnectionToken,
      udpToken,
      ws,
      reconnectTimer: null,
    };

    this.players.set(sessionId, session);
    this.registerUdpForSession(session);
    this.engine.assignPlayer(slot, sessionId, performance.now());
    roomRegistry.update(this.roomId, { playerCount: this.players.size });

    logger.info('MatchRoom', 'Player joined', {
      roomId: this.roomId,
      roomCode: this.roomCode,
      sessionId,
      slot,
      nickname,
    });

    const state = this.buildRoomStateSummary();
    this.broadcastControlState();

    return {
      roomId: this.roomId,
      sessionId,
      roomCode: this.roomCode,
      reconnectionToken,
      udpToken,
      state,
    };
  }

  reconnectPlayer(reconnectionToken: string, ws: WebSocket): MatchRoomJoinResult | null {
    if (this.disposed || this.engine.phase === 'ENDED') return null;

    let found: RoomPlayerSession | null = null;
    for (const p of this.players.values()) {
      if (p.reconnectionToken === reconnectionToken) {
        found = p;
        break;
      }
    }
    if (!found) return null;

    if (found.reconnectTimer) {
      clearTimeout(found.reconnectTimer);
      found.reconnectTimer = null;
    }

    found.ws = ws;
    found.connected = true;
    found.reconnectDeadlineMs = 0;
    this.registerUdpForSession(found);
    this.engine.setPlayerConnected(found.slot, true, performance.now());

    logger.info('MatchRoom', 'Player reconnected', {
      roomId: this.roomId,
      sessionId: found.sessionId,
      slot: found.slot,
    });

    const state = this.buildRoomStateSummary();
    this.broadcastControlState();
    this.broadcastSnapshot();

    return {
      roomId: this.roomId,
      sessionId: found.sessionId,
      roomCode: this.roomCode,
      reconnectionToken: found.reconnectionToken,
      udpToken: found.udpToken,
      state,
    };
  }

  handleControlMessage(sessionId: string, msg: ControlClientMessage): void {
    const player = this.players.get(sessionId);
    if (!player || this.disposed) return;

    switch (msg.type) {
      case 'READY': {
        if (this.engine.phase !== 'WAITING') return;
        player.ready = typeof msg.ready === 'boolean' ? msg.ready : !player.ready;
        if (this.areBothPlayersReady()) {
          this.engine.startCountdown();
          roomRegistry.update(this.roomId, { phase: this.engine.phase });
          this.broadcastControlState();
          this.broadcastSnapshot();
          logger.info('MatchRoom', 'Match countdown started', {
            roomId: this.roomId,
            roomCode: this.roomCode,
          });
        } else {
          this.broadcastControlState();
        }
        return;
      }

      case 'REMATCH': {
        if (this.engine.phase !== 'ENDED') return;
        player.rematchRequested = typeof msg.request === 'boolean' ? msg.request : true;
        if (this.areBothPlayersReadyForRematch()) {
          this.players.forEach((p) => {
            p.rematchRequested = false;
            p.score = 0;
          });
          this.engine.resetForRematch();
          roomRegistry.update(this.roomId, { phase: this.engine.phase });
          this.broadcastControlState();
          this.broadcastSnapshot();
          logger.info('MatchRoom', 'Rematch started', {
            roomId: this.roomId,
            roomCode: this.roomCode,
          });
        } else {
          this.broadcastControlState();
        }
        return;
      }

      case 'RESYNC': {
        this.sendGameplayPacket(player, {
          type: 'SNAPSHOT',
          data: this.buildTelemetrySnapshot(performance.now()),
        });
        return;
      }

      case 'CONFIG': {
        if (typeof msg.snapshotRateHz === 'number' && Number.isFinite(msg.snapshotRateHz)) {
          const nextSnapRate = Math.max(
            10,
            Math.min(this.config.tickRateHz, Math.round(msg.snapshotRateHz))
          );
          this.hasManualSnapshotConfig = true;
          this.config.snapshotRateHz = nextSnapRate;
          this.ticksPerSnapshot = Math.max(1, Math.round(this.config.tickRateHz / nextSnapRate));
          this.broadcastControlState();
        }
        return;
      }

      case 'RTC_OFFER': {
        void this.webrtcBridge
          .handleOffer(
            sessionId,
            { sdp: msg.sdp, sdpType: 'offer' },
            {
              onIceCandidate: (cand) => {
                this.sendControl(player, {
                  type: 'RTC_ICE',
                  candidate: cand.candidate,
                  sdpMid: cand.sdpMid,
                  sdpMLineIndex: cand.sdpMLineIndex,
                });
              },
              onChannelOpen: () => {
                logger.info('MatchRoom', 'WebRTC UDP channel open', {
                  roomId: this.roomId,
                  sessionId,
                });
              },
              onChannelClose: () => {
                // Silent close; falls back cleanly to WS or reconnect grace if WS also closes
              },
              onPacket: (packet) => {
                this.handleUdpPacket(sessionId, packet);
              },
            }
          )
          .then((answer) => {
            this.sendControl(player, {
              type: 'RTC_ANSWER',
              sdp: answer.sdp,
              sdpType: 'answer',
            });
          })
          .catch((err) => {
            logger.warn('MatchRoom', 'WebRTC offer negotiation failed, using WS fallback', {
              roomId: this.roomId,
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      case 'RTC_ICE': {
        void this.webrtcBridge.addIceCandidate(sessionId, {
          candidate: msg.candidate,
          sdpMid: msg.sdpMid,
          sdpMLineIndex: msg.sdpMLineIndex,
        });
        return;
      }

      case 'INPUT': {
        this.engine.acceptInput(player.slot, msg.data, performance.now());
        return;
      }

      case 'ACTION': {
        this.engine.acceptAction(player.slot, msg.data, performance.now());
        return;
      }

      case 'PING': {
        this.replyPong(player, msg.data, false);
        return;
      }

      case 'LEAVE': {
        this.handlePlayerDisconnect(sessionId, Boolean(msg.consented));
      }
    }
  }

  handlePlayerDisconnect(sessionId: string, consented: boolean): void {
    const player = this.players.get(sessionId);
    if (!player || this.disposed) return;

    player.ws = null;
    void this.webrtcBridge.closeSession(sessionId);

    if (this.engine.phase === 'WAITING') {
      this.udpServer.unregisterSession(player.udpToken);
      this.players.delete(sessionId);
      this.engine.clearPlayer(player.slot);
      this.players.forEach((p) => {
        p.ready = false;
      });
      roomRegistry.update(this.roomId, { playerCount: this.players.size });
      this.broadcastControlState();
      logger.info('MatchRoom', 'Player left waiting room', {
        roomId: this.roomId,
        sessionId,
      });
      if (this.players.size === 0) {
        this.dispose();
      }
      return;
    }

    if (this.engine.phase === 'ENDED') {
      player.connected = false;
      player.rematchRequested = false;
      this.broadcastControlState();
      let anyConnected = false;
      this.players.forEach((p) => {
        if (p.connected) anyConnected = true;
      });
      if (!anyConnected) {
        this.dispose();
      }
      return;
    }

    if (consented) {
      player.connected = false;
      const endEvent = this.engine.forfeit(player.slot);
      this.syncScoresFromEngine();
      this.broadcastControlState();
      this.broadcastReliableEvent(endEvent);
      this.broadcastSnapshot();
      roomRegistry.update(this.roomId, { phase: 'ENDED' });
      logger.info('MatchRoom', 'Player forfeited by leaving', {
        roomId: this.roomId,
        sessionId,
        slot: player.slot,
      });
      return;
    }

    // Unexpected disconnect: hold seat during grace period
    if (player.reconnectTimer) {
      clearTimeout(player.reconnectTimer);
    }
    player.connected = false;
    player.reconnectDeadlineMs = Date.now() + this.config.reconnectGraceSeconds * 1000;
    this.engine.setPlayerConnected(player.slot, false, performance.now());
    this.broadcastControlState();
    this.broadcastSnapshot();

    logger.warn('MatchRoom', 'Player disconnected, starting reconnect grace', {
      roomId: this.roomId,
      sessionId,
      slot: player.slot,
      graceSeconds: this.config.reconnectGraceSeconds,
    });

    player.reconnectTimer = setTimeout(() => {
      player.reconnectTimer = null;
      if (this.disposed || player.connected) return;
      if (this.engine.phase !== 'ENDED' && this.engine.phase !== 'WAITING') {
        const endEvent = this.engine.forfeit(player.slot);
        this.syncScoresFromEngine();
        this.broadcastControlState();
        this.broadcastReliableEvent(endEvent);
        this.broadcastSnapshot();
        roomRegistry.update(this.roomId, { phase: 'ENDED' });
        logger.warn('MatchRoom', 'Reconnect grace expired -> forfeit', {
          roomId: this.roomId,
          sessionId,
          slot: player.slot,
        });
      }
    }, this.config.reconnectGraceSeconds * 1000);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }

    const tokens: string[] = [];
    for (const player of this.players.values()) {
      tokens.push(player.reconnectionToken);
      if (player.reconnectTimer) {
        clearTimeout(player.reconnectTimer);
        player.reconnectTimer = null;
      }
      this.udpServer.unregisterSession(player.udpToken);
      void this.webrtcBridge.closeSession(player.sessionId);
      if (player.ws && player.ws.readyState === WebSocket.OPEN) {
        player.ws.close(1000, 'Room disposed');
      }
      player.ws = null;
    }
    this.players.clear();
    roomRegistry.release(this.roomId);
    this.engine.destroy();
    this.onDisposeCallback(this.roomId, tokens);

    logger.info('MatchRoom', 'Room disposed', {
      roomId: this.roomId,
      roomCode: this.roomCode,
    });
  }

  buildRoomStateSummary(): RoomStateSummary {
    const players: PlayerMeta[] = [];
    for (const p of this.players.values()) {
      players.push({
        sessionId: p.sessionId,
        slot: p.slot,
        nickname: p.nickname,
        ready: p.ready,
        connected: p.connected,
        score: this.engine.scores[p.slot],
        rematchRequested: p.rematchRequested,
        reconnectDeadlineMs: p.reconnectDeadlineMs,
      });
    }
    players.sort((a, b) => a.slot - b.slot);

    return {
      roomCode: this.roomCode,
      phase: this.engine.phase,
      countdownSeconds: Math.ceil(this.engine.countdownMs / 1000),
      timeRemainingMs: Math.round(this.engine.timeRemainingMs),
      winnerSlot: this.engine.winnerSlot,
      endReason: this.engine.endReason,
      pausedForDisconnect: this.engine.pausedForDisconnect,
      tickRateHz: this.config.tickRateHz,
      snapshotRateHz: this.config.snapshotRateHz,
      players,
    };
  }

  private registerUdpForSession(session: RoomPlayerSession): void {
    this.udpServer.registerSession(session.udpToken, session.sessionId, (packet) => {
      this.handleUdpPacket(session.sessionId, packet);
    });
  }

  private handleUdpPacket(sessionId: string, packet: UdpWirePacket): void {
    const player = this.players.get(sessionId);
    if (!player || this.disposed) return;
    const nowMs = performance.now();

    if (packet.type === 'INPUT') {
      this.engine.acceptInput(player.slot, packet.data, nowMs);
    } else if (packet.type === 'ACTION') {
      this.engine.acceptAction(player.slot, packet.data, nowMs);
    } else if (packet.type === 'PING') {
      this.replyPong(player, packet.data, true, nowMs);
    }
  }

  private replyPong(
    player: RoomPlayerSession,
    ping: PingMessage,
    preferUdp: boolean,
    serverReceiveTime: number = performance.now()
  ): void {
    const clientTime = typeof ping?.clientTime === 'number' ? ping.clientTime : 0;
    const pong = {
      clientTime,
      serverReceiveTime,
      serverTime: performance.now(),
      serverTick: this.engine.tick,
    };

    if (preferUdp) {
      this.sendGameplayPacket(player, { type: 'PONG', data: pong });
    } else if (!this.sendGameplayPacket(player, { type: 'PONG', data: pong })) {
      this.sendControl(player, { type: 'PONG', data: pong });
    }
  }

  private areBothPlayersReady(): boolean {
    if (this.players.size !== 2) return false;
    for (const p of this.players.values()) {
      if (!p.connected || !p.ready) return false;
    }
    return true;
  }

  private areBothPlayersReadyForRematch(): boolean {
    if (this.players.size !== 2) return false;
    for (const p of this.players.values()) {
      if (!p.connected || !p.rematchRequested) return false;
    }
    return true;
  }

  private syncScoresFromEngine(): void {
    for (const p of this.players.values()) {
      p.score = this.engine.scores[p.slot];
    }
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
          if (
            event.type === 'GOAL_SCORED' ||
            event.type === 'MATCH_STARTED' ||
            event.type === 'MATCH_ENDED'
          ) {
            this.broadcastReliableEvent(event);
          } else {
            this.broadcastGameplayPacket({ type: 'EVENT', data: event });
          }
        }

        if (tickResult.phaseChanged || tickResult.events.length > 0) {
          this.syncScoresFromEngine();
          this.broadcastControlState();
          if (tickResult.matchEnded) {
            roomRegistry.update(this.roomId, { phase: 'ENDED' });
          }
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
          logger.warn('MatchRoom', 'Simulation debt sustained', {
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
        if (!sentCriticalSnapshot && this.engine.phase !== 'WAITING') {
          if (this.ticksSinceSnapshot >= this.ticksPerSnapshot) {
            this.ticksSinceSnapshot = 0;
            this.broadcastSnapshot();
          } else if (!this.hasManualSnapshotConfig) {
            // Between WS fallback intervals, stream per-tick snapshots to active UDP players
            // (zero TCP HOL blocking; halves rollback error and opponent buffer delay under packet loss).
            this.broadcastUdpOnlySnapshot();
          }
        }
      }
    }, pollIntervalMs);
  }

  private startWaitingExpirationCheck(): void {
    this.expiryTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.engine.phase === 'WAITING' && Date.now() > this.waitingExpiresAtMs) {
        logger.info('MatchRoom', 'Waiting room expired', {
          roomId: this.roomId,
          roomCode: this.roomCode,
        });
        this.dispose();
      }
    }, 5_000);
  }

  private buildTelemetrySnapshot(nowMs: number) {
    return this.engine.buildSnapshot(nowMs, this.lastTickDurationMs, this.droppedTicks, {
      loopLatenessMs: this.lastLoopLatenessMs,
      debtMs: Number(this.accumulatorMs.toFixed(2)),
      stepsPerIteration: this.lastStepsPerIteration,
      overloadCount: this.overloadCount,
    });
  }

  private broadcastControlState(): void {
    const state = this.buildRoomStateSummary();
    for (const player of this.players.values()) {
      this.sendControl(player, { type: 'ROOM_STATE', state });
    }
  }

  private broadcastReliableEvent(event: ServerEvent): void {
    for (const player of this.players.values()) {
      this.sendControl(player, { type: 'EVENT', data: event });
    }
  }

  private broadcastSnapshot(): void {
    const snap = this.buildTelemetrySnapshot(performance.now());
    this.broadcastGameplayPacket({ type: 'SNAPSHOT', data: snap });
  }

  private broadcastUdpOnlySnapshot(): void {
    let anyUdpPlayer = false;
    for (const player of this.players.values()) {
      if (
        player.connected &&
        (this.udpServer.isSessionBound(player.udpToken) ||
          this.webrtcBridge.isChannelOpen(player.sessionId))
      ) {
        anyUdpPlayer = true;
        break;
      }
    }
    if (!anyUdpPlayer) return;

    const snap = this.buildTelemetrySnapshot(performance.now());
    const packet: UdpWirePacket = { type: 'SNAPSHOT', data: snap };
    for (const player of this.players.values()) {
      if (!player.connected) continue;
      if (!this.udpServer.sendToSession(player.udpToken, packet)) {
        this.webrtcBridge.sendPacket(player.sessionId, packet);
      }
    }
  }

  private broadcastGameplayPacket(packet: UdpWirePacket): void {
    for (const player of this.players.values()) {
      if (!player.connected) continue;
      this.sendGameplayPacket(player, packet);
    }
  }

  private sendGameplayPacket(player: RoomPlayerSession, packet: UdpWirePacket): boolean {
    if (this.udpServer.sendToSession(player.udpToken, packet)) {
      return true;
    }
    if (this.webrtcBridge.sendPacket(player.sessionId, packet)) {
      return true;
    }
    // WebSocket fallback only while UDP/WebRTC DataChannel is handshaking or blocked
    if (
      packet.type === 'SNAPSHOT' ||
      packet.type === 'EVENT' ||
      packet.type === 'PONG'
    ) {
      this.sendControl(player, packet);
      return true;
    }
    return false;
  }

  private sendControl(player: RoomPlayerSession, msg: ControlServerMessage): void {
    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(JSON.stringify(msg));
    }
  }
}
