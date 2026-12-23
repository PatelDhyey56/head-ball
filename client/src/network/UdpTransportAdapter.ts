import {
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  decodeUdpPacket,
  encodeUdpPacket,
  isValidRoomCode,
  normalizeRoomCode,
  sanitizeNickname,
  type ApiErrorResponse,
  type ControlClientMessage,
  type ControlServerMessage,
  type IceServerConfig,
  type NetworkTransportMode,
  type PlayerActionMessage,
  type PlayerInputMessage,
  type RoomCreateConfig,
  type UdpWirePacket,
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
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1'
  );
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

  const envHttpHost = envHttp ? tryGetHostname(envHttp) : null;
  const usableEnvHttp =
    envHttp && (!envHttpHost || !isLoopbackHost(envHttpHost) || pageIsLoopback) ? envHttp : '';

  const envWsHost = envWs ? tryGetHostname(envWs) : null;
  const usableEnvWs =
    envWs && (!envWsHost || !isLoopbackHost(envWsHost) || pageIsLoopback) ? envWs : '';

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

  return {
    httpUrl: origin,
    wsUrl: usableEnvWs ? usableEnvWs.replace(/\/+$/, '') : `${wsProto}//${host}`,
  };
}

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Browser multiplayer transport using WebRTC unreliable/unordered UDP DataChannels
 * (`ordered: false, maxRetransmits: 0`) for 60 Hz inputs, actions, pings, and snapshots,
 * backed by a lightweight `/ws` signaling & reliable lifecycle channel.
 */
export class UdpTransportAdapter implements GameTransport {
  private ws: WebSocket | null = null;
  private peer: RTCPeerConnection | null = null;
  private udpChannel: RTCDataChannel | null = null;
  private udpOpen = false;
  private handlers: TransportHandlers = {};
  private impairment = new NetworkImpairmentSimulator();
  private intentionalLeave = false;
  private pendingRequests = new Map<
    string,
    {
      resolve: (msg: Extract<ControlServerMessage, { type: 'ROOM_JOINED' }>) => void;
      reject: (err: Error) => void;
    }
  >();

  setHandlers(handlers: TransportHandlers): void {
    this.handlers = handlers;
  }

  setImpairmentConfig(config: Partial<NetworkImpairmentConfig>): void {
    this.impairment.setConfig(config);
  }

  getImpairmentConfig(): NetworkImpairmentConfig {
    return this.impairment.getConfig();
  }

  getTransportMode(): NetworkTransportMode {
    return this.udpOpen && this.udpChannel?.readyState === 'open' ? 'WEBRTC_UDP' : 'WS_FALLBACK';
  }

