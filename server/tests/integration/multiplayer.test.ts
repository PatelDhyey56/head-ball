import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RTCPeerConnection } from 'werift';
import { WebSocket } from 'ws';
import {
  decodeUdpPacket,
  encodeUdpPacket,
  type ControlServerMessage,
  type ResolveRoomResponse,
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import { startHeadBallServer, type StartedServer } from '../../src/index.js';
import { NativeUdpClient } from '../../src/scripts/NativeUdpClient.js';

function waitForCondition(check: () => boolean, timeoutMs = 6000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 25);
  });
}

describe('Multiplayer integration tests (Native dgram UDP + WebRTC UDP + Rapier 2D)', () => {
  let server: StartedServer;
  let httpBase: string;
  let wsBase: string;

  beforeAll(async () => {
    server = await startHeadBallServer({
      port: 0,
      udpPort: 0,
      matchDurationMs: 4000,
      reconnectGraceSeconds: 3,
      tickRateHz: 60,
      snapshotRateHz: 20,
    });
    httpBase = `http://${server.connectHost}:${server.port}`;
    wsBase = `ws://${server.connectHost}:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
  });

  it('supports room create, code join, native dgram UDP sync, NTP ping, reconnect, and match end', async () => {
    const clientA = new NativeUdpClient(wsBase, server.connectHost);
    const clientB = new NativeUdpClient(wsBase, server.connectHost);
    const clientC = new NativeUdpClient(wsBase, server.connectHost);

    const sessionA = await clientA.createRoom('Alice');
    const roomCode = sessionA.roomCode;
    expect(roomCode).toHaveLength(6);
    expect(clientA.isUdpReady()).toBe(true);

    const badCodeRes = await fetch(`${httpBase}/api/rooms/BAD01O`);
    expect(badCodeRes.status).toBe(400);

    const resolveRes = await fetch(`${httpBase}/api/rooms/${roomCode}`);
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as ResolveRoomResponse;
    expect(resolved.roomCode).toBe(roomCode);

    const sessionB = await clientB.joinByCode(roomCode, 'Bob');
    expect(clientB.isUdpReady()).toBe(true);

    const fullRes = await fetch(`${httpBase}/api/rooms/${roomCode}`);
    expect(fullRes.status).toBe(409);
    await expect(clientC.joinByCode(roomCode, 'Charlie')).rejects.toThrow();

    const snapshotsA: WorldSnapshot[] = [];
    const eventsA: ServerEvent[] = [];
    const snapshotsB: WorldSnapshot[] = [];
    let gotUdpPong = false;

    clientA.onSnapshot((s) => snapshotsA.push(s));
    clientA.onEvent((e) => eventsA.push(e));
    clientA.onPong((pong) => {
      if (pong.serverReceiveTime !== undefined && pong.serverTime >= pong.serverReceiveTime) {
        gotUdpPong = true;
      }
    });
    clientB.onSnapshot((s) => snapshotsB.push(s));

    clientA.sendReady(true);
    clientB.sendReady(true);

    await waitForCondition(
      () => snapshotsA.some((s) => s.phase === 'PLAYING') && snapshotsB.some((s) => s.phase === 'PLAYING'),
      7000
    );
    expect(eventsA.some((e) => e.type === 'MATCH_STARTED')).toBe(true);

    clientA.sendPing({ clientTime: performance.now() });
    await waitForCondition(() => gotUdpPong);

    const startSnapA = snapshotsA[snapshotsA.length - 1];
    const initialX0 = startSnapA.players[0]!.x;

    // Stream continuous movement + discrete JUMP_PRESS action over native node:dgram UDP
    clientA.sendAction({
      actionId: 1,
      type: 'JUMP_PRESS',
      clientTime: performance.now(),
    });
    for (let seq = 1; seq <= 15; seq++) {
      clientA.sendInput({
        seq,
        move: 1,
        jump: seq === 1,
        kick: false,
        clientTime: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 16));
    }

    await waitForCondition(() => {
      const latestB = snapshotsB[snapshotsB.length - 1];
      return Boolean(latestB?.players[0] && latestB.players[0].x > initialX0 + 0.25 && latestB.players[0].ackSeq >= 15);
    });

    // Test unexpected disconnect + reconnect preserving identity and re-binding native UDP socket
    const reconnectTokenB = sessionB.reconnectionToken;
    expect(reconnectTokenB).toBeTruthy();

    await clientB.leave(false);
    await waitForCondition(() => snapshotsA.some((s) => s.pausedForDisconnect === true));

    const reconnectClientB = new NativeUdpClient(wsBase, server.connectHost);
    const reconnectedSnapshotsB: WorldSnapshot[] = [];
    reconnectClientB.onSnapshot((s) => reconnectedSnapshotsB.push(s));

    const reconnectedB = await reconnectClientB.reconnect(reconnectTokenB);
    expect(reconnectedB.sessionId).toBe(sessionB.sessionId);
    expect(reconnectClientB.isUdpReady()).toBe(true);

    await waitForCondition(
      () => reconnectedSnapshotsB.some((s) => !s.pausedForDisconnect && s.phase === 'PLAYING')
    );

    await waitForCondition(
      () => eventsA.some((e) => e.type === 'MATCH_ENDED'),
      8000
    );

    const endedEvent = eventsA.find((e) => e.type === 'MATCH_ENDED');
    expect(endedEvent?.type).toBe('MATCH_ENDED');

    await clientA.leave(true);
    await reconnectClientB.leave(true);
  });

  it('rejects joining an already-started room, propagates goals via UDP, and forfeits after reconnect timeout', async () => {
    const clientA = new NativeUdpClient(wsBase, server.connectHost);
    const clientB = new NativeUdpClient(wsBase, server.connectHost);
    const clientC = new NativeUdpClient(wsBase, server.connectHost);

    const sessionA = await clientA.createRoom('Striker');
    await clientB.joinByCode(sessionA.roomCode, 'Keeper');

    const snapshotsA: WorldSnapshot[] = [];
    const eventsA: ServerEvent[] = [];
    const eventsB: ServerEvent[] = [];
    clientA.onSnapshot((s) => snapshotsA.push(s));
    clientA.onEvent((e) => eventsA.push(e));
    clientB.onEvent((e) => eventsB.push(e));

    clientA.sendReady(true);
    clientB.sendReady(true);

    await waitForCondition(() => snapshotsA.some((s) => s.phase === 'PLAYING'), 7000);

    const startedRes = await fetch(`${httpBase}/api/rooms/${sessionA.roomCode}`);
    expect(startedRes.status).toBe(409);
    await expect(clientC.joinByCode(sessionA.roomCode, 'Latecomer')).rejects.toThrow();

    let seq = 1;
    let actionId = 1;
    let scored = false;
    const driveInterval = setInterval(() => {
      const latest = snapshotsA[snapshotsA.length - 1];
      const ballX = latest?.ball.x ?? 8;
      const p0X = latest?.players[0]?.x ?? 4.2;
      const shouldKick = Math.abs(ballX - p0X) < 1.35 && seq % 4 === 0;

      if (shouldKick) {
        clientA.sendAction({
          actionId: actionId++,
          type: 'KICK',
          clientTime: performance.now(),
        });
      }
      clientA.sendInput({
        seq,
        move: p0X < ballX - 0.3 ? 1 : p0X > ballX + 0.5 ? -1 : 1,
        jump: false,
        kick: false,
        clientTime: Date.now(),
      });
      clientB.sendInput({
        seq,
        move: 1,
        jump: seq % 20 === 1,
        kick: false,
        clientTime: Date.now(),
      });
      seq += 1;
    }, 16);

    try {
      await waitForCondition(
        () => eventsA.some((e) => e.type === 'GOAL_SCORED') && eventsB.some((e) => e.type === 'GOAL_SCORED'),
        6000
      );
      scored = true;
    } finally {
      clearInterval(driveInterval);
    }

    expect(scored).toBe(true);

    await clientB.leave(false);
    await waitForCondition(
      () =>
        eventsA.some(
          (e) => e.type === 'MATCH_ENDED' && e.reason === 'FORFEIT' && e.winnerSlot === 0
        ),
      6000
    );

    await clientA.leave(true);
  });

  it('establishes browser-compatible WebRTC unreliable UDP DataChannel and exchanges PING/PONG over UDP', async () => {
    const ws = new WebSocket(`${wsBase}/ws`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel('udp', { ordered: false, maxRetransmits: 0 });
    let dcOpen = false;
    let gotHelloAck = false;
    let gotWebRtcPong = false;

    dc.stateChanged.subscribe((state) => {
      if (state === 'open') dcOpen = true;
    });
    dc.onMessage.subscribe((raw) => {
      const bytes =
        typeof raw === 'string'
          ? new TextEncoder().encode(raw)
          : Buffer.isBuffer(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : new Uint8Array(raw);
      const packet = decodeUdpPacket(bytes);
      if (packet?.type === 'HELLO_ACK' && packet.transport === 'WEBRTC_UDP') {
        gotHelloAck = true;
      } else if (packet?.type === 'PONG') {
        gotWebRtcPong = true;
      }
    });

    pc.onIceCandidate.subscribe((cand) => {
      if (!cand?.candidate) return;
      ws.send(
        JSON.stringify({
          type: 'RTC_ICE',
          candidate: cand.candidate,
          sdpMid: cand.sdpMid,
          sdpMLineIndex: cand.sdpMLineIndex,
        })
      );
    });

    let joined = false;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as ControlServerMessage;
      if (msg.type === 'ROOM_JOINED') {
        joined = true;
      } else if (msg.type === 'RTC_ANSWER') {
        void pc.setRemoteDescription({ type: msg.sdpType, sdp: msg.sdp });
      } else if (msg.type === 'RTC_ICE') {
        void pc.addIceCandidate({
          candidate: msg.candidate,
          sdpMid: msg.sdpMid ?? undefined,
          sdpMLineIndex: msg.sdpMLineIndex ?? undefined,
        });
      }
    });

    ws.send(JSON.stringify({ type: 'CREATE_ROOM', requestId: 'rtc-test', nickname: 'WebRtcHost' }));
    await waitForCondition(() => joined);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: 'RTC_OFFER', sdp: offer.sdp, sdpType: 'offer' }));

    await waitForCondition(() => dcOpen && gotHelloAck, 5000);
    dc.send(Buffer.from(encodeUdpPacket({ type: 'PING', data: { clientTime: performance.now() } })));
    await waitForCondition(() => gotWebRtcPong, 5000);

    await pc.close();
    ws.send(JSON.stringify({ type: 'LEAVE', consented: true }));
    ws.close();
  });

  it('returns proper CORS and Private-Network headers and UDP info on /health and /api/rooms', async () => {
    const testOrigin = `http://${server.connectHost}:5173`;

    const apiPreflight = await fetch(`${httpBase}/api/rooms/ABC234`, {
      method: 'OPTIONS',
      headers: {
        Origin: testOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(apiPreflight.status).toBe(204);
    expect(apiPreflight.headers.get('access-control-allow-origin')).toBe(testOrigin);
    expect(apiPreflight.headers.get('access-control-allow-private-network')).toBe('true');

    const healthRes = await fetch(`${httpBase}/health`, {
      headers: { Origin: testOrigin },
    });
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { transport: string; udpPort: number };
    expect(health.transport).toBe('udp+webrtc');
    expect(health.udpPort).toBe(server.udpPort);
  });
});
