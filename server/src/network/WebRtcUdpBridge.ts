import {
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
  type RTCDataChannel,
} from 'werift';
import {
  decodeUdpPacket,
  encodeUdpPacket,
  type IceServerConfig,
  type UdpWirePacket,
} from '@headball/shared';
import { logger } from '../logger.js';

export interface WebRtcSessionCallbacks {
  onIceCandidate: (candidate: {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }) => void;
  onChannelOpen: () => void;
  onChannelClose: () => void;
  onPacket: (packet: UdpWirePacket) => void;
}

interface PeerEntry {
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  callbacks: WebRtcSessionCallbacks;
}

/**
 * Browser-compatible unreliable/unordered UDP DataChannel terminator built on `werift`
 * (running on native Node.js `dgram` UDP sockets underneath ICE + DTLS + SCTP).
 */
export class WebRtcUdpBridge {
  private readonly iceServers: IceServerConfig[];
  private peers = new Map<string, PeerEntry>();

  constructor(iceServers: IceServerConfig[] = []) {
    this.iceServers = iceServers;
  }

  async handleOffer(
    sessionId: string,
    offer: { sdp: string; sdpType: 'offer' },
    callbacks: WebRtcSessionCallbacks
  ): Promise<{ sdp: string; sdpType: 'answer' }> {
    await this.closeSession(sessionId);

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers.map((entry) => ({
        urls: entry.urls,
        ...(entry.username ? { username: entry.username } : {}),
        ...(entry.credential ? { credential: entry.credential } : {}),
      })),
    });

    const peerEntry: PeerEntry = {
      pc,
      channel: null,
      callbacks,
    };
    this.peers.set(sessionId, peerEntry);

    pc.onIceCandidate.subscribe((cand) => {
      if (!cand || !cand.candidate) return;
      callbacks.onIceCandidate({
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? null,
        sdpMLineIndex: cand.sdpMLineIndex ?? null,
      });
    });

    pc.onDataChannel.subscribe((dc) => {
      peerEntry.channel = dc;
      const attachOpen = () => {
        if (this.peers.get(sessionId)?.channel !== dc) return;
        this.sendPacket(sessionId, {
          type: 'HELLO_ACK',
          sessionId,
          transport: 'WEBRTC_UDP',
        });
        callbacks.onChannelOpen();
      };

      if (dc.readyState === 'open') {
        attachOpen();
      }

      dc.stateChanged.subscribe((state) => {
        if (state === 'open') {
          attachOpen();
        } else if (state === 'closed') {
          if (peerEntry.channel === dc) {
            peerEntry.channel = null;
          }
          callbacks.onChannelClose();
        }
      });

      dc.onMessage.subscribe((raw) => {
        let bytes: Uint8Array;
        if (typeof raw === 'string') {
          bytes = new TextEncoder().encode(raw);
        } else if (Buffer.isBuffer(raw)) {
          bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        } else {
          bytes = new Uint8Array(raw);
        }
        const packet = decodeUdpPacket(bytes);
        if (packet) {
          callbacks.onPacket(packet);
        }
      });
    });

    await pc.setRemoteDescription(new RTCSessionDescription(offer.sdp, offer.sdpType));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    return {
      sdp: answer.sdp,
      sdpType: 'answer',
    };
  }

  async addIceCandidate(
    sessionId: string,
    ice: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
  ): Promise<void> {
    const entry = this.peers.get(sessionId);
    if (!entry || !ice.candidate) return;
    try {
      await entry.pc.addIceCandidate(
        new RTCIceCandidate({
          candidate: ice.candidate,
          sdpMid: ice.sdpMid ?? undefined,
          sdpMLineIndex: ice.sdpMLineIndex ?? undefined,
        })
      );
    } catch (err) {
      logger.warn('WebRtcUdpBridge', 'Failed to add ICE candidate', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  isChannelOpen(sessionId: string): boolean {
    const dc = this.peers.get(sessionId)?.channel;
    return Boolean(dc && dc.readyState === 'open');
  }

  sendPacket(sessionId: string, packet: UdpWirePacket): boolean {
    const dc = this.peers.get(sessionId)?.channel;
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(Buffer.from(encodeUdpPacket(packet)));
      return true;
    } catch {
      return false;
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const entry = this.peers.get(sessionId);
    if (!entry) return;
    this.peers.delete(sessionId);
    try {
      entry.channel?.close();
    } catch {
      // ignore close errors
    }
    try {
      await Promise.race([
        entry.pc.close(),
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ]);
    } catch {
      // ignore close errors
    }
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.peers.keys());
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }
}
