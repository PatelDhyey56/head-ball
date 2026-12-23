import { Client, type Room } from 'colyseus.js';
import {
  CLIENT_MESSAGES,
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  ERROR_CODES,
  HEAD_BALL_ROOM_NAME,
  SERVER_MESSAGES,
  isValidRoomCode,
  normalizeRoomCode,
  sanitizeNickname,
  type ApiErrorResponse,
  type PlayerActionMessage,
  type PlayerInputMessage,
  type PlayerMeta,
  type PongMessage,
  type ResolveRoomResponse,
  type RoomCreateConfig,
  type RoomStateSummary,
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import {
  NetworkImpairmentSimulator,
  type NetworkImpairmentConfig,
} from './NetworkImpairment.js';
import type { GameTransport, RoomSessionInfo, TransportHandlers } from './TransportAdapter.js';

const RECONNECT_STORAGE_KEY = 'headball_reconnect_session_v1';

interface StoredReconnectSession {
  reconnectionToken: string;
  roomCode: string;
  savedAt: number;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]' || normalized === '::1';
}

function tryGetHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return null;
  }
}

function resolveEndpoints(): { httpUrl: string; wsUrl: string } {
  const envHttp = (import.meta.env.VITE_SERVER_URL as string | undefined)?.trim();
  const envWs = (import.meta.env.VITE_WS_URL as string | undefined)?.trim();
  const { protocol, hostname, host, port, origin } = window.location;
  const pageIsLoopback = isLoopbackHost(hostname);

  // Ignore loopback env overrides (e.g. localhost) when the app is accessed from a hosted domain or LAN IP
  const envHttpHost = envHttp ? tryGetHostname(envHttp) : null;
  const usableEnvHttp = envHttp && (!envHttpHost || !isLoopbackHost(envHttpHost) || pageIsLoopback) ? envHttp : '';

  const envWsHost = envWs ? tryGetHostname(envWs) : null;
  const usableEnvWs = envWs && (!envWsHost || !isLoopbackHost(envWsHost) || pageIsLoopback) ? envWs : '';

  if (usableEnvHttp) {
    const cleanHttp = usableEnvHttp.replace(/\/+$/, '');
    const wsFromHttp = cleanHttp.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    return {
      httpUrl: cleanHttp,
      wsUrl: (usableEnvWs || wsFromHttp).replace(/\/+$/, ''),
    };
  }

  const wsProto = protocol === 'https:' ? 'wss:' : 'ws:';
  const envBackendHost = (import.meta.env.VITE_BACKEND_HOST || '').trim();
  const backendPort = import.meta.env.VITE_BACKEND_PORT || '2567';
  const devPort = import.meta.env.VITE_CLIENT_PORT || '5173';
  const previewPort = import.meta.env.VITE_PREVIEW_PORT || '4173';

  // In HTTP dev/preview mode (when not served directly from backendPort), route to configured backend host/port
  if (
    protocol === 'http:' &&
    port !== backendPort &&
    (import.meta.env.DEV || port === devPort || port === previewPort)
  ) {
    const targetHost =
      envBackendHost && (!isLoopbackHost(envBackendHost) || pageIsLoopback)
        ? envBackendHost
        : hostname;
    return {
      httpUrl: `${protocol}//${targetHost}:${backendPort}`,
      wsUrl: `${wsProto}//${targetHost}:${backendPort}`,
    };
  }

  // Hosted / HTTPS / single-server production: use the current origin & host automatically
  return {
    httpUrl: origin,
    wsUrl: usableEnvWs ? usableEnvWs.replace(/\/+$/, '') : `${wsProto}//${host}`,
  };
}

