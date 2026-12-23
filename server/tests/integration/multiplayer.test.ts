import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'colyseus.js';
import {
  CLIENT_MESSAGES,
  HEAD_BALL_ROOM_NAME,
  SERVER_MESSAGES,
  type ResolveRoomResponse,
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import { startHeadBallServer, type StartedServer } from '../../src/index.js';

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

describe('Multiplayer integration tests (Colyseus + Rapier 2D)', () => {
  let server: StartedServer;
  let httpBase: string;
  let wsBase: string;

  beforeAll(async () => {
    server = await startHeadBallServer({
      port: 0,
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

  it('supports room create, code join, full room rejection, input sync, reconnect, and match end', async () => {
    const clientA = new Client(wsBase);
    const clientB = new Client(wsBase);
    const clientC = new Client(wsBase);

    const roomA = await clientA.create(HEAD_BALL_ROOM_NAME, { nickname: 'Alice' });
    await waitForCondition(() => Boolean((roomA.state as { roomCode?: string })?.roomCode));
    const roomCode = (roomA.state as { roomCode: string }).roomCode;
    expect(roomCode).toHaveLength(6);

    // Invalid code rejected
    const badCodeRes = await fetch(`${httpBase}/api/rooms/BAD01O`);
    expect(badCodeRes.status).toBe(400);

    // Valid code resolves
    const resolveRes = await fetch(`${httpBase}/api/rooms/${roomCode}`);
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as ResolveRoomResponse;
    expect(resolved.roomCode).toBe(roomCode);

    const roomB = await clientB.joinById(resolved.roomId, {
      nickname: 'Bob',
      roomCode,
    });

    // Full room rejected via HTTP resolve and direct join
    const fullRes = await fetch(`${httpBase}/api/rooms/${roomCode}`);
    expect(fullRes.status).toBe(409);
    await expect(
      clientC.joinById(resolved.roomId, { nickname: 'Charlie', roomCode })
    ).rejects.toThrow();

    const snapshotsA: WorldSnapshot[] = [];
    const eventsA: ServerEvent[] = [];
    const snapshotsB: WorldSnapshot[] = [];

    roomA.onMessage(SERVER_MESSAGES.SNAPSHOT, (s: WorldSnapshot) => snapshotsA.push(s));
    roomA.onMessage(SERVER_MESSAGES.EVENT, (e: ServerEvent) => eventsA.push(e));
    roomB.onMessage(SERVER_MESSAGES.SNAPSHOT, (s: WorldSnapshot) => snapshotsB.push(s));

    // Ready both players -> countdown -> PLAYING
    roomA.send(CLIENT_MESSAGES.READY, { ready: true });
    roomB.send(CLIENT_MESSAGES.READY, { ready: true });

    await waitForCondition(
      () => snapshotsA.some((s) => s.phase === 'PLAYING') && snapshotsB.some((s) => s.phase === 'PLAYING'),
      7000
    );
    expect(eventsA.some((e) => e.type === 'MATCH_STARTED')).toBe(true);

    const startSnapA = snapshotsA[snapshotsA.length - 1];
    const initialX0 = startSnapA.players[0]!.x;

    // Player A sends move right + jump inputs
    for (let seq = 1; seq <= 15; seq++) {
      roomA.send(CLIENT_MESSAGES.INPUT, {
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

    // Test unexpected disconnect + reconnect preserving identity via Colyseus reconnectionToken
    const reconnectTokenB = roomB.reconnectionToken;
    expect(reconnectTokenB).toBeTruthy();

    await roomB.leave(false);
    await waitForCondition(() => snapshotsA.some((s) => s.pausedForDisconnect === true));

    const reconnectedB = await clientB.reconnect(reconnectTokenB);
    expect(reconnectedB.sessionId).toBe(roomB.sessionId);

    const reconnectedSnapshotsB: WorldSnapshot[] = [];
    reconnectedB.onMessage(SERVER_MESSAGES.SNAPSHOT, (s: WorldSnapshot) => reconnectedSnapshotsB.push(s));
    reconnectedB.onMessage(SERVER_MESSAGES.EVENT, () => {});

    await waitForCondition(
      () => reconnectedSnapshotsB.some((s) => !s.pausedForDisconnect && s.phase === 'PLAYING')
    );

    // Wait for 4s match timer to conclude cleanly
    await waitForCondition(
      () => eventsA.some((e) => e.type === 'MATCH_ENDED'),
      8000
    );

    const endedEvent = eventsA.find((e) => e.type === 'MATCH_ENDED');
    expect(endedEvent?.type).toBe('MATCH_ENDED');

    await roomA.leave(true);
    await reconnectedB.leave(true);
  });

  it('rejects joining an already-started room, propagates goals, and forfeits after reconnect timeout', async () => {
    const clientA = new Client(wsBase);
    const clientB = new Client(wsBase);
    const clientC = new Client(wsBase);

    const roomA = await clientA.create(HEAD_BALL_ROOM_NAME, { nickname: 'Striker' });
    await waitForCondition(() => Boolean((roomA.state as { roomCode?: string })?.roomCode));
    const roomCode = (roomA.state as { roomCode: string }).roomCode;

    const resolveRes = await fetch(`${httpBase}/api/rooms/${roomCode}`);
    const resolved = (await resolveRes.json()) as ResolveRoomResponse;
    const roomB = await clientB.joinById(resolved.roomId, { nickname: 'Keeper', roomCode });

    const snapshotsA: WorldSnapshot[] = [];
    const eventsA: ServerEvent[] = [];
    const eventsB: ServerEvent[] = [];
    roomA.onMessage(SERVER_MESSAGES.SNAPSHOT, (s: WorldSnapshot) => snapshotsA.push(s));
    roomA.onMessage(SERVER_MESSAGES.EVENT, (e: ServerEvent) => eventsA.push(e));
    roomB.onMessage(SERVER_MESSAGES.SNAPSHOT, () => {});
    roomB.onMessage(SERVER_MESSAGES.EVENT, (e: ServerEvent) => eventsB.push(e));

    roomA.send(CLIENT_MESSAGES.READY, { ready: true });
    roomB.send(CLIENT_MESSAGES.READY, { ready: true });

    await waitForCondition(() => snapshotsA.some((s) => s.phase === 'PLAYING'), 7000);

    // Joining an already-started room must be rejected
    const startedRes = await fetch(`${httpBase}/api/rooms/${roomCode}`);
    expect(startedRes.status).toBe(409);
    await expect(
      clientC.joinById(resolved.roomId, { nickname: 'Latecomer', roomCode })
    ).rejects.toThrow();

    // Player B leaves goal open by running into right corner and jumping, while Player A runs & kicks ball
    let seq = 1;
    let scored = false;
    const driveInterval = setInterval(() => {
      const latest = snapshotsA[snapshotsA.length - 1];
      const ballX = latest?.ball.x ?? 8;
      const p0X = latest?.players[0]?.x ?? 4.2;
      const shouldKick = Math.abs(ballX - p0X) < 1.35 && seq % 4 === 0;

      roomA.send(CLIENT_MESSAGES.INPUT, {
        seq,
        move: p0X < ballX - 0.3 ? 1 : p0X > ballX + 0.5 ? -1 : 1,
        jump: false,
        kick: shouldKick,
        clientTime: Date.now(),
      });
      roomB.send(CLIENT_MESSAGES.INPUT, {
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
    const goalEvent = eventsA.find((e) => e.type === 'GOAL_SCORED');
    expect(goalEvent?.type).toBe('GOAL_SCORED');

    // Now drop Player B unexpectedly and let 3s reconnect grace expire -> Player A wins by FORFEIT
    await roomB.leave(false);
    await waitForCondition(
      () =>
        eventsA.some(
          (e) => e.type === 'MATCH_ENDED' && e.reason === 'FORFEIT' && e.winnerSlot === 0
        ),
      6000
    );

    await roomA.leave(true);
  });

  it('returns proper CORS and Private-Network headers on both /api/rooms and /matchmake room join routes', async () => {
    const testOrigin = `http://${server.connectHost}:5173`;

    // Preflight on /api/rooms/:code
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
    expect(apiPreflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(apiPreflight.headers.get('access-control-allow-private-network')).toBe('true');

    // Preflight on Colyseus /matchmake/joinById/*
    const mmPreflight = await fetch(`${httpBase}/matchmake/joinById/testroom`, {
      method: 'OPTIONS',
      headers: {
        Origin: testOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(mmPreflight.status).toBe(204);
    expect(mmPreflight.headers.get('access-control-allow-origin')).toBe(testOrigin);
    expect(mmPreflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(mmPreflight.headers.get('access-control-allow-private-network')).toBe('true');

    // Verify same-hostname cross-port access is still allowed even when CLIENT_ORIGIN is restricted
    const restrictedServer = await startHeadBallServer({
      port: 0,
      clientOrigin: 'https://example.com',
    });
    try {
      const sameHostOrigin = `http://${restrictedServer.connectHost}:5173`;
      const resApi = await fetch(`http://${restrictedServer.connectHost}:${restrictedServer.port}/api/rooms/BAD01O`, {
        headers: { Origin: sameHostOrigin },
      });
      expect(resApi.headers.get('access-control-allow-origin')).toBe(sameHostOrigin);

      const resMm = await fetch(
        `http://${restrictedServer.connectHost}:${restrictedServer.port}/matchmake/joinById/testroom`,
        {
          method: 'OPTIONS',
          headers: { Origin: sameHostOrigin, 'Access-Control-Request-Method': 'POST' },
        }
      );
      expect(resMm.headers.get('access-control-allow-origin')).toBe(sameHostOrigin);
    } finally {
      await restrictedServer.close();
    }
  });
});
