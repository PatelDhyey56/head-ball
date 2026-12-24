import { describe, expect, it } from 'vitest';
import {
  BALL_RADIUS,
  GROUND_Y,
  PLAYER_HALF_HEIGHT,
  PLAYER_SPAWN_Y,
  SNAPSHOT_INTERPOLATION_DELAY_MS,
  classifyNetworkProfile,
  ensureRapierInitialized,
  type WorldSnapshot,
} from '@headball/shared';
import { ClockSync } from '../../../client/src/game/ClockSync.js';
import { InputPredictor } from '../../../client/src/game/InputPredictor.js';
import { RollbackPredictor } from '../../../client/src/game/RollbackPredictor.js';
import { SnapshotBuffer } from '../../../client/src/game/SnapshotBuffer.js';
import { MatchEngine } from '../../src/simulation/MatchEngine.js';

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

  it('re-spaces buffered snapshots after >220ms stalls and smoothly blends post-extrapolation corrections', () => {
    const buffer = new SnapshotBuffer();
    buffer.setTickRateHz(60);
    buffer.setNetworkStats(140, 15);

    buffer.push(makeSnapshot(100, 1000, { ball: { x: 6.0, y: 5.0, vx: 6.0, vy: 0, angle: 0, angularVelocity: 0 } }), 1000);
    buffer.push(makeSnapshot(102, 1033.33, { ball: { x: 6.2, y: 5.0, vx: 6.0, vy: 0, angle: 0, angularVelocity: 0 } }), 1033.33);

    // Extrapolate at +120ms while waiting for delayed packet -> ball moves right past 6.6m
    const extrap = buffer.sample(1170, 1 / 60);
    expect(extrap.ball.x).toBeGreaterThan(6.4);

    // Delayed burst arrives after 280ms stall (actual ball was kicked left to 5.5m)
    buffer.push(makeSnapshot(104, 1066.67, { ball: { x: 5.7, y: 5.0, vx: -4.0, vy: 0, angle: 0, angularVelocity: 0 } }), 1313.33);
    buffer.push(makeSnapshot(106, 1100.0, { ball: { x: 5.5, y: 5.0, vx: -4.0, vy: 0, angle: 0, angularVelocity: 0 } }), 1313.33);

    // First interpolated frame after extrapolation must blend smoothly near previous visual x instead of snapping >0.8m in 1 frame
    const firstBack = buffer.sample(1315, 1 / 60);
    expect(Math.abs(firstBack.ball.x - extrap.ball.x)).toBeLessThan(0.25);

    // Over subsequent frames, visual offset decays smoothly toward the true interpolated ball (~5.5m)
    let settled = firstBack;
    for (let i = 1; i <= 15; i++) {
      settled = buffer.sample(1315 + i * 16.67, 1 / 60);
    }
    expect(settled.ball.x).toBeLessThan(firstBack.ball.x);
  });

  it('predicts local ball kicks at frame 0 and reconciles deterministically via Rapier rollback', async () => {
    await ensureRapierInitialized();

    const engine = new MatchEngine({
      tickRateHz: 60,
      matchDurationMs: 10_000,
      countdownDurationMs: 50,
      goalPauseDurationMs: 200,
    });
    let nowMs = 1000;
    engine.assignPlayer(0, 'p0', nowMs);
    engine.assignPlayer(1, 'p1', nowMs);
    engine.startCountdown();
    for (let i = 0; i < 5; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }

    // Place ball right in front of P0
    engine.physics.setPlayerState(0, 4.2, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(4.9, PLAYER_SPAWN_Y + 0.1, 0, 0);
    const initialSnap = engine.buildSnapshot(nowMs);

    const rollback = new RollbackPredictor(0);
    rollback.setTickRateHz(60);
    rollback.reset(0, initialSnap);
    expect(rollback.isPhysicsReady()).toBe(true);

    // Frame 0: P0 moves + kicks locally -> ball immediately gains forward velocity
    const step1 = rollback.stepLocalInput({ move: 1, jump: false, kick: true }, nowMs, true);
    expect(step1.localKicked).toBe(true);
    expect(rollback.getRenderState().ball.vx).toBeGreaterThan(2.0);

    // Simulate 4 more unacknowledged ticks in flight (high ping)
    const sentMessages = [step1.message!];
    for (let i = 0; i < 4; i++) {
      nowMs += 16.67;
      const s = rollback.stepLocalInput({ move: 1, jump: false, kick: false }, nowMs, true);
      sentMessages.push(s.message!);
    }
    const predictedBeforeAck = rollback.getRenderState();

    // Server processes all 5 inputs and sends authoritative snapshot
    for (const msg of sentMessages) {
      engine.acceptInput(0, msg, nowMs);
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }
    const serverSnap = engine.buildSnapshot(nowMs);

    rollback.reconcile(serverSnap, false);
    expect(rollback.getReplayDepth()).toBe(0);
    const afterReconcile = rollback.getRenderState();
    expect(rollback.getReconciliationError()).toBeLessThan(0.05);
    expect(Math.abs(afterReconcile.ball.x - predictedBeforeAck.ball.x)).toBeLessThan(0.15);

    // Now test opponent misprediction rollback + smooth visual damping
    const prevBallX = afterReconcile.ball.x;
    for (let i = 0; i < 5; i++) {
      nowMs += 16.67;
      rollback.stepLocalInput({ move: 0, jump: false, kick: false }, nowMs, true);
    }
    const beforeMispredict = rollback.getRenderState().ball.x;

    // Server snapshot arrives where opponent kicked ball backward by ~1.2m (< 3.5m reset threshold)
    const mispredictSnap: WorldSnapshot = {
      ...serverSnap,
      tick: serverSnap.tick + 1,
      ball: { x: beforeMispredict - 1.2, y: 5.0, vx: -9.0, vy: -2.0, angle: 0, angularVelocity: -3 },
      players: [
        { ...serverSnap.players[0]!, ackSeq: rollback.getPendingCount() > 0 ? serverSnap.players[0]!.ackSeq : 0 },
        { ...serverSnap.players[1]!, move: -1 },
      ],
    };
    rollback.reconcile(mispredictSnap, false);
    const firstSmooth = rollback.getRenderState().ball.x;
    expect(Math.abs(firstSmooth - beforeMispredict)).toBeLessThan(0.25);

    for (let i = 0; i < 15; i++) {
      rollback.decayVisualErrors(1 / 60);
    }
    const decayed = rollback.getRenderState().ball.x;
    expect(decayed).toBeLessThan(prevBallX);
    expect(rollback.getReplayDepth()).toBe(5);
    expect(rollback.getBallCorrectionDistance()).toBeGreaterThan(0.5);

    rollback.destroy();
    engine.destroy();
  });

  it('computes NTP 4-timestamp clock offset, filters RTT outliers, and classifies network profiles', () => {
    const clock = new ClockSync();
    clock.setTickRateHz(60);

    // T1=1000, T2=1060, T3=1062, T4=1142 -> serverProc=2ms, RTT=(142-2)=140ms, offset=((60)+(-80))/2=-10ms
    const rtt1 = clock.onPong(
      { clientTime: 1000, serverReceiveTime: 1060, serverTime: 1062, serverTick: 300 },
      1142
    );
    expect(rtt1).toBe(140);
    expect(clock.getClockOffsetMs()).toBe(-10);

    for (let i = 1; i <= 5; i++) {
      const t1 = 1000 + i * 500;
      clock.onPong(
        { clientTime: t1, serverReceiveTime: t1 + 60, serverTime: t1 + 62, serverTick: 300 + i * 30 },
        t1 + 142
      );
    }
    expect(clock.getMinRttMs()).toBe(140);
    expect(clock.getOffsetConfidence()).toBeGreaterThan(0.75);

    // Single sudden 450ms outlier spike must NOT overwrite minRtt or destroy offset
    clock.onPong(
      { clientTime: 4000, serverReceiveTime: 4300, serverTime: 4302, serverTick: 480 },
      4452
    );
    expect(clock.getMinRttMs()).toBe(140);
    expect(clock.getRttMs()).toBeLessThan(200);

    // 3 consecutive sustained 240ms samples must shift minRtt cleanly instead of treating them as outliers
    for (let i = 1; i <= 3; i++) {
      const t1 = 5000 + i * 250;
      clock.onPong(
        { clientTime: t1, serverReceiveTime: t1 + 120, serverTime: t1 + 122, serverTick: 520 + i * 15 },
        t1 + 242
      );
    }
    expect(clock.getMinRttMs()).toBe(240);
    expect(clock.getRttMs()).toBeGreaterThan(195);

    expect(classifyNetworkProfile({ rttMs: 28, jitterMs: 3, packetLossPct: 0 }).profile).toBe('STABLE');
    expect(classifyNetworkProfile({ rttMs: 165, jitterMs: 12, packetLossPct: 0 }).profile).toBe(
      'HIGH_LATENCY'
    );
    expect(classifyNetworkProfile({ rttMs: 110, jitterMs: 28, packetLossPct: 2 }).profile).toBe(
      'UNSTABLE'
    );
    expect(classifyNetworkProfile({ rttMs: 260, jitterMs: 50, packetLossPct: 5 }).profile).toBe(
      'SEVERE'
    );
  });

  it('ignores server correction on high-ping jumps when server state matches local prediction history, and reconciles on mismatch', async () => {
    await ensureRapierInitialized();

    const engine = new MatchEngine({
      tickRateHz: 60,
      matchDurationMs: 10_000,
      countdownDurationMs: 50,
      goalPauseDurationMs: 200,
    });
    let nowMs = 1000;
    engine.assignPlayer(0, 'p0', nowMs);
    engine.assignPlayer(1, 'p1', nowMs);
    engine.startCountdown();
    for (let i = 0; i < 5; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }

    const initialSnap = engine.buildSnapshot(nowMs);
    const rollback = new RollbackPredictor(0);
    rollback.setTickRateHz(60);
    rollback.reset(0, initialSnap);

    // High-ping client simulates 24 ticks (~400ms RTT) locally: move right + jump on tick 1
    const clientInputs = [];
    for (let i = 0; i < 24; i++) {
      nowMs += 16.67;
      const s = rollback.stepLocalInput(
        { move: 1, jump: i === 0, kick: false },
        nowMs,
        true
      );
      clientInputs.push(s.message!);
    }
    const localMidAir = rollback.getRenderState();
    expect(localMidAir.local.grounded).toBe(false);
    expect(localMidAir.local.y).toBeLessThan(PLAYER_SPAWN_Y - 0.5);

    // Server receives first 6 inputs and sends delayed snapshot back
    for (let i = 0; i < 6; i++) {
      engine.acceptInput(0, clientInputs[i], nowMs);
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }
    const matchingServerSnap = engine.buildSnapshot(nowMs);

    rollback.reconcile(matchingServerSnap, false);
    expect(rollback.getIgnoredCorrections()).toBeGreaterThanOrEqual(1);
    expect(rollback.getReplayDepth()).toBe(0);
    expect(rollback.getReconciliationError()).toBe(0);
    // Local jump animation stays completely uninterrupted at tick 24
    expect(rollback.getRenderState().local.y).toBeCloseTo(localMidAir.local.y, 4);
    expect(rollback.getRenderState().local.x).toBeCloseTo(localMidAir.local.x, 4);

    // Now test mismatch: client is NOT at server's event point (e.g. opponent blocked/shifted player)
    const mismatchSnap: WorldSnapshot = {
      ...matchingServerSnap,
      tick: matchingServerSnap.tick + 1,
      players: [
        {
          ...matchingServerSnap.players[0]!,
          x: matchingServerSnap.players[0]!.x - 1.0,
          y: PLAYER_SPAWN_Y,
          vx: 0,
          vy: 0,
          grounded: true,
          ackSeq: clientInputs[6].seq,
        },
        matchingServerSnap.players[1],
      ],
    };
    rollback.reconcile(mismatchSnap, false);
    expect(rollback.getReplayDepth()).toBeGreaterThan(0);
    expect(rollback.getReconciliationError()).toBeGreaterThan(0.5);

    rollback.destroy();
    engine.destroy();
  });

  it('keeps SnapshotBuffer monotonic under sudden high-ping jitter spikes and does not rubber-band fast shots', () => {
    const buffer = new SnapshotBuffer();
    buffer.setTickRateHz(60);
    buffer.setNetworkStats(60, 4);

    // Ball moving fast at 18 m/s across 30 fps frames (0.60m per frame > old 0.35m false-positive threshold)
    for (let i = 0; i < 8; i++) {
      const tick = 100 + i * 2;
      const t = 1000 + i * 33.33;
      buffer.push(
        makeSnapshot(tick, t, {
          ball: {
            x: 4.0 + 18.0 * (i * 0.03333),
            y: 4.5,
            vx: 18.0,
            vy: 0,
            angle: 0,
            angularVelocity: 0,
          },
        }),
        t
      );
    }

    const s1 = buffer.sample(1160, 1 / 30);
    const s2 = buffer.sample(1193.33, 1 / 30);
    // Ball must progress cleanly (~0.60m per 33.3ms frame), not stall from false rubber-banding
    expect(s2.ball.x - s1.ball.x).toBeGreaterThan(0.5);

    // Sudden RTT/jitter spike widens adaptive delay; renderTick must remain monotonic (never rewind)
    buffer.setNetworkStats(260, 55);
    const s3 = buffer.sample(1210, 1 / 60);
    expect(s3.renderTick).toBeGreaterThanOrEqual(s2.renderTick);
  });

  it('preserves sub-tick interpolation trajectory across RollbackPredictor reconciliation', async () => {
    await ensureRapierInitialized();

    const engine = new MatchEngine({
      tickRateHz: 60,
      matchDurationMs: 10_000,
      countdownDurationMs: 50,
      goalPauseDurationMs: 200,
    });
    let nowMs = 1000;
    engine.assignPlayer(0, 'p0', nowMs);
    engine.assignPlayer(1, 'p1', nowMs);
    engine.startCountdown();
    for (let i = 0; i < 5; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }

    engine.physics.setBallState(6.0, 4.0, 12.0, 0);
    const initialSnap = engine.buildSnapshot(nowMs);

    const rollback = new RollbackPredictor(0);
    rollback.setTickRateHz(60);
    rollback.reset(0, initialSnap);

    for (let i = 0; i < 10; i++) {
      nowMs += 16.67;
      rollback.stepLocalInput({ move: 1, jump: false, kick: false }, nowMs, true);
    }

    const beforeVis = rollback.getRenderState(0.5);

    // Misprediction snapshot arrives while renderAlpha = 0.5
    const correctedSnap: WorldSnapshot = {
      ...initialSnap,
      tick: initialSnap.tick + 1,
      ball: { x: 6.1, y: 4.0, vx: 8.0, vy: 0, angle: 0, angularVelocity: 0 },
      players: [
        { ...initialSnap.players[0]!, ackSeq: 2 },
        initialSnap.players[1],
      ],
    };

    rollback.reconcile(correctedSnap, false, 0.5);
    const atSameAlpha = rollback.getRenderState(0.5);
    expect(Math.abs(atSameAlpha.ball.x - beforeVis.ball.x)).toBeLessThan(0.01);

    // Advancing renderAlpha to 0.9 on a steps===0 frame continues moving smoothly instead of freezing
    const atNextAlpha = rollback.getRenderState(0.9);
    expect(atNextAlpha.ball.x).toBeGreaterThan(atSameAlpha.ball.x + 0.02);

    rollback.destroy();
    engine.destroy();
  });
});
