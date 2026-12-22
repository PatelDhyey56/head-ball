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
});
