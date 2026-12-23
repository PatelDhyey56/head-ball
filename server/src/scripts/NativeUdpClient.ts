import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  decodeUdpPacket,
  encodeUdpPacket,
  type ControlClientMessage,
  type ControlServerMessage,
  type PingMessage,
  type PlayerActionMessage,
  type PlayerInputMessage,
  type PongMessage,
  type RoomCreateConfig,
  type RoomStateSummary,
  type ServerEvent,
  type UdpWirePacket,
  type WorldSnapshot,
} from '@headball/shared';

export interface NativeUdpSession {
  roomId: string;
  sessionId: string;
  roomCode: string;
  reconnectionToken: string;
  udpToken: string;
  udpPort: number;
  udpHost: string;
  state: RoomStateSummary;
}

/**
 * Native Node.js multiplayer client using WebSocket `/ws` for control/signaling
 * and raw `node:dgram` (UDP4) sockets for real-time inputs, actions, pings, and snapshots.
 */
export class NativeUdpClient {
  private ws: WebSocket | null = null;
  private udpSocket: dgram.Socket | null = null;
  private targetUdpHost = '127.0.0.1';
  private targetUdpPort = 0;
  private udpToken = '';
  private udpReady = false;

  sessionId = '';
  roomId = '';
  roomCode = '';
  reconnectionToken = '';
  state: RoomStateSummary | null = null;

  private pendingRequests = new Map<
    string,
    {
      resolve: (msg: Extract<ControlServerMessage, { type: 'ROOM_JOINED' }>) => void;
      reject: (err: Error) => void;
    }
  >();
  private snapshotListeners = new Set<(snap: WorldSnapshot) => void>();
  private eventListeners = new Set<(event: ServerEvent) => void>();
  private pongListeners = new Set<(pong: PongMessage) => void>();
  private stateListeners = new Set<(state: RoomStateSummary) => void>();

  constructor(private readonly wsUrl: string, private readonly udpHostOverride?: string) {}

  onSnapshot(cb: (snap: WorldSnapshot) => void): void {
    this.snapshotListeners.add(cb);
  }

  onEvent(cb: (event: ServerEvent) => void): void {
    this.eventListeners.add(cb);
  }

  onPong(cb: (pong: PongMessage) => void): void {
    this.pongListeners.add(cb);
  }

  onStateChange(cb: (state: RoomStateSummary) => void): void {
    this.stateListeners.add(cb);
  }

  isUdpReady(): boolean {
    return this.udpReady;
  }

  async createRoom(nickname: string, config?: RoomCreateConfig): Promise<NativeUdpSession> {
    await this.ensureWsConnected();
    const requestId = randomUUID();
    const joined = await this.sendJoinRequest(requestId, {
      type: 'CREATE_ROOM',
      requestId,
      nickname,
      config,
    });
    return this.finalizeSession(joined);
  }

  async joinByCode(roomCode: string, nickname: string): Promise<NativeUdpSession> {
    await this.ensureWsConnected();
    const requestId = randomUUID();
    const joined = await this.sendJoinRequest(requestId, {
      type: 'JOIN_ROOM',
      requestId,
      roomCode,
      nickname,
    });
    return this.finalizeSession(joined);
  }

  async reconnect(reconnectionToken: string): Promise<NativeUdpSession> {
    await this.ensureWsConnected();
    const requestId = randomUUID();
    const joined = await this.sendJoinRequest(requestId, {
      type: 'RECONNECT_ROOM',
      requestId,
      reconnectionToken,
    });
    return this.finalizeSession(joined);
  }

  sendReady(ready: boolean): void {
    this.sendWs({ type: 'READY', ready });
  }

  sendRematch(request: boolean): void {
    this.sendWs({ type: 'REMATCH', request });
  }

  sendInput(input: PlayerInputMessage): void {
    if (this.udpReady) {
      this.sendUdp({ type: 'INPUT', sessionToken: this.udpToken, data: input });
    } else {
      this.sendWs({ type: 'INPUT', data: input });
    }
  }

  sendAction(action: PlayerActionMessage): void {
    if (this.udpReady) {
      this.sendUdp({ type: 'ACTION', sessionToken: this.udpToken, data: action });
    } else {
      this.sendWs({ type: 'ACTION', data: action });
    }
  }

  sendPing(ping: PingMessage): void {
    if (this.udpReady) {
      this.sendUdp({ type: 'PING', sessionToken: this.udpToken, data: ping });
    } else {
      this.sendWs({ type: 'PING', data: ping });
    }
  }

