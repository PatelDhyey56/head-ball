import type {
  MoveDirection,
  PlayerActionMessage,
  PlayerActionType,
  PlayerInputMessage,
  RedundantInputAction,
} from './protocol.js';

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

  const rawTargetTick = candidate.targetTick;
  let targetTick: number | undefined;
  if (rawTargetTick !== undefined) {
    if (
      typeof rawTargetTick !== 'number' ||
      !Number.isInteger(rawTargetTick) ||
      rawTargetTick < 0 ||
      rawTargetTick > 10_000_000
    ) {
      return null;
    }
    targetTick = rawTargetTick;
  }

  const rawViewTick = candidate.viewTick;
  let viewTick: number | undefined;
  if (rawViewTick !== undefined) {
    if (
      typeof rawViewTick !== 'number' ||
      !Number.isInteger(rawViewTick) ||
      rawViewTick < 0 ||
      rawViewTick > 10_000_000
    ) {
      return null;
    }
    viewTick = rawViewTick;
  }

  const parseOptionalPositiveInt = (rawVal: unknown, max: number): number | undefined => {
    if (rawVal === undefined) return undefined;
    if (typeof rawVal !== 'number' || !Number.isInteger(rawVal) || rawVal < 1 || rawVal > max) {
      return undefined;
    }
    return rawVal;
  };

  const jumpActionId = parseOptionalPositiveInt(candidate.jumpActionId, 100_000_000);
  if (candidate.jumpActionId !== undefined && jumpActionId === undefined) {
    return null;
  }

  const kickActionId = parseOptionalPositiveInt(candidate.kickActionId, 100_000_000);
  if (candidate.kickActionId !== undefined && kickActionId === undefined) {
    return null;
  }

  let recentActions: RedundantInputAction[] | undefined;
  if (candidate.recentActions !== undefined) {
    if (!Array.isArray(candidate.recentActions) || candidate.recentActions.length > 4) {
      return null;
    }
    const sanitizedActions: RedundantInputAction[] = [];
    for (const item of candidate.recentActions) {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const recId = parseOptionalPositiveInt(rec.actionId, 100_000_000);
      if (recId === undefined) return null;
      if (rec.type !== 'KICK' && rec.type !== 'JUMP_PRESS') return null;
      let recViewTick: number | undefined;
      if (rec.viewTick !== undefined) {
        if (
          typeof rec.viewTick !== 'number' ||
          !Number.isInteger(rec.viewTick) ||
          rec.viewTick < 0 ||
          rec.viewTick > 10_000_000
        ) {
          return null;
        }
        recViewTick = rec.viewTick;
      }
      sanitizedActions.push({
        actionId: recId,
        type: rec.type as PlayerActionType,
        ...(recViewTick !== undefined ? { viewTick: recViewTick } : {}),
      });
    }
    recentActions = sanitizedActions;
  }

  return {
    seq,
    move: move as MoveDirection,
    jump,
    kick,
    clientTime,
    ...(targetTick !== undefined ? { targetTick } : {}),
    ...(viewTick !== undefined ? { viewTick } : {}),
    ...(jumpActionId !== undefined ? { jumpActionId } : {}),
    ...(kickActionId !== undefined ? { kickActionId } : {}),
    ...(recentActions !== undefined ? { recentActions } : {}),
  };
}

export function validatePlayerAction(raw: unknown): PlayerActionMessage | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const candidate = raw as Record<string, unknown>;
  const actionId = candidate.actionId;
  const type = candidate.type;
  const clientTime = candidate.clientTime;

  if (
    typeof actionId !== 'number' ||
    !Number.isInteger(actionId) ||
    actionId < 1 ||
    actionId > 100_000_000
  ) {
    return null;
  }

  if (type !== 'KICK' && type !== 'JUMP_PRESS') {
    return null;
  }

  if (typeof clientTime !== 'number' || !Number.isFinite(clientTime) || clientTime < 0) {
    return null;
  }

  let clientTick: number | undefined;
  if (candidate.clientTick !== undefined) {
    if (
      typeof candidate.clientTick !== 'number' ||
      !Number.isInteger(candidate.clientTick) ||
      candidate.clientTick < 0 ||
      candidate.clientTick > 10_000_000
    ) {
      return null;
    }
    clientTick = candidate.clientTick;
  }

  let viewTick: number | undefined;
  if (candidate.viewTick !== undefined) {
    if (
      typeof candidate.viewTick !== 'number' ||
      !Number.isInteger(candidate.viewTick) ||
      candidate.viewTick < 0 ||
      candidate.viewTick > 10_000_000
    ) {
      return null;
    }
    viewTick = candidate.viewTick;
  }

  return {
    actionId,
    type: type as PlayerActionType,
    clientTime,
    ...(clientTick !== undefined ? { clientTick } : {}),
    ...(viewTick !== undefined ? { viewTick } : {}),
  };
}
