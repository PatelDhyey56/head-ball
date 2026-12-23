import { describe, expect, it } from 'vitest';
import {
  BALL_RADIUS,
  GROUND_Y,
  PLAYER_HALF_HEIGHT,
  PLAYER_SPAWN_Y,
  SNAPSHOT_INTERPOLATION_DELAY_MS,
  type WorldSnapshot,
} from '@headball/shared';
import { ClockSync } from '../../../client/src/game/ClockSync.js';
import { InputPredictor } from '../../../client/src/game/InputPredictor.js';
import { SnapshotBuffer } from '../../../client/src/game/SnapshotBuffer.js';

function makeSnapshot(
  tick: number,
  serverTime: number,
  overrides: Partial<WorldSnapshot> = {}
): WorldSnapshot {
  return {
    tick,
    serverTime,
    phase: 'PLAYING',
    timeRemainingMs: 60_000,
    countdownMs: 0,
    scores: [0, 0],
    players: [
      {
        slot: 0,
        sessionId: 'p0',
        x: 4.2,
        y: PLAYER_SPAWN_Y,
        vx: 0,
        vy: 0,
        grounded: true,
        facing: 1,
        kickCooldownMs: 0,
        kickAnimMs: 0,
        ackSeq: 0,
        connected: true,
      },
      {
        slot: 1,
        sessionId: 'p1',
        x: 11.8,
        y: PLAYER_SPAWN_Y,
        vx: 0,
        vy: 0,
        grounded: true,
        facing: -1,
        kickCooldownMs: 0,
        kickAnimMs: 0,
        ackSeq: 0,
        connected: true,
      },
    ],
    ball: {
      x: 8.0,
      y: 3.1,
      vx: 0,
      vy: 0,
      angle: 0,
      angularVelocity: 0,
    },
    pausedForDisconnect: false,
    ...overrides,
  };
}

describe('High-ping client synchronization (ClockSync, SnapshotBuffer, InputPredictor)', () => {
  it('keeps tight interp delay at 20ms RTT and widens buffer smoothly at 160ms+ RTT with jitter', () => {
    const buffer = new SnapshotBuffer();
    buffer.setTickRateHz(60);

    // 20ms RTT, low jitter
    buffer.setNetworkStats(20, 3);
    buffer.push(makeSnapshot(100, 1000), 1000);
    buffer.push(makeSnapshot(102, 1033.33), 1034);
    buffer.sample(1050);
    expect(buffer.getEffectiveDelayMs()).toBeLessThanOrEqual(SNAPSHOT_INTERPOLATION_DELAY_MS + 10);

    // Spike to 180ms RTT and 25ms jitter
    buffer.setNetworkStats(180, 25);
    buffer.push(makeSnapshot(104, 1066.67), 1090);
    buffer.sample(1110);
    expect(buffer.getEffectiveDelayMs()).toBeGreaterThan(SNAPSHOT_INTERPOLATION_DELAY_MS + 20);
  });

  it('clamps extrapolated remote player to floor and bounces extrapolated ball off turf', () => {
    const buffer = new SnapshotBuffer();
    buffer.setTickRateHz(60);
    buffer.setNetworkStats(160, 10);

    const floorBallY = GROUND_Y - BALL_RADIUS;
    const snap1 = makeSnapshot(100, 1000, {
      ball: { x: 8.0, y: floorBallY - 0.15, vx: 4.0, vy: 8.0, angle: 0, angularVelocity: 2 },
    });
    const snap2 = makeSnapshot(102, 1033.33, {
      ball: { x: 8.13, y: floorBallY - 0.02, vx: 4.0, vy: 8.5, angle: 0.1, angularVelocity: 2 },
      players: [
        snap1.players[0],
        {
          ...snap1.players[1]!,
          y: PLAYER_SPAWN_Y - 0.05,
          vy: 5.0,
          grounded: false,
        },
      ],
    });

    buffer.push(snap1, 1000);
    buffer.push(snap2, 1033.33);

    // Sample 140ms later so targetRenderTime exceeds latest playoutPerfMs -> physics-aware extrapolation
    const sampled = buffer.sample(1180);
    expect(sampled.players[1]!.y).toBeLessThanOrEqual(GROUND_Y - PLAYER_HALF_HEIGHT + 1e-6);
    // Ball should bounce upward (negative vy) instead of sticking to the turf with vy=0
    expect(sampled.ball.vy).toBeLessThan(0);
    expect(sampled.ball.y).toBeLessThanOrEqual(floorBallY + 1e-6);
  });

  it('estimates arrival server tick ahead of current tick for high-RTT ClockSync and preserves viewTick on InputPredictor', () => {
    const clock = new ClockSync();
    clock.setTickRateHz(60);

    // RTT = 180ms (90ms one-way = 5.4 ticks)
    clock.onPong({ clientTime: 1000, serverTime: 1000, serverTick: 200 }, 1180);
    const currentTick = clock.estimateServerTick(1180)!;
    const arrivalTick = clock.estimateArrivalTick(1180)!;
    expect(currentTick).toBeGreaterThanOrEqual(205);
    expect(arrivalTick).toBeGreaterThanOrEqual(currentTick + 5);

    const predictor = new InputPredictor(0);
    predictor.setTickRateHz(60);
    const msg = predictor.stepLocalInput(
      { move: 1, jump: true, kick: false },
      1180,
      true,
      arrivalTick,
      195
    );
    expect(msg?.targetTick).toBe(arrivalTick);
    expect(msg?.viewTick).toBe(195);

    // Reconcile against server player within Rapier ground skin tolerance -> stays grounded on next jump check
    predictor.reconcile({
      slot: 0,
      sessionId: 'p0',
      x: 4.2,
      y: PLAYER_SPAWN_Y - 0.015,
      vx: 0,
      vy: 0,
      grounded: true,
      facing: 1,
      kickCooldownMs: 0,
      kickAnimMs: 0,
      ackSeq: msg!.seq,
      connected: true,
    });
    expect(predictor.getRenderState().grounded).toBe(true);
  });
});
