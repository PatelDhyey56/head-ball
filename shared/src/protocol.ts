import type { ServerSimTelemetry } from './telemetry.js';

export type MatchPhase = 'WAITING' | 'COUNTDOWN' | 'PLAYING' | 'GOAL_PAUSE' | 'ENDED';

export type EndReason = 'NONE' | 'TIME_UP' | 'FORFEIT';

export type PlayerSlot = 0 | 1;

export type MoveDirection = -1 | 0 | 1;

export type PlayerActionType = 'KICK' | 'JUMP_PRESS';

export interface RedundantInputAction {
  actionId: number;
  type: PlayerActionType;
  viewTick?: number;
}

export interface PlayerInputMessage {
  seq: number;
  move: MoveDirection;
  jump: boolean;
  kick: boolean;
  clientTime: number;
  targetTick?: number;
  viewTick?: number;
  jumpActionId?: number;
  kickActionId?: number;
  recentActions?: RedundantInputAction[];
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

export type NetworkTransportMode =
  | 'WEBRTC_UDP'
  | 'NATIVE_DGRAM_UDP'
  | 'WS_FALLBACK'
  | 'LOCAL_PRACTICE';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type UdpWirePacket =
  | { type: 'HELLO'; sessionToken: string }
  | { type: 'HELLO_ACK'; sessionId: string; transport: 'NATIVE_DGRAM_UDP' | 'WEBRTC_UDP' }
  | { type: 'INPUT'; sessionToken?: string; data: PlayerInputMessage }
  | { type: 'ACTION'; sessionToken?: string; data: PlayerActionMessage }
  | { type: 'PING'; sessionToken?: string; data: PingMessage }
  | { type: 'PONG'; data: PongMessage }
  | { type: 'SNAPSHOT'; data: WorldSnapshot }
  | { type: 'EVENT'; data: ServerEvent };

export type ControlClientMessage =
  | { type: 'CREATE_ROOM'; requestId: string; nickname: string; config?: RoomCreateConfig }
  | { type: 'JOIN_ROOM'; requestId: string; roomCode: string; nickname: string }
  | { type: 'RECONNECT_ROOM'; requestId: string; reconnectionToken: string }
  | { type: 'READY'; ready: boolean }
  | { type: 'REMATCH'; request: boolean }
  | { type: 'RESYNC' }
  | { type: 'CONFIG'; snapshotRateHz?: number }
  | { type: 'LEAVE'; consented?: boolean }
  | { type: 'RTC_OFFER'; sdp: string; sdpType: 'offer' }
  | {
      type: 'RTC_ICE';
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | { type: 'INPUT'; data: PlayerInputMessage }
  | { type: 'ACTION'; data: PlayerActionMessage }
  | { type: 'PING'; data: PingMessage };

export type ControlServerMessage =
  | {
      type: 'ROOM_JOINED';
      requestId: string;
      roomId: string;
      sessionId: string;
      roomCode: string;
      reconnectionToken: string;
      udpToken: string;
      udpPort: number;
      udpHost?: string;
      iceServers: IceServerConfig[];
      state: RoomStateSummary;
    }
  | { type: 'ROOM_ERROR'; requestId?: string; code?: string; message: string }
  | { type: 'ROOM_STATE'; state: RoomStateSummary }
  | { type: 'RTC_ANSWER'; sdp: string; sdpType: 'answer' }
  | {
      type: 'RTC_ICE';
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | { type: 'EVENT'; data: ServerEvent }
  | { type: 'SNAPSHOT'; data: WorldSnapshot }
  | { type: 'PONG'; data: PongMessage };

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