  async leave(consented = true): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendWs({ type: 'LEAVE', consented });
      await new Promise<void>((resolve) => {
        const w = this.ws!;
        const timer = setTimeout(resolve, 250);
        w.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await this.closeSockets();
  }

  private async ensureWsConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    await this.closeSockets();
    const ws = new WebSocket(`${this.wsUrl.replace(/\/+$/, '')}/ws`, {
      perMessageDeflate: false,
    });
    this.ws = ws;

    ws.on('message', (raw) => {
      let msg: ControlServerMessage;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        msg = JSON.parse(text) as ControlServerMessage;
      } catch {
        return;
      }

      if (msg.type === 'ROOM_JOINED') {
        const pending = this.pendingRequests.get(msg.requestId);
        if (pending) {
          this.pendingRequests.delete(msg.requestId);
          pending.resolve(msg);
        }
        return;
      }

      if (msg.type === 'ROOM_ERROR') {
        if (msg.requestId) {
          const pending = this.pendingRequests.get(msg.requestId);
          if (pending) {
            this.pendingRequests.delete(msg.requestId);
            pending.reject(new Error(msg.message));
          }
        }
        return;
      }

      if (msg.type === 'ROOM_STATE') {
        this.state = msg.state;
        this.stateListeners.forEach((cb) => cb(msg.state));
      } else if (msg.type === 'SNAPSHOT') {
        this.snapshotListeners.forEach((cb) => cb(msg.data));
      } else if (msg.type === 'EVENT') {
        this.eventListeners.forEach((cb) => cb(msg.data));
      } else if (msg.type === 'PONG') {
        this.pongListeners.forEach((cb) => cb(msg.data));
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        ws.off('open', onOpen);
        reject(err);
      };
      const onOpen = () => {
        ws.off('error', onError);
        resolve();
      };
      ws.once('error', onError);
      ws.once('open', onOpen);
    });
  }

  private sendJoinRequest(
    requestId: string,
    payload: ControlClientMessage
  ): Promise<Extract<ControlServerMessage, { type: 'ROOM_JOINED' }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error('Room request timed out'));
      }, 5000);

      this.pendingRequests.set(requestId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.sendWs(payload);
    });
  }

  private async finalizeSession(
    joined: Extract<ControlServerMessage, { type: 'ROOM_JOINED' }>
  ): Promise<NativeUdpSession> {
    this.sessionId = joined.sessionId;
    this.roomId = joined.roomId;
    this.roomCode = joined.roomCode;
    this.reconnectionToken = joined.reconnectionToken;
    this.udpToken = joined.udpToken;
    this.state = joined.state;
    this.targetUdpPort = joined.udpPort;
    const rawHost = this.udpHostOverride || joined.udpHost || '127.0.0.1';
    this.targetUdpHost =
      rawHost === '0.0.0.0' || rawHost === '::' || rawHost === '[::]' ? '127.0.0.1' : rawHost;

    await this.bindUdpAndHandshake();

    return {
      roomId: this.roomId,
      sessionId: this.sessionId,
      roomCode: this.roomCode,
      reconnectionToken: this.reconnectionToken,
      udpToken: this.udpToken,
      udpPort: this.targetUdpPort,
      udpHost: this.targetUdpHost,
      state: joined.state,
    };
  }

  private async bindUdpAndHandshake(): Promise<void> {
    if (this.udpSocket) {
      await new Promise<void>((resolve) => {
        this.udpSocket!.close(() => resolve());
      });
      this.udpSocket = null;
    }
    this.udpReady = false;

    const sock = dgram.createSocket('udp4');
    this.udpSocket = sock;

    sock.on('message', (buf) => {
      const packet = decodeUdpPacket(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      if (!packet) return;

      if (packet.type === 'HELLO_ACK') {
        this.udpReady = true;
      } else if (packet.type === 'SNAPSHOT') {
        this.snapshotListeners.forEach((cb) => cb(packet.data));
      } else if (packet.type === 'EVENT') {
        this.eventListeners.forEach((cb) => cb(packet.data));
      } else if (packet.type === 'PONG') {
        this.pongListeners.forEach((cb) => cb(packet.data));
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        sock.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        sock.off('error', onError);
        resolve();
      };
      sock.once('error', onError);
      sock.once('listening', onListening);
      sock.bind(0);
    });

    // Send HELLO datagrams until HELLO_ACK arrives
    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const sendHello = () => {
        this.sendUdp({ type: 'HELLO', sessionToken: this.udpToken });
      };
      sendHello();
      const timer = setInterval(() => {
        if (this.udpReady) {
          clearInterval(timer);
          resolve();
          return;
        }
        if (Date.now() - started > 3000) {
          clearInterval(timer);
          reject(new Error('Native UDP handshake timed out'));
          return;
        }
        sendHello();
      }, 25);
    });
  }

  private sendUdp(packet: UdpWirePacket): void {
    if (!this.udpSocket || !this.targetUdpPort) return;
    const bytes = encodeUdpPacket(packet);
    this.udpSocket.send(bytes, this.targetUdpPort, this.targetUdpHost);
  }

  private sendWs(msg: ControlClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private async closeSockets(): Promise<void> {
    this.udpReady = false;
    if (this.udpSocket) {
      const sock = this.udpSocket;
      this.udpSocket = null;
      await new Promise<void>((resolve) => {
        sock.close(() => resolve());
      });
    }
    if (this.ws) {
      const w = this.ws;
      this.ws = null;
      if (w.readyState === WebSocket.OPEN || w.readyState === WebSocket.CONNECTING) {
        w.close();
      }
    }
  }
}
