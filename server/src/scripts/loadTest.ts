import type { WorldSnapshot } from '@headball/shared';
import { startHeadBallServer } from '../index.js';
import { NativeUdpClient } from './NativeUdpClient.js';

const ROOM_COUNT = Number.parseInt(process.env.LOADTEST_ROOMS || '10', 10);
const RUN_DURATION_MS = Number.parseInt(process.env.LOADTEST_DURATION_MS || '4000', 10);

async function runLoadTest(): Promise<void> {
  const server = await startHeadBallServer({
    port: 0,
    udpPort: 0,
    matchDurationMs: 30_000,
    tickRateHz: 60,
    snapshotRateHz: 20,
  });

  const wsBase = `ws://${server.connectHost}:${server.port}`;

  const clientsToCleanup: NativeUdpClient[] = [];
  let totalSnapshots = 0;
  let maxTickDurationMs = 0;
  let maxDroppedTicks = 0;
  const rttSamples: number[] = [];

  try {
    const startWall = performance.now();

    const pairs = await Promise.all(
      Array.from({ length: ROOM_COUNT }, async (_, idx) => {
        const c1 = new NativeUdpClient(wsBase, server.connectHost);
        const c2 = new NativeUdpClient(wsBase, server.connectHost);
        const s1 = await c1.createRoom(`BotA_${idx}`);
        await c2.joinByCode(s1.roomCode, `BotB_${idx}`);

        clientsToCleanup.push(c1, c2);

        const trackClient = (client: NativeUdpClient) => {
          client.onSnapshot((snap: WorldSnapshot) => {
            totalSnapshots += 1;
            if (snap.tickDurationMs && snap.tickDurationMs > maxTickDurationMs) {
              maxTickDurationMs = snap.tickDurationMs;
            }
            if (snap.droppedTicks && snap.droppedTicks > maxDroppedTicks) {
              maxDroppedTicks = snap.droppedTicks;
            }
          });
          client.onPong((pong) => {
            rttSamples.push(Math.max(0, performance.now() - pong.clientTime));
          });
        };

        trackClient(c1);
        trackClient(c2);

        c1.sendReady(true);
        c2.sendReady(true);
        return { c1, c2 };
      })
    );

    let seq = 1;
    let actionId = 1;
    const inputInterval = setInterval(() => {
      const move = seq % 60 < 30 ? 1 : -1;
      for (const pair of pairs) {
        if (seq % 45 === 0) {
          pair.c1.sendAction({ actionId: actionId++, type: 'JUMP_PRESS', clientTime: Date.now() });
        }
        if (seq % 30 === 0) {
          pair.c1.sendAction({ actionId: actionId++, type: 'KICK', clientTime: Date.now() });
        }
        pair.c1.sendInput({
          seq,
          move,
          jump: seq % 45 === 0,
          kick: false,
          clientTime: Date.now(),
        });
        pair.c2.sendInput({
          seq,
          move: (move * -1) as -1 | 1,
          jump: seq % 50 === 0,
          kick: false,
          clientTime: Date.now(),
        });
      }
      if (seq % 30 === 0) {
        pairs[0]?.c1.sendPing({ clientTime: performance.now() });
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
          status: 'PASS',
          transport: 'native_dgram_udp',
          rooms: ROOM_COUNT,
          clients: ROOM_COUNT * 2,
          elapsedMs,
          totalSnapshots,
          maxTickDurationMs,
          maxDroppedTicks,
          avgRttMs,
        },
        null,
        2
      )
    );
  } finally {
    await Promise.allSettled(clientsToCleanup.map((c) => c.leave(true)));
    await server.close();
  }
}

runLoadTest().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
