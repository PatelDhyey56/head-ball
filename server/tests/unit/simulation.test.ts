import { describe, expect, it } from 'vitest';
import {
  KICK_COOLDOWN_MS,
  PLAYER_MAX_SPEED,
  PLAYER_MAX_X,
  PLAYER_MIN_X,
  PLAYER_SPAWN_Y,
  stepPlayerKinematics,
  type PlayerKinematicsState,
} from '@headball/shared';

function basePlayer(overrides: Partial<PlayerKinematicsState> = {}): PlayerKinematicsState {
  return {
    x: 4.0,
    y: PLAYER_SPAWN_Y,
    vx: 0,
    vy: 0,
    grounded: true,
    facing: 1,
    kickCooldownMs: 0,
    kickAnimMs: 0,
    prevJumpInput: false,
    prevKickInput: false,
    ...overrides,
  };
}

describe('Shared player kinematics', () => {
  const dt = 1 / 60;

  it('accelerates up to bounded max speed and clamps within pitch bounds', () => {
    let state = basePlayer({ x: PLAYER_MAX_X - 0.1 });
    for (let i = 0; i < 60; i++) {
      const res = stepPlayerKinematics(state, { move: 1, jump: false, kick: false }, dt, true);
      state = res.state;
      expect(Math.abs(state.vx)).toBeLessThanOrEqual(PLAYER_MAX_SPEED + 1e-6);
      expect(state.x).toBeLessThanOrEqual(PLAYER_MAX_X);
      expect(state.x).toBeGreaterThanOrEqual(PLAYER_MIN_X);
    }
  });

  it('allows grounded jump once and blocks air jumps or held-key auto-repeats', () => {
    const start = basePlayer();
    const first = stepPlayerKinematics(start, { move: 0, jump: true, kick: false }, dt, true);
    expect(first.jumped).toBe(true);
    expect(first.state.grounded).toBe(false);
    expect(first.state.vy).toBeLessThan(0);

    // Holding jump in midair does not jump again
    const heldAir = stepPlayerKinematics(first.state, { move: 0, jump: true, kick: false }, dt, true);
    expect(heldAir.jumped).toBe(false);

    // Releasing and pressing jump again in midair does not air-jump
    const releasedAir = stepPlayerKinematics(heldAir.state, { move: 0, jump: false, kick: false }, dt, true);
    const secondPressAir = stepPlayerKinematics(releasedAir.state, { move: 0, jump: true, kick: false }, dt, true);
    expect(secondPressAir.jumped).toBe(false);
  });

  it('enforces one-shot kick cooldown', () => {
    const start = basePlayer();
    const kick1 = stepPlayerKinematics(start, { move: 0, jump: false, kick: true }, dt, true);
    expect(kick1.kicked).toBe(true);
    expect(kick1.state.kickCooldownMs).toBeCloseTo(KICK_COOLDOWN_MS, 2);

    // Release and press immediately -> blocked by cooldown
    const released = stepPlayerKinematics(kick1.state, { move: 0, jump: false, kick: false }, dt, true);
    const blockedKick = stepPlayerKinematics(released.state, { move: 0, jump: false, kick: true }, dt, true);
    expect(blockedKick.kicked).toBe(false);

    // Advance past cooldown -> allowed again
    let state = released.state;
    const stepsToWait = Math.ceil((KICK_COOLDOWN_MS / 1000) * 60) + 2;
    for (let i = 0; i < stepsToWait; i++) {
      state = stepPlayerKinematics(state, { move: 0, jump: false, kick: false }, dt, true).state;
    }
    const kick2 = stepPlayerKinematics(state, { move: 0, jump: false, kick: true }, dt, true);
    expect(kick2.kicked).toBe(true);
  });
});
