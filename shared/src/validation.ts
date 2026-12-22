import type { MoveDirection, PlayerInputMessage } from './protocol.js';

export function sanitizeNickname(raw: unknown): string {
  if (typeof raw !== 'string') {
    return 'Player';
  }
  const cleaned = raw.trim().replace(/\s+/g, ' ').replace(/[^\p{L}\p{N}_\- ]/gu, '');
  if (!cleaned) {
    return 'Player';
  }
  return cleaned.slice(0, 16);
}

export function validatePlayerInput(raw: unknown): PlayerInputMessage | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const candidate = raw as Record<string, unknown>;
  const seq = candidate.seq;
  const move = candidate.move;
  const jump = candidate.jump;
  const kick = candidate.kick;
  const clientTime = candidate.clientTime;

  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq > 10_000_000) {
    return null;
  }

  if (move !== -1 && move !== 0 && move !== 1) {
    return null;
  }

  if (typeof jump !== 'boolean' || typeof kick !== 'boolean') {
    return null;
  }

  if (typeof clientTime !== 'number' || !Number.isFinite(clientTime) || clientTime < 0) {
    return null;
  }

  return {
    seq,
    move: move as MoveDirection,
    jump,
    kick,
    clientTime,
  };
}
