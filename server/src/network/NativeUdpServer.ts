import dgram, { type RemoteInfo } from 'node:dgram';
import {
  decodeUdpPacket,
  encodeUdpPacket,
  type UdpWirePacket,
} from '@headball/shared';
import { logger } from '../logger.js';

interface RegisteredUdpSession {
  udpToken: string;
  sessionId: string;
  onPacket: (packet: UdpWirePacket) => void;
  endpointKey: string | null;
  rinfo: { address: string; port: number } | null;
}

/**
 * Native Node.js `node:dgram` (UDP4) socket server for zero-HOL-blocking
 * gameplay packets (HELLO, INPUT, ACTION, PING, PONG, SNAPSHOT, EVENT)
 * for native/Node UDP clients and integration/load tests.
 */
export class NativeUdpServer {
  private socket: dgram.Socket | null = null;
  private boundPort = 0;
  private sessionsByToken = new Map<string, RegisteredUdpSession>();
  private tokenByEndpoint = new Map<string, string>();

  async bind(host: string, port: number): Promise<number> {
    if (this.socket) return this.boundPort;

    const socket = dgram.createSocket('udp4');
    this.socket = socket;

    socket.on('error', (err) => {
      logger.warn('NativeUdpServer', 'UDP socket error', {
        message: err.message,
      });
    });

    socket.on('message', (msg, rinfo) => {
      this.handleDatagram(msg, rinfo);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        socket.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        socket.off('error', onError);
        const addr = socket.address();
        this.boundPort = typeof addr === 'object' ? addr.port : port;
        resolve();
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(port, host);
    });

    logger.info('NativeUdpServer', 'Native UDP socket bound', {
      udpHost: host,
      udpPort: this.boundPort,
    });
    return this.boundPort;
  }

  getBoundPort(): number {
    return this.boundPort;
  }

  registerSession(
    udpToken: string,
    sessionId: string,
    onPacket: (packet: UdpWirePacket) => void
  ): void {
    const existing = this.sessionsByToken.get(udpToken);
    if (existing?.endpointKey) {
      this.tokenByEndpoint.delete(existing.endpointKey);
    }
    this.sessionsByToken.set(udpToken, {
      udpToken,
      sessionId,
      onPacket,
      endpointKey: null,
      rinfo: null,
    });
  }

  unregisterSession(udpToken: string): void {
    const existing = this.sessionsByToken.get(udpToken);
    if (!existing) return;
    if (existing.endpointKey) {
      this.tokenByEndpoint.delete(existing.endpointKey);
    }
    this.sessionsByToken.delete(udpToken);
  }

  isSessionBound(udpToken: string): boolean {
    return Boolean(this.sessionsByToken.get(udpToken)?.rinfo);
  }

  sendToSession(udpToken: string, packet: UdpWirePacket): boolean {
    if (!this.socket) return false;
    const entry = this.sessionsByToken.get(udpToken);
    if (!entry?.rinfo) return false;

    const encoded = encodeUdpPacket(packet);
    this.socket.send(encoded, entry.rinfo.port, entry.rinfo.address);
    return true;
  }

  async close(): Promise<void> {
    const sock = this.socket;
    this.socket = null;
    this.boundPort = 0;
    this.sessionsByToken.clear();
    this.tokenByEndpoint.clear();
    if (!sock) return;

    await new Promise<void>((resolve) => {
      sock.close(() => resolve());
    });
  }

  private handleDatagram(msg: Buffer, rinfo: RemoteInfo): void {
    const packet = decodeUdpPacket(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
    if (!packet) return;

    const endpointKey = `${rinfo.address}:${rinfo.port}`;

    if (packet.type === 'HELLO') {
      const entry = this.sessionsByToken.get(packet.sessionToken);
      if (!entry) return;
      if (entry.endpointKey && entry.endpointKey !== endpointKey) {
        this.tokenByEndpoint.delete(entry.endpointKey);
      }
      entry.endpointKey = endpointKey;
      entry.rinfo = { address: rinfo.address, port: rinfo.port };
      this.tokenByEndpoint.set(endpointKey, entry.udpToken);

      this.sendToSession(entry.udpToken, {
        type: 'HELLO_ACK',
        sessionId: entry.sessionId,
        transport: 'NATIVE_DGRAM_UDP',
      });
      return;
    }

    const token =
      'sessionToken' in packet && packet.sessionToken
        ? packet.sessionToken
        : this.tokenByEndpoint.get(endpointKey);
    if (!token) return;

    const entry = this.sessionsByToken.get(token);
    if (!entry) return;

    if (entry.endpointKey !== endpointKey) {
      if (entry.endpointKey) {
        this.tokenByEndpoint.delete(entry.endpointKey);
      }
      entry.endpointKey = endpointKey;
      entry.rinfo = { address: rinfo.address, port: rinfo.port };
      this.tokenByEndpoint.set(endpointKey, token);
    }

    entry.onPacket(packet);
  }
}