function toRoomSummary(rawState: Record<string, unknown>): RoomStateSummary {
  const playersMap = rawState.players as Map<string, Record<string, unknown>> | undefined;
  const players: PlayerMeta[] = [];

  if (playersMap && typeof playersMap.forEach === 'function') {
    playersMap.forEach((p) => {
      players.push({
        sessionId: String(p.sessionId ?? ''),
        slot: (Number(p.slot) === 1 ? 1 : 0) as 0 | 1,
        nickname: String(p.nickname ?? 'Player'),
        ready: Boolean(p.ready),
        connected: Boolean(p.connected),
        score: Number(p.score ?? 0),
        rematchRequested: Boolean(p.rematchRequested),
        reconnectDeadlineMs: Number(p.reconnectDeadlineMs ?? 0),
      });
    });
  }

  players.sort((a, b) => a.slot - b.slot);

  return {
    roomCode: String(rawState.roomCode ?? ''),
    phase: (rawState.phase as RoomStateSummary['phase']) ?? 'WAITING',
    countdownSeconds: Number(rawState.countdownSeconds ?? 0),
    timeRemainingMs: Number(rawState.timeRemainingMs ?? 90_000),
    winnerSlot: (Number(rawState.winnerSlot ?? -1) as 0 | 1 | -1),
    endReason: (rawState.endReason as RoomStateSummary['endReason']) ?? 'NONE',
    pausedForDisconnect: Boolean(rawState.pausedForDisconnect),
    tickRateHz: Number(rawState.tickRateHz ?? DEFAULT_TICK_RATE_HZ),
    snapshotRateHz: Number(rawState.snapshotRateHz ?? DEFAULT_SNAPSHOT_RATE_HZ),
    players,
  };
}

export class ColyseusTransportAdapter implements GameTransport {
  private readonly httpUrl: string;
  private readonly client: Client;
  private readonly impairment = new NetworkImpairmentSimulator();
  private room: Room | null = null;
  private handlers: TransportHandlers = {};
  private intentionalLeave = false;

  constructor() {
    const endpoints = resolveEndpoints();
    this.httpUrl = endpoints.httpUrl;
    this.client = new Client(endpoints.wsUrl);
  }

  setHandlers(handlers: TransportHandlers): void {
    this.handlers = handlers;
  }

  setImpairmentConfig(config: Partial<NetworkImpairmentConfig>): void {
    this.impairment.setConfig(config);
  }

  getImpairmentConfig(): NetworkImpairmentConfig {
    return this.impairment.getConfig();
  }

