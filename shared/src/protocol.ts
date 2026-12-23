import type { ServerSimTelemetry } from './telemetry.js';

export type MatchPhase = 'WAITING' | 'COUNTDOWN' | 'PLAYING' | 'GOAL_PAUSE' | 'ENDED';

export type EndReason = 'NONE' | 'TIME_UP' | 'FORFEIT';

export type PlayerSlot = 0 | 1;

export type MoveDirection = -1 | 0 | 1;

export type PlayerActionType = 'KICK' | 'JUMP_PRESS';

export interface PlayerInputMessage {
  seq: number;
  move: MoveDirection;
  jump: boolean;
  kick: boolean;
  clientTime: number;
  targetTick?: number;
  viewTick?: number;
}

export interface PlayerActionMessage {
  actionId: number;
  type: PlayerActionType;
  clientTime: number;
  clientTick?: number;
  viewTick?: number;
}

export interface PlayerSnapshot {
  slot: PlayerSlot;
  sessionId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  grounded: boolean;
  facing: -1 | 1;
  move?: MoveDirection;
  kickCooldownMs: number;
  kickAnimMs: number;
  ackSeq: number;
  connected: boolean;
}

export interface BallSnapshot {
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  angularVelocity: number;
  passThroughSlot?: PlayerSlot | null;
}

export interface WorldSnapshot {
  tick: number;
  serverTime: number;
  phase: MatchPhase;
  timeRemainingMs: number;
  countdownMs: number;
  scores: [number, number];
  players: [PlayerSnapshot | null, PlayerSnapshot | null];
  ball: BallSnapshot;
  pausedForDisconnect: boolean;
  tickDurationMs?: number;
  droppedTicks?: number;
  simTelemetry?: ServerSimTelemetry;
}

export type ServerEvent =
  | {
      id: number;
      type: 'MATCH_STARTED';
      tick: number;
    }
  | {
      id: number;
      type: 'BALL_KICKED';
      tick: number;
      slot: PlayerSlot;
      power: number;
    }
  | {
      id: number;
      type: 'PLAYER_JUMPED';
      tick: number;
      slot: PlayerSlot;
    }
  | {
      id: number;
      type: 'GOAL_SCORED';
      tick: number;
      scoringSlot: PlayerSlot;
      scores: [number, number];
    }
  | {
      id: number;
      type: 'MATCH_ENDED';
      tick: number;
      winnerSlot: PlayerSlot | -1;
      reason: EndReason;
      scores: [number, number];
    };

export interface PlayerMeta {
  sessionId: string;
  slot: PlayerSlot;
  nickname: string;
  ready: boolean;
  connected: boolean;
  score: number;
  rematchRequested: boolean;
  reconnectDeadlineMs: number;
}

export interface RoomCreateConfig {
  tickRateHz?: number;
  snapshotRateHz?: number;
  matchDurationMs?: number;
}

export interface RoomStateSummary {
  roomCode: string;
  phase: MatchPhase;
  countdownSeconds: number;
  timeRemainingMs: number;
  winnerSlot: PlayerSlot | -1;
  endReason: EndReason;
  pausedForDisconnect: boolean;
  tickRateHz: number;
  snapshotRateHz: number;
  players: PlayerMeta[];
}

export interface RoomJoinOptions extends RoomCreateConfig {
  nickname: string;
  roomCode?: string;
}

export interface ResolveRoomResponse {
  roomId: string;
  roomCode: string;
}

export interface ApiErrorResponse {
  code: string;
  message: string;
}

export interface PingMessage {
  clientTime: number;
}

export interface PongMessage {
  clientTime: number;
  serverTime: number;
  serverReceiveTime?: number;
  serverTick: number;
}

export const CLIENT_MESSAGES = {
  INPUT: 'input',
  ACTION: 'action',
  READY: 'ready',
  REMATCH: 'rematch',
  PING: 'ping',
  RESYNC: 'resync',
  CONFIG: 'config',
} as const;

export const SERVER_MESSAGES = {
  SNAPSHOT: 'snapshot',
  EVENT: 'event',
  PONG: 'pong',
  ERROR: 'error',
} as const;
