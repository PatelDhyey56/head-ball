import { describe, expect, it } from 'vitest';
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
} from '@headball/shared';
import { RoomRegistry } from '../../src/rooms/roomRegistry.js';

describe('Room code validation & registry', () => {
  it('excludes ambiguous characters from alphabet', () => {
    for (const bad of ['0', 'O', '1', 'I', 'L']) {
      expect(ROOM_CODE_ALPHABET.includes(bad)).toBe(false);
    }
  });

  it('generates valid 6-character codes and normalizes input', () => {
    let seed = 0;
    const code = generateRoomCode((max) => {
      seed = (seed + 7) % max;
      return seed;
    });
    expect(code).toHaveLength(ROOM_CODE_LENGTH);
    expect(isValidRoomCode(code)).toBe(true);
    expect(normalizeRoomCode(` ${code.toLowerCase()} `)).toBe(code);
    expect(isValidRoomCode('ABC01L')).toBe(false);
    expect(isValidRoomCode('SHORT')).toBe(false);
  });

  it('resolves collisions, full rooms, started rooms, and expired rooms', () => {
    const registry = new RoomRegistry();
    const codeA = registry.allocate('room-a', 60_000);
    const codeB = registry.allocate('room-b', 60_000);
    expect(codeA).not.toBe(codeB);

    const okRes = registry.resolve(codeA);
    expect(okRes.ok).toBe(true);

    const invalidRes = registry.resolve('000000');
    expect(invalidRes.ok).toBe(false);
    if (!invalidRes.ok) expect(invalidRes.code).toBe('INVALID_CODE');

    registry.update('room-a', { playerCount: 2 });
    const fullRes = registry.resolve(codeA);
    expect(fullRes.ok).toBe(false);
    if (!fullRes.ok) expect(fullRes.code).toBe('ROOM_FULL');

    registry.update('room-a', { playerCount: 1, phase: 'PLAYING' });
    const startedRes = registry.resolve(codeA);
    expect(startedRes.ok).toBe(false);
    if (!startedRes.ok) expect(startedRes.code).toBe('ROOM_STARTED');

    const expiredRes = registry.resolve(codeB, Date.now() + 120_000);
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe('ROOM_EXPIRED');
  });
});
