import type {
  NetworkTransportMode,
  PlayerActionMessage,
  PlayerInputMessage,
  PongMessage,
  RoomCreateConfig,
  RoomStateSummary,
  ServerEvent,
  WorldSnapshot,
} from '@headball/shared';
import type { NetworkImpairmentConfig } from './NetworkImpairment.js';

export interface TransportHandlers {
  onStateChange?: (state: RoomStateSummary) => void;
  onSnapshot?: (snapshot: WorldSnapshot) => void;
  onEvent?: (event: ServerEvent) => void;
  onPong?: (pong: PongMessage) => void;
  onDisconnect?: (code: number, reason: string) => void;
  onError?: (message: string) => void;
}

export interface RoomSessionInfo {
  roomId: string;
  sessionId: string;
  roomCode: string;
}

/**
 * Transport boundary isolating gameplay/UI from underlying networking
 * (WebRTC Unreliable UDP + signaling or Offline Bot Practice).
 */
export interface GameTransport {
  createRoom(nickname: string, config?: RoomCreateConfig): Promise<RoomSessionInfo>;
  joinRoomByCode(roomCode: string, nickname: string): Promise<RoomSessionInfo>;
  reconnectStoredSession(): Promise<RoomSessionInfo | null>;
  hasStoredSession(): { roomCode: string } | null;
  clearStoredSession(): void;
  getTransportMode(): NetworkTransportMode;

  sendInput(input: PlayerInputMessage): void;
  sendAction(action: PlayerActionMessage): void;
  sendReady(ready: boolean): void;
  sendRematch(request: boolean): void;
  sendPing(clientTime: number): void;
  sendResync(): void;
  sendConfig(config: { snapshotRateHz?: number }): void;
  leave(consented?: boolean): Promise<void>;

  setHandlers(handlers: TransportHandlers): void;
  setImpairmentConfig(config: Partial<NetworkImpairmentConfig>): void;
  getImpairmentConfig(): NetworkImpairmentConfig;
}
