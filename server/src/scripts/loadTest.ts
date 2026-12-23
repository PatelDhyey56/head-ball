import { Client, type Room } from 'colyseus.js';
import {
  CLIENT_MESSAGES,
  HEAD_BALL_ROOM_NAME,
  SERVER_MESSAGES,
  type PongMessage,
  type ResolveRoomResponse,
  type WorldSnapshot,
} from '@headball/shared';
import { startHeadBallServer } from '../index.js';

const ROOM_COUNT = Number.parseInt(process.env.LOADTEST_ROOMS || '10', 10);
const RUN_DURATION_MS = Number.parseInt(process.env.LOADTEST_DURATION_MS || '4000', 10);

async function runLoadTest(): Promise<void> {
  const server = await startHeadBallServer({
    port: 0,
    matchDurationMs: 30_000,
    tickRateHz: 60,
    snapshotRateHz: 20,
  });

  const httpBase = `http://${server.connectHost}:${server.port}`;
  const wsBase = `ws://${server.connectHost}:${server.port}`;

  const roomsToCleanup: Room[] = [];
  let totalSnapshots = 0;
  let maxTickDurationMs = 0;
  let maxDroppedTicks = 0;
  const rttSamples: number[] = [];

  try {
    const startWall = performance.now();

    const pairs = await Promise.all(
      Array.from({ length: ROOM_COUNT }, async (_, idx) => {
        const c1 = new Client(wsBase);
        const c2 = new Client(wsBase);
        const r1 = await c1.create(HEAD_BALL_ROOM_NAME, { nickname: `BotA_${idx}` });

        // Wait briefly for roomCode in state
        await new Promise<void>((resolve) => {
          if ((r1.state as { roomCode?: string })?.roomCode) {
            resolve();
            return;
          }
          r1.onStateChange.once(() => resolve());
        });

        const code = (r1.state as { roomCode: string }).roomCode;
        const resolveRes = await fetch(`${httpBase}/api/rooms/${code}`);
        const resolved = (await resolveRes.json()) as ResolveRoomResponse;
        const r2 = await c2.joinById(resolved.roomId, {
          nickname: `BotB_${idx}`,
          roomCode: code,
        });

        roomsToCleanup.push(r1, r2);

        const trackRoom = (r: Room) => {
          r.onMessage(SERVER_MESSAGES.SNAPSHOT, (snap: WorldSnapshot) => {
            totalSnapshots += 1;
            if (snap.tickDurationMs && snap.tickDurationMs > maxTickDurationMs) {
              maxTickDurationMs = snap.tickDurationMs;
            }
            if (snap.droppedTicks && snap.droppedTicks > maxDroppedTicks) {
              maxDroppedTicks = snap.droppedTicks;
            }
          });
          r.onMessage(SERVER_MESSAGES.PONG, (pong: PongMessage) => {
            rttSamples.push(Math.max(0, performance.now() - pong.clientTime));
          });
          r.onMessage(SERVER_MESSAGES.EVENT, () => {});
        };

        trackRoom(r1);
        trackRoom(r2);

        r1.send(CLIENT_MESSAGES.READY, { ready: true });
        r2.send(CLIENT_MESSAGES.READY, { ready: true });
        return { r1, r2 };
      })
    );

    // Wait for 3s countdown + active play window
    let seq = 1;
    const inputInterval = setInterval(() => {
      const move = seq % 60 < 30 ? 1 : -1;
      for (const pair of pairs) {
        pair.r1.send(CLIENT_MESSAGES.INPUT, {
          seq,
          move,
          jump: seq % 45 === 0,
          kick: seq % 30 === 0,
          clientTime: Date.now(),
        });
        pair.r2.send(CLIENT_MESSAGES.INPUT, {
          seq,
          move: (move * -1) as -1 | 1,
          jump: seq % 50 === 0,
          kick: seq % 35 === 0,
          clientTime: Date.now(),
        });
      }
      if (seq % 30 === 0) {
        pairs[0]?.r1.send(CLIENT_MESSAGES.PING, { clientTime: performance.now() });
      }
      seq += 1;
    }, 16);

    await new Promise((r) => setTimeout(r, 3200 + RUN_DURATION_MS));
    clearInterval(inputInterval);

    const elapsedMs = Math.round(performance.now() - startWall);
    const avgRttMs =
      rttSamples.length > 0
        ? Number((rttSamples.reduce((a, b) => a + b, 0) / rttSamples.length).toFixed(2))
        : 0;

    console.log(
      JSON.stringify(
        {
          rooms: ROOM_COUNT,
          clients: ROOM_COUNT * 2,
          elapsedMs,
          totalSnapshotsReceived: totalSnapshots,
          maxTickDurationMs: Number(maxTickDurationMs.toFixed(3)),
          maxDroppedTicks,
          avgRttMs,
        },
        null,
        2
      )
    );
  } finally {
    await Promise.allSettled(roomsToCleanup.map((r) => r.leave(true)));
    await server.close();
  }
}

runLoadTest().catch((err) => {
  console.error(err);
  process.exit(1);
});