  hasStoredSession(): { roomCode: string } | null {
    try {
      const raw = window.sessionStorage.getItem(RECONNECT_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoredReconnectSession;
      if (!parsed.reconnectionToken || Date.now() - parsed.savedAt > 120_000) {
        window.sessionStorage.removeItem(RECONNECT_STORAGE_KEY);
        return null;
      }
      return { roomCode: parsed.roomCode || 'MATCH' };
    } catch {
      return null;
    }
  }

  clearStoredSession(): void {
    try {
      window.sessionStorage.removeItem(RECONNECT_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  private saveStoredSession(room: Room, roomCode: string): void {
    try {
      if (!room.reconnectionToken) return;
      const payload: StoredReconnectSession = {
        reconnectionToken: room.reconnectionToken,
        roomCode,
        savedAt: Date.now(),
      };
      window.sessionStorage.setItem(RECONNECT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage errors
    }
  }

  async createRoom(nickname: string, config?: RoomCreateConfig): Promise<RoomSessionInfo> {
    const safeName = sanitizeNickname(nickname);
    this.intentionalLeave = false;

    const room = await this.client.create(HEAD_BALL_ROOM_NAME, {
      nickname: safeName,
      ...(config?.tickRateHz !== undefined ? { tickRateHz: config.tickRateHz } : {}),
      ...(config?.snapshotRateHz !== undefined ? { snapshotRateHz: config.snapshotRateHz } : {}),
      ...(config?.matchDurationMs !== undefined ? { matchDurationMs: config.matchDurationMs } : {}),
    });
    return this.attachRoom(room);
  }

  async joinRoomByCode(rawCode: string, nickname: string): Promise<RoomSessionInfo> {
    const normalized = normalizeRoomCode(rawCode);
    if (!isValidRoomCode(normalized)) {
      throw new Error('Invalid room code. Please enter a valid 6-character code.');
    }

    const res = await fetch(`${this.httpUrl}/api/rooms/${encodeURIComponent(normalized)}`);
    if (!res.ok) {
      let errMessage = 'Unable to join room.';
      try {
        const body = (await res.json()) as ApiErrorResponse;
        if (body?.message) {
          errMessage = body.message;
        }
      } catch {
        // Fallback generic message
      }
      throw new Error(errMessage);
    }

    const resolved = (await res.json()) as ResolveRoomResponse;
    this.intentionalLeave = false;
    const safeName = sanitizeNickname(nickname);

    try {
      const room = await this.client.joinById(resolved.roomId, {
        nickname: safeName,
        roomCode: resolved.roomCode,
      });
      return this.attachRoom(room);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(ERROR_CODES.ROOM_FULL)) {
        throw new Error('This room is full (2/2 players).');
      }
      if (msg.includes(ERROR_CODES.ROOM_STARTED)) {
        throw new Error('This match has already started.');
      }
      if (msg.includes(ERROR_CODES.ROOM_EXPIRED)) {
        throw new Error('This room has expired.');
      }
      throw new Error(msg);
    }
  }

  async reconnectStoredSession(): Promise<RoomSessionInfo | null> {
    let stored: StoredReconnectSession | null = null;
    try {
      const raw = window.sessionStorage.getItem(RECONNECT_STORAGE_KEY);
      if (!raw) return null;
      stored = JSON.parse(raw) as StoredReconnectSession;
    } catch {
      return null;
    }

    if (!stored?.reconnectionToken) return null;
    this.intentionalLeave = false;

    try {
      const room = await this.client.reconnect(stored.reconnectionToken);
      return this.attachRoom(room);
    } catch {
      this.clearStoredSession();
      return null;
    }
  }

  private async attachRoom(room: Room): Promise<RoomSessionInfo> {
    this.room = room;
    let initialRoomCode = '';

    const emitState = () => {
      if (!room.state) return;
      const summary = toRoomSummary(room.state as unknown as Record<string, unknown>);
      if (summary.roomCode) {
        initialRoomCode = summary.roomCode;
        this.saveStoredSession(room, summary.roomCode);
      }
      if (summary.phase === 'ENDED') {
        this.clearStoredSession();
      }
      this.handlers.onStateChange?.(summary);
    };

    room.onStateChange(() => {
      emitState();
    });

    room.onMessage(SERVER_MESSAGES.SNAPSHOT, (snapshot: WorldSnapshot) => {
      this.impairment.scheduleInboundSnapshot(() => {
        this.handlers.onSnapshot?.(snapshot);
      });
    });

    room.onMessage(SERVER_MESSAGES.EVENT, (event: ServerEvent) => {
      this.handlers.onEvent?.(event);
    });

    room.onMessage(SERVER_MESSAGES.PONG, (pong: PongMessage) => {
      this.handlers.onPong?.(pong);
    });

    room.onError((code, message) => {
      this.handlers.onError?.(`Connection error (${code}): ${message ?? 'Unknown error'}`);
    });

    room.onLeave((code) => {
      if (this.intentionalLeave || code === 1000 || code === 4000) {
        this.clearStoredSession();
      }
      this.room = null;
      this.handlers.onDisconnect?.(code, this.intentionalLeave ? 'Left room' : 'Disconnected');
    });

    // Wait briefly if state hasn't arrived yet so roomCode is populated
    if (!room.state || !(room.state as unknown as Record<string, unknown>).roomCode) {
      await new Promise<void>((resolve) => {
        const timeout = window.setTimeout(resolve, 400);
        room.onStateChange.once(() => {
          window.clearTimeout(timeout);
          resolve();
        });
      });
    }

    emitState();

    return {
      roomId: room.roomId,
      sessionId: room.sessionId,
      roomCode: initialRoomCode || String((room.state as unknown as Record<string, unknown>)?.roomCode ?? ''),
    };
  }

  sendInput(input: PlayerInputMessage): void {
    const room = this.room;
    if (!room) return;
    this.impairment.scheduleOutbound(() => {
      if (this.room === room) {
        room.send(CLIENT_MESSAGES.INPUT, input);
      }
    });
  }

  sendAction(action: PlayerActionMessage): void {
    const room = this.room;
    if (!room) return;
    this.impairment.scheduleOutbound(() => {
      if (this.room === room) {
        room.send(CLIENT_MESSAGES.ACTION, action);
      }
    });
  }

  sendReady(ready: boolean): void {
    this.room?.send(CLIENT_MESSAGES.READY, { ready });
  }

  sendRematch(request: boolean): void {
    this.room?.send(CLIENT_MESSAGES.REMATCH, { request });
  }

  sendPing(clientTime: number): void {
    this.room?.send(CLIENT_MESSAGES.PING, { clientTime });
  }

  sendResync(): void {
    this.room?.send(CLIENT_MESSAGES.RESYNC);
  }

  sendConfig(config: { snapshotRateHz?: number }): void {
    this.room?.send(CLIENT_MESSAGES.CONFIG, config);
  }

  async leave(consented: boolean = true): Promise<void> {
    this.intentionalLeave = consented;
    if (consented) {
      this.clearStoredSession();
    }
    const current = this.room;
    this.room = null;
    if (current) {
      await current.leave(consented);
    }
  }
}