  hasStoredSession(): { roomCode: string } | null {
    try {
      const raw = window.sessionStorage.getItem(RECONNECT_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoredReconnectSession;
      if (!parsed?.reconnectionToken || !parsed?.roomCode) return null;
      if (Date.now() - parsed.savedAt > 120_000) {
        window.sessionStorage.removeItem(RECONNECT_STORAGE_KEY);
        return null;
      }
      return { roomCode: parsed.roomCode };
    } catch {
      return null;
    }
  }

  clearStoredSession(): void {
    try {
      window.sessionStorage.removeItem(RECONNECT_STORAGE_KEY);
    } catch {
      // ignore storage failure
    }
  }

  private saveStoredSession(reconnectionToken: string, roomCode: string): void {
    try {
      const data: StoredReconnectSession = {
        reconnectionToken,
        roomCode,
        savedAt: Date.now(),
      };
      window.sessionStorage.setItem(RECONNECT_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // ignore storage failure
    }
  }

  async createRoom(nickname: string, config?: RoomCreateConfig): Promise<RoomSessionInfo> {
    this.intentionalLeave = false;
    await this.openControlSocket();
    const requestId = makeRequestId();
    const safeName = sanitizeNickname(nickname);

    const joined = await this.sendJoinRequest(requestId, {
      type: 'CREATE_ROOM',
      requestId,
      nickname: safeName,
      config: {
        tickRateHz: config?.tickRateHz ?? DEFAULT_TICK_RATE_HZ,
        snapshotRateHz: config?.snapshotRateHz ?? DEFAULT_SNAPSHOT_RATE_HZ,
        matchDurationMs: config?.matchDurationMs,
      },
    });

    return this.attachSession(joined);
  }

  async joinRoomByCode(roomCode: string, nickname: string): Promise<RoomSessionInfo> {
    const normalized = normalizeRoomCode(roomCode);
    if (!isValidRoomCode(normalized)) {
      throw new Error('Room code must be 6 valid characters (excluding 0/O/1/I).');
    }

    const { httpUrl } = resolveEndpoints();
    const res = await fetch(`${httpUrl}/api/rooms/${encodeURIComponent(normalized)}`);
    if (!res.ok) {
      let body: ApiErrorResponse | null = null;
      try {
        body = (await res.json()) as ApiErrorResponse;
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(body?.message || `Unable to join room (HTTP ${res.status}).`);
    }

    this.intentionalLeave = false;
    await this.openControlSocket();
    const requestId = makeRequestId();
    const safeName = sanitizeNickname(nickname);

    const joined = await this.sendJoinRequest(requestId, {
      type: 'JOIN_ROOM',
      requestId,
      roomCode: normalized,
      nickname: safeName,
    });

    return this.attachSession(joined);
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
      await this.openControlSocket();
      const requestId = makeRequestId();
      const joined = await this.sendJoinRequest(requestId, {
        type: 'RECONNECT_ROOM',
        requestId,
        reconnectionToken: stored.reconnectionToken,
      });
      return this.attachSession(joined);
    } catch {
      this.clearStoredSession();
      await this.cleanupSockets();
      return null;
    }
  }

  sendInput(input: PlayerInputMessage): void {
    this.impairment.scheduleOutbound(() => {
      if (this.sendUdp({ type: 'INPUT', data: input })) {
        return;
      }
      this.sendControl({ type: 'INPUT', data: input });
    });
  }

  sendAction(action: PlayerActionMessage): void {
    this.impairment.scheduleOutbound(() => {
      if (this.sendUdp({ type: 'ACTION', data: action })) {
        return;
      }
      this.sendControl({ type: 'ACTION', data: action });
    });
  }

  sendReady(ready: boolean): void {
    this.sendControl({ type: 'READY', ready });
  }

  sendRematch(request: boolean): void {
    this.sendControl({ type: 'REMATCH', request });
  }

  sendPing(clientTime: number): void {
    if (this.sendUdp({ type: 'PING', data: { clientTime } })) {
      return;
    }
    this.sendControl({ type: 'PING', data: { clientTime } });
  }

  sendResync(): void {
    this.sendControl({ type: 'RESYNC' });
  }

  sendConfig(config: { snapshotRateHz?: number }): void {
    this.sendControl({ type: 'CONFIG', ...config });
  }

  async leave(consented: boolean = true): Promise<void> {
    this.intentionalLeave = consented;
    if (consented) {
      this.clearStoredSession();
    }
    this.sendControl({ type: 'LEAVE', consented });
    await this.cleanupSockets();
  }

  private async openControlSocket(): Promise<void> {
    await this.cleanupSockets();
    const { wsUrl } = resolveEndpoints();
    const ws = new WebSocket(`${wsUrl.replace(/\/+$/, '')}/ws`);
    this.ws = ws;

    ws.onmessage = (evt) => {
      let msg: ControlServerMessage;
      try {
        msg = JSON.parse(String(evt.data)) as ControlServerMessage;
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
            return;
          }
        }
        this.handlers.onError?.(msg.message);
        return;
      }

      if (msg.type === 'ROOM_STATE') {
        if (msg.state.roomCode && msg.state.phase === 'ENDED') {
          this.clearStoredSession();
        }
        this.handlers.onStateChange?.(msg.state);
      } else if (msg.type === 'RTC_ANSWER') {
        void this.handleRtcAnswer(msg.sdp, msg.sdpType);
      } else if (msg.type === 'RTC_ICE') {
        void this.handleRtcIce(msg);
      } else if (msg.type === 'SNAPSHOT') {
        this.impairment.scheduleInboundSnapshot(() => {
          this.handlers.onSnapshot?.(msg.data);
        });
      } else if (msg.type === 'EVENT') {
        this.handlers.onEvent?.(msg.data);
      } else if (msg.type === 'PONG') {
        this.handlers.onPong?.(msg.data);
      }
    };

    ws.onerror = () => {
      // Handled via close / pending rejections
    };

    ws.onclose = (evt) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.closeWebRtcPeer();
      for (const pending of this.pendingRequests.values()) {
        pending.reject(new Error('Signaling connection closed.'));
      }
      this.pendingRequests.clear();

      if (this.intentionalLeave || evt.code === 1000 || evt.code === 4000) {
        this.clearStoredSession();
      }
      this.handlers.onDisconnect?.(evt.code, this.intentionalLeave ? 'Left room' : 'Disconnected');
    };

    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        reject(new Error('Timed out connecting to match server.'));
      }, 6000);

      ws.onopen = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      ws.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('Unable to connect to match server WebSocket.'));
      };
    });
  }

  private sendJoinRequest(
    requestId: string,
    payload: ControlClientMessage
  ): Promise<Extract<ControlServerMessage, { type: 'ROOM_JOINED' }>> {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error('Room request timed out.'));
      }, 6000);

      this.pendingRequests.set(requestId, {
        resolve: (res) => {
          window.clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          window.clearTimeout(timer);
          reject(err);
        },
      });
      this.sendControl(payload);
    });
  }

  private attachSession(
    joined: Extract<ControlServerMessage, { type: 'ROOM_JOINED' }>
  ): RoomSessionInfo {
    this.saveStoredSession(joined.reconnectionToken, joined.roomCode);
    this.handlers.onStateChange?.(joined.state);
    void this.startWebRtcUdp(joined.iceServers);

    return {
      roomId: joined.roomId,
      sessionId: joined.sessionId,
      roomCode: joined.roomCode,
    };
  }

  private async startWebRtcUdp(iceServers: IceServerConfig[]): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') {
      return;
    }

    this.closeWebRtcPeer();

    try {
      const pc = new RTCPeerConnection({
        iceServers: iceServers.map((s) => ({
          urls: s.urls,
          ...(s.username ? { username: s.username } : {}),
          ...(s.credential ? { credential: s.credential } : {}),
        })),
      });
      this.peer = pc;

      const dc = pc.createDataChannel('udp', {
        ordered: false,
        maxRetransmits: 0,
      });
      dc.binaryType = 'arraybuffer';
      this.udpChannel = dc;

      dc.onopen = () => {
        if (this.udpChannel === dc) {
          this.udpOpen = true;
        }
      };

      dc.onclose = () => {
        if (this.udpChannel === dc) {
          this.udpOpen = false;
        }
      };

      dc.onmessage = (evt) => {
        this.handleRawUdpData(evt.data);
      };

      pc.onicecandidate = (evt) => {
        if (evt.candidate?.candidate) {
          this.sendControl({
            type: 'RTC_ICE',
            candidate: evt.candidate.candidate,
            sdpMid: evt.candidate.sdpMid,
            sdpMLineIndex: evt.candidate.sdpMLineIndex,
          });
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (offer.sdp) {
        this.sendControl({
          type: 'RTC_OFFER',
          sdp: offer.sdp,
          sdpType: 'offer',
        });
      }
    } catch {
      this.closeWebRtcPeer();
    }
  }

  private async handleRtcAnswer(sdp: string, sdpType: 'answer'): Promise<void> {
    if (!this.peer) return;
    try {
      await this.peer.setRemoteDescription({ type: sdpType, sdp });
    } catch {
      this.closeWebRtcPeer();
    }
  }

  private async handleRtcIce(msg: {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }): Promise<void> {
    if (!this.peer || !msg.candidate) return;
    try {
      await this.peer.addIceCandidate({
        candidate: msg.candidate,
        sdpMid: msg.sdpMid ?? undefined,
        sdpMLineIndex: msg.sdpMLineIndex ?? undefined,
      });
    } catch {
      // ignore benign late/invalid candidates
    }
  }

  private handleRawUdpData(data: unknown): void {
    const dispatchPacket = (packet: UdpWirePacket | null) => {
      if (!packet) return;
      if (packet.type === 'SNAPSHOT') {
        this.impairment.scheduleInboundSnapshot(() => {
          this.handlers.onSnapshot?.(packet.data);
        });
      } else if (packet.type === 'EVENT') {
        this.handlers.onEvent?.(packet.data);
      } else if (packet.type === 'PONG') {
        this.handlers.onPong?.(packet.data);
      }
    };

    if (data instanceof ArrayBuffer) {
      dispatchPacket(decodeUdpPacket(data));
    } else if (ArrayBuffer.isView(data)) {
      dispatchPacket(
        decodeUdpPacket(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      );
    } else if (data instanceof Blob) {
      void data.arrayBuffer().then((buf) => dispatchPacket(decodeUdpPacket(buf)));
    }
  }

  private sendUdp(packet: UdpWirePacket): boolean {
    if (!this.udpOpen || !this.udpChannel || this.udpChannel.readyState !== 'open') {
      return false;
    }
    try {
      const encoded = encodeUdpPacket(packet);
      const copy = new Uint8Array(encoded.byteLength);
      copy.set(encoded);
      this.udpChannel.send(copy.buffer);
      return true;
    } catch {
      return false;
    }
  }

  private sendControl(msg: ControlClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private closeWebRtcPeer(): void {
    this.udpOpen = false;
    try {
      this.udpChannel?.close();
    } catch {
      // ignore
    }
    this.udpChannel = null;
    try {
      this.peer?.close();
    } catch {
      // ignore
    }
    this.peer = null;
  }

  private async cleanupSockets(): Promise<void> {
    this.closeWebRtcPeer();
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error('Connection closed.'));
    }
    this.pendingRequests.clear();

    const w = this.ws;
    this.ws = null;
    if (w && (w.readyState === WebSocket.OPEN || w.readyState === WebSocket.CONNECTING)) {
      w.close(1000, 'Client cleanup');
    }
  }
}
