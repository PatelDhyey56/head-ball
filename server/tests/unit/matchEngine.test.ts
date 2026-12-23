import { beforeAll, describe, expect, it } from 'vitest';
import {
  BALL_RADIUS,
  GOAL_TOP_Y,
  GROUND_Y,
  PITCH_RIGHT_X,
  PLAYER_SPAWN_Y,
} from '@headball/shared';
import { MatchEngine } from '../../src/simulation/MatchEngine.js';
import { ensureRapierInitialized } from '../../src/simulation/PhysicsWorld.js';

describe('Authoritative MatchEngine (Rapier 2D)', () => {
  beforeAll(async () => {
    await ensureRapierInitialized();
  });

  it('scores only when ball fully crosses goal line inside goal opening and prevents duplicate scoring', () => {
    const engine = new MatchEngine({
      tickRateHz: 60,
      matchDurationMs: 10_000,
      countdownDurationMs: 100,
      goalPauseDurationMs: 500,
    });
    let nowMs = 1000;
    engine.assignPlayer(0, 'p0', nowMs);
    engine.assignPlayer(1, 'p1', nowMs);
    engine.startCountdown();

    // Run through 100ms countdown
    for (let i = 0; i < 8; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }
    expect(engine.phase).toBe('PLAYING');

    // Place ball straddling right goal line (NOT fully crossed) -> should NOT score
    engine.physics.setBallState(PITCH_RIGHT_X, GROUND_Y - 0.8, 0, 0);
    const partialRes = engine.stepTick(nowMs + 16.67);
    expect(partialRes.events.some((e) => e.type === 'GOAL_SCORED')).toBe(false);
    expect(engine.scores).toEqual([0, 0]);

    // Place ball above crossbar outside goal -> should NOT score
    engine.physics.setBallState(PITCH_RIGHT_X + BALL_RADIUS + 0.1, GOAL_TOP_Y - 0.8, 0, 0);
    const overBarRes = engine.stepTick(nowMs + 33.34);
    expect(overBarRes.events.some((e) => e.type === 'GOAL_SCORED')).toBe(false);

    // Place ball fully inside right goal cavity -> Slot 0 scores!
    engine.physics.setBallState(PITCH_RIGHT_X + BALL_RADIUS + 0.25, GROUND_Y - 0.8, 2.0, 0);
    const goalRes = engine.stepTick(nowMs + 50);
    expect(goalRes.events.some((e) => e.type === 'GOAL_SCORED' && e.scoringSlot === 0)).toBe(true);
    expect(engine.scores).toEqual([1, 0]);
    expect(engine.phase).toBe('GOAL_PAUSE');

    // Subsequent ticks during GOAL_PAUSE must NOT score again
    for (let i = 0; i < 10; i++) {
      nowMs += 16.67;
      const pauseRes = engine.stepTick(nowMs);
      expect(pauseRes.events.some((e) => e.type === 'GOAL_SCORED')).toBe(false);
    }
    expect(engine.scores).toEqual([1, 0]);

    engine.destroy();
  });

  it('applies kick impulse to ball when in range and ends match on timer expiry', () => {
    const engine = new MatchEngine({
      tickRateHz: 60,
      matchDurationMs: 500,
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
    expect(engine.phase).toBe('PLAYING');

    // Put ball right in front of player 0
    engine.physics.setPlayerState(0, 4.2, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(4.9, PLAYER_SPAWN_Y + 0.1, 0, 0);
    engine.acceptInput(0, { seq: 1, move: 1, jump: false, kick: true, clientTime: nowMs }, nowMs);

    const kickTick = engine.stepTick(nowMs + 16.67);
    expect(kickTick.events.some((e) => e.type === 'BALL_KICKED' && e.slot === 0)).toBe(true);
    const ballAfterKick = engine.physics.getBallState();
    expect(ballAfterKick.vx).toBeGreaterThan(2.0);

    // Run out remaining 500ms timer
    let ended = false;
    for (let i = 0; i < 40; i++) {
      nowMs += 16.67;
      const res = engine.stepTick(nowMs);
      if (res.matchEnded) {
        ended = true;
        break;
      }
    }
    expect(ended).toBe(true);
    expect(engine.phase).toBe('ENDED');
    expect(engine.endReason).toBe('TIME_UP');
    expect(engine.winnerSlot).toBe(-1); // 0-0 draw

    engine.destroy();
  });

  it('queues rapid back-to-back inputs so fast jump/kick taps between ticks are never lost', () => {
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
    expect(engine.phase).toBe('PLAYING');

    // Player sends jump=true followed immediately by jump=false before next server tick runs
    engine.acceptInput(0, { seq: 1, move: 0, jump: true, kick: false, clientTime: nowMs }, nowMs);
    engine.acceptInput(0, { seq: 2, move: 0, jump: false, kick: false, clientTime: nowMs + 4 }, nowMs + 4);

    const tick1 = engine.stepTick(nowMs + 16.67);
    expect(tick1.events.some((e) => e.type === 'PLAYER_JUMPED' && e.slot === 0)).toBe(true);

    engine.destroy();
  });

  it('schedules discrete future-tick actions, deduplicates seq & actionId, and resolves simultaneous kicks deterministically', () => {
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
    expect(engine.phase).toBe('PLAYING');

    const startTick = engine.tick;
    // Continuous move update + discrete action targeting startTick + 2
    expect(
      engine.acceptInput(0, { seq: 1, move: 1, jump: false, kick: false, clientTime: nowMs }, nowMs)
    ).toBe(true);
    expect(
      engine.acceptAction(
        0,
        { actionId: 101, type: 'JUMP_PRESS', clientTime: nowMs, clientTick: startTick + 2 },
        nowMs
      )
    ).toBe(true);
    // Duplicate actionId & duplicate seq must both be rejected
    expect(
      engine.acceptAction(
        0,
        { actionId: 101, type: 'JUMP_PRESS', clientTime: nowMs, clientTick: startTick + 2 },
        nowMs
      )
    ).toBe(false);
    expect(
      engine.acceptInput(0, { seq: 1, move: 1, jump: false, kick: false, clientTime: nowMs }, nowMs)
    ).toBe(false);

    const t1 = engine.stepTick(nowMs + 16.67);
    expect(t1.events.some((e) => e.type === 'PLAYER_JUMPED')).toBe(false);

    const t2 = engine.stepTick(nowMs + 33.34);
    expect(t2.events.some((e) => e.type === 'PLAYER_JUMPED' && e.slot === 0)).toBe(true);

    // Simultaneous kick by both players equidistant from ball -> both register cleanly & net horizontal impulse cancels symmetrically
    engine.physics.setPlayerState(0, 7.2, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setPlayerState(1, 8.8, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(8.0, PLAYER_SPAWN_Y + 0.1, 0, 0);
    engine.acceptAction(0, { actionId: 102, type: 'KICK', clientTime: nowMs + 40 }, nowMs + 40);
    engine.acceptAction(1, { actionId: 201, type: 'KICK', clientTime: nowMs + 40 }, nowMs + 40);

    const simKick = engine.stepTick(nowMs + 50);
    const kickEvents = simKick.events.filter((e) => e.type === 'BALL_KICKED');
    expect(kickEvents).toHaveLength(2);
    expect(Math.abs(engine.physics.getBallState().vx)).toBeLessThan(0.25);
    expect(engine.getHistoryLength()).toBeGreaterThan(0);

    engine.destroy();
  });

  it('coalesces stale movement bursts to newest continuous state without dropping discrete kick or jump actions', () => {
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
    expect(engine.phase).toBe('PLAYING');

    engine.physics.setPlayerState(0, 5.0, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(5.7, PLAYER_SPAWN_Y + 0.1, 0, 0);
    const startX = engine.physics.getPlayerState(0).x;

    // Burst of continuous movements ending in move=0 (release) PLUS discrete KICK & JUMP_PRESS actions
    engine.acceptInput(0, { seq: 1, move: 1, jump: false, kick: false, clientTime: nowMs }, nowMs);
    engine.acceptAction(0, { actionId: 501, type: 'KICK', clientTime: nowMs + 8 }, nowMs + 8);
    engine.acceptInput(0, { seq: 2, move: 1, jump: false, kick: false, clientTime: nowMs + 16 }, nowMs + 16);
    engine.acceptInput(0, { seq: 3, move: 0, jump: false, kick: false, clientTime: nowMs + 32 }, nowMs + 32);

    const tick1 = engine.stepTick(nowMs + 16.67);
    // Coalesced move=0 means player velocity stays neutral (no stale movement replay),
    // while discrete KICK action was NOT erased by trailing move=0
    expect(Math.abs(engine.physics.getPlayerState(0).x - startX)).toBeLessThan(0.01);
    expect(tick1.events.some((e) => e.type === 'BALL_KICKED' && e.slot === 0)).toBe(true);
    expect(engine.getKickStats().kickAccepted).toBe(1);

    // Even if a pre-reset or old viewTick is attached, live KICK/JUMP actions still execute
    // immediately on the next tick and deduplicate cleanly across ACTION + INPUT packets
    expect(
      engine.acceptAction(
        0,
        { actionId: 502, type: 'JUMP_PRESS', clientTime: nowMs + 40, viewTick: 1 },
        nowMs + 40
      )
    ).toBe(true);
    engine.acceptInput(
      0,
      { seq: 4, move: 0, jump: true, kick: false, jumpActionId: 502, clientTime: nowMs + 40 },
      nowMs + 40
    );
    const jumpTick = engine.stepTick(nowMs + 50);
    expect(jumpTick.events.filter((e) => e.type === 'PLAYER_JUMPED' && e.slot === 0)).toHaveLength(1);

    // Simulate out-of-order UDP: seq=6 arrives first, then older seq=5 arrives carrying a redundant JUMP_PRESS(actionId=503)
    for (let i = 0; i < 60; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }
    engine.acceptInput(0, { seq: 6, move: 1, jump: false, kick: false, clientTime: nowMs }, nowMs);
    // Out-of-order seq=5 returns false for continuous move, yet extracts unseen redundant actionId=503!
    expect(
      engine.acceptInput(
        0,
        {
          seq: 5,
          move: -1,
          jump: true,
          kick: false,
          recentActions: [{ actionId: 503, type: 'JUMP_PRESS' }],
          clientTime: nowMs,
        },
        nowMs
      )
    ).toBe(false);
    const oooTick = engine.stepTick(nowMs + 16.67);
    expect(oooTick.events.some((e) => e.type === 'PLAYER_JUMPED' && e.slot === 0)).toBe(true);
    // Stale move=-1 from seq=5 must NOT overwrite seq=6's move=1
    expect(engine.physics.getPlayerState(0).vx).toBeGreaterThan(0);

    engine.destroy();
  });

  it('compensates high-ping kicks via bounded viewTick when ball recently moved past range, but blocks stale kicks after opponent touch', () => {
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
    expect(engine.phase).toBe('PLAYING');

    // Step a tick where ball is right in front of P0 so stateHistory records it
    engine.physics.setPlayerState(0, 5.0, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(5.7, PLAYER_SPAWN_Y + 0.1, 0, 0);
    nowMs += 16.67;
    engine.stepTick(nowMs);
    const seenTick = engine.tick;

    // Advance 4 ticks and move ball just outside direct KICK_RANGE (1.42m) due to high-ping transit
    for (let i = 0; i < 4; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }
    engine.physics.setBallState(6.75, PLAYER_SPAWN_Y + 0.1, 0, 0);

    engine.acceptInput(
      0,
      { seq: 1, move: 1, jump: false, kick: true, clientTime: nowMs, viewTick: seenTick },
      nowMs
    );
    const kickRes = engine.stepTick(nowMs + 16.67);
    expect(kickRes.events.some((e) => e.type === 'BALL_KICKED' && e.slot === 0)).toBe(true);

    // Wait out cooldown, opponent kicks ball first, then P0 tries to rewind before opponent kick -> blocked
    for (let i = 0; i < 25; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }
    engine.physics.setPlayerState(1, 9.0, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(8.3, PLAYER_SPAWN_Y + 0.1, 0, 0);
    const preOpponentKickTick = engine.tick;
    engine.acceptInput(1, { seq: 1, move: -1, jump: false, kick: true, clientTime: nowMs }, nowMs);
    const oppKickRes = engine.stepTick(nowMs + 16.67);
    expect(oppKickRes.events.some((e) => e.type === 'BALL_KICKED' && e.slot === 1)).toBe(true);

    // P0 tries to kick using a viewTick older than opponent's kick while ball is out of range -> rejected
    engine.physics.setPlayerState(0, 5.0, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(7.1, PLAYER_SPAWN_Y + 0.1, 0, 0);
    engine.acceptInput(
      0,
      { seq: 2, move: 1, jump: false, kick: true, clientTime: nowMs + 20, viewTick: preOpponentKickTick },
      nowMs + 20
    );
    const staleKickRes = engine.stepTick(nowMs + 33.34);
    expect(staleKickRes.events.some((e) => e.type === 'BALL_KICKED' && e.slot === 0)).toBe(false);

    engine.destroy();
  });

  it('allows kicked ball wedged between two face-to-face players to pass the blocker and releases passive squeezes', () => {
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
    expect(engine.phase).toBe('PLAYING');

    // Both players standing face-to-face with the ball pinned right between them on the turf
    engine.physics.setPlayerState(0, 7.25, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setPlayerState(1, 8.75, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(8.0, GROUND_Y - BALL_RADIUS, 0, 0);

    // Passive squeeze while both push inward should pop the ball upward instead of staying deadlocked
    engine.acceptInput(0, { seq: 1, move: 1, jump: false, kick: false, clientTime: nowMs }, nowMs);
    engine.acceptInput(1, { seq: 1, move: -1, jump: false, kick: false, clientTime: nowMs }, nowMs);
    nowMs += 16.67;
    engine.stepTick(nowMs);
    expect(engine.physics.getBallState().vy).toBeLessThan(-0.5);

    // Reset pinned ball between them and have Player 0 kick while Player 1 stands directly blocking
    engine.physics.setPlayerState(0, 7.25, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setPlayerState(1, 8.75, PLAYER_SPAWN_Y, 0, 0);
    engine.physics.setBallState(8.0, GROUND_Y - BALL_RADIUS, 0, 0);

    engine.acceptInput(0, { seq: 2, move: 1, jump: false, kick: true, clientTime: nowMs }, nowMs);
    engine.acceptInput(1, { seq: 2, move: -1, jump: false, kick: false, clientTime: nowMs }, nowMs);

    // Step 15 ticks (~250ms): ball must pass cleanly past Player 1 instead of getting trapped
    for (let i = 0; i < 15; i++) {
      nowMs += 16.67;
      engine.stepTick(nowMs);
    }

    const ballAfter = engine.physics.getBallState();
    const p1After = engine.physics.getPlayerState(1);
    expect(ballAfter.x).toBeGreaterThan(p1After.x + BALL_RADIUS);
    expect(ballAfter.passThroughSlot).toBeNull();

    engine.destroy();
  });
});
