import { WebSocket } from 'ws';
import {
  ERROR_CODES,
  type ControlClientMessage,
  type ControlServerMessage,
  type RoomCreateConfig,
} from '@headball/shared';
import type { ServerConfig } from '../config.js';
import type { NativeUdpServer } from '../network/NativeUdpServer.js';
import type { WebRtcUdpBridge } from '../network/WebRtcUdpBridge.js';
import { MatchRoom, type MatchRoomJoinResult } from './MatchRoom.js';
import { roomRegistry } from './roomRegistry.js';

interface BoundSocketContext {
  room: MatchRoom;
  sessionId: string;
}

/**
 * Manages active UDP + WebRTC MatchRooms, WebSocket signaling connections,
 * room-code resolution, and session reconnection tokens.
 */
export class RoomManager {
  private readonly config: ServerConfig;
  private readonly udpServer: NativeUdpServer;
  private readonly webrtcBridge: WebRtcUdpBridge;
  private rooms = new Map<string, MatchRoom>();
  private reconnectIndex = new Map<string, MatchRoom>();

  constructor(
    config: ServerConfig,
    udpServer: NativeUdpServer,
    webrtcBridge: WebRtcUdpBridge
  ) {
    this.config = config;
    this.udpServer = udpServer;
    this.webrtcBridge = webrtcBridge;
  }

  handleWsConnection(ws: WebSocket): void {
    let bound: BoundSocketContext | null = null;

    const sendRaw = (msg: ControlServerMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    const sendJoined = (requestId: string, result: MatchRoomJoinResult) => {
      sendRaw({
        type: 'ROOM_JOINED',
        requestId,
        roomId: result.roomId,
        sessionId: result.sessionId,
        roomCode: result.roomCode,
        reconnectionToken: result.reconnectionToken,
        udpToken: result.udpToken,
        udpPort: this.udpServer.getBoundPort(),
        udpHost: this.config.udpHost,
        iceServers: this.config.iceServers,
        state: result.state,
      });
    };

    ws.on('message', (raw) => {
      let msg: ControlClientMessage;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        msg = JSON.parse(text) as ControlClientMessage;
      } catch {
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'CREATE_ROOM') {
        if (bound) {
          sendRaw({
            type: 'ROOM_ERROR',
            requestId: msg.requestId,
            message: 'Already attached to a room.',
          });
          return;
        }
        try {
          const room = this.createRoom(msg.config);
          const result = room.joinPlayer(msg.nickname, undefined, ws);
          this.reconnectIndex.set(result.reconnectionToken, room);
          bound = { room, sessionId: result.sessionId };
          sendJoined(msg.requestId, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to create room.';
          sendRaw({ type: 'ROOM_ERROR', requestId: msg.requestId, message });
        }
        return;
      }

      if (msg.type === 'JOIN_ROOM') {
        if (bound) {
          sendRaw({
            type: 'ROOM_ERROR',
            requestId: msg.requestId,
            message: 'Already attached to a room.',
          });
          return;
        }
        const resolved = roomRegistry.resolve(msg.roomCode);
        if (!resolved.ok) {
          sendRaw({
            type: 'ROOM_ERROR',
            requestId: msg.requestId,
            code: resolved.code,
            message: `${resolved.code}: ${resolved.message}`,
          });
          return;
        }
        const room = this.rooms.get(resolved.entry.roomId);
        if (!room || room.isDisposed()) {
          sendRaw({
            type: 'ROOM_ERROR',
            requestId: msg.requestId,
            code: ERROR_CODES.ROOM_NOT_FOUND,
            message: `${ERROR_CODES.ROOM_NOT_FOUND}: Room no longer exists.`,
          });
          return;
        }
        try {
          const result = room.joinPlayer(msg.nickname, resolved.entry.roomCode, ws);
          this.reconnectIndex.set(result.reconnectionToken, room);
          bound = { room, sessionId: result.sessionId };
          sendJoined(msg.requestId, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to join room.';
          sendRaw({ type: 'ROOM_ERROR', requestId: msg.requestId, message });
        }
        return;
      }

      if (msg.type === 'RECONNECT_ROOM') {
        if (bound) return;
        const room = this.reconnectIndex.get(msg.reconnectionToken);
        if (!room || room.isDisposed()) {
          sendRaw({
            type: 'ROOM_ERROR',
            requestId: msg.requestId,
            code: ERROR_CODES.ROOM_EXPIRED,
            message: 'Previous match session expired.',
          });
          return;
        }
        const result = room.reconnectPlayer(msg.reconnectionToken, ws);
        if (!result) {
          sendRaw({
            type: 'ROOM_ERROR',
            requestId: msg.requestId,
            code: ERROR_CODES.ROOM_EXPIRED,
            message: 'Failed to reconnect to match.',
          });
          return;
        }
        bound = { room, sessionId: result.sessionId };
        sendJoined(msg.requestId, result);
        return;
      }

      if (!bound) return;

      if (msg.type === 'LEAVE') {
        const target = bound;
        bound = null;
        target.room.handlePlayerDisconnect(target.sessionId, Boolean(msg.consented));
        ws.close(msg.consented ? 1000 : 4001, msg.consented ? 'Left room' : 'Drop');
        return;
      }

      bound.room.handleControlMessage(bound.sessionId, msg);
    });

    ws.on('close', (code) => {
      if (!bound) return;
      const target = bound;
      bound = null;
      const consented = code === 1000 || code === 4000;
      target.room.handlePlayerDisconnect(target.sessionId, consented);
    });
  }

  private createRoom(options?: RoomCreateConfig): MatchRoom {
    const room = new MatchRoom(
      this.config,
      options,
      this.udpServer,
      this.webrtcBridge,
      (roomId, tokens) => {
        this.rooms.delete(roomId);
        for (const t of tokens) {
          this.reconnectIndex.delete(t);
        }
      }
    );
    this.rooms.set(room.roomId, room);
    return room;
  }

  async disposeAll(): Promise<void> {
    const list = Array.from(this.rooms.values());
    for (const room of list) {
      room.dispose();
    }
    this.rooms.clear();
    this.reconnectIndex.clear();
  }
}
