import { randomInt } from 'node:crypto';
import {
  ERROR_CODES,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  type MatchPhase,
} from '@headball/shared';

export interface RoomRegistryEntry {
  roomId: string;
  roomCode: string;
  createdAt: number;
  expiresAt: number;
  phase: MatchPhase;
  playerCount: number;
  maxPlayers: number;
}

export type ResolveResult =
  | { ok: true; entry: RoomRegistryEntry }
  | { ok: false; status: number; code: string; message: string };

export class RoomRegistry {
  private readonly byCode = new Map<string, RoomRegistryEntry>();
  private readonly codeByRoomId = new Map<string, string>();

  allocate(roomId: string, waitingRoomTtlMs: number): string {
    const existing = this.codeByRoomId.get(roomId);
    if (existing) {
      return existing;
    }

    for (let attempt = 0; attempt < 64; attempt++) {
      const candidate = generateRoomCode((max) => randomInt(max));
      if (!this.byCode.has(candidate)) {
        const now = Date.now();
        const entry: RoomRegistryEntry = {
          roomId,
          roomCode: candidate,
          createdAt: now,
          expiresAt: now + waitingRoomTtlMs,
          phase: 'WAITING',
          playerCount: 0,
          maxPlayers: 2,
        };
        this.byCode.set(candidate, entry);
        this.codeByRoomId.set(roomId, candidate);
        return candidate;
      }
    }

    throw new Error('Unable to allocate unique room code after 64 attempts');
  }

  update(roomId: string, patch: Partial<Pick<RoomRegistryEntry, 'phase' | 'playerCount' | 'expiresAt'>>): void {
    const code = this.codeByRoomId.get(roomId);
    if (!code) return;
    const entry = this.byCode.get(code);
    if (!entry) return;
    if (patch.phase !== undefined) entry.phase = patch.phase;
    if (patch.playerCount !== undefined) entry.playerCount = patch.playerCount;
    if (patch.expiresAt !== undefined) entry.expiresAt = patch.expiresAt;
  }

  release(roomId: string): void {
    const code = this.codeByRoomId.get(roomId);
    if (!code) return;
    this.codeByRoomId.delete(roomId);
    this.byCode.delete(code);
  }

  resolve(rawCode: string, nowMs = Date.now()): ResolveResult {
    const normalized = normalizeRoomCode(rawCode);
    if (!isValidRoomCode(normalized)) {
      return {
        ok: false,
        status: 400,
        code: ERROR_CODES.INVALID_CODE,
        message: 'Invalid room code. Enter a 6-character code using valid letters and numbers.',
      };
    }

    const entry = this.byCode.get(normalized);
    if (!entry) {
      return {
        ok: false,
        status: 404,
        code: ERROR_CODES.ROOM_NOT_FOUND,
        message: 'Room not found or has already closed.',
      };
    }

    if (entry.phase === 'WAITING' && nowMs > entry.expiresAt) {
      return {
        ok: false,
        status: 410,
        code: ERROR_CODES.ROOM_EXPIRED,
        message: 'This room has expired.',
      };
    }

    if (entry.phase !== 'WAITING') {
      return {
        ok: false,
        status: 409,
        code: ERROR_CODES.ROOM_STARTED,
        message: 'This match has already started.',
      };
    }

    if (entry.playerCount >= entry.maxPlayers) {
      return {
        ok: false,
        status: 409,
        code: ERROR_CODES.ROOM_FULL,
        message: 'This room is full (2/2 players).',
      };
    }

    return { ok: true, entry };
  }

  size(): number {
    return this.byCode.size;
  }

  clear(): void {
    this.byCode.clear();
    this.codeByRoomId.clear();
  }
}

export const roomRegistry = new RoomRegistry();
