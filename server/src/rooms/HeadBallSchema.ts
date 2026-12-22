import { MapSchema, Schema, type } from '@colyseus/schema';
import {
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  type EndReason,
  type MatchPhase,
  type PlayerSlot,
} from '@headball/shared';

export class PlayerMetaSchema extends Schema {
  @type('string') sessionId: string = '';
  @type('number') slot: PlayerSlot = 0;
  @type('number') score: number = 0;
  @type('string') nickname: string = 'Player';
  @type('boolean') ready: boolean = false;
  @type('boolean') connected: boolean = true;
  @type('boolean') rematchRequested: boolean = false;
  @type('number') reconnectDeadlineMs: number = 0;
}

export class HeadBallSchema extends Schema {
  @type('string') roomCode: string = '';
  @type('string') phase: MatchPhase = 'WAITING';
  @type('number') countdownSeconds: number = 0;
  @type('number') timeRemainingMs: number = 90_000;
  @type('number') winnerSlot: number = -1;
  @type('string') endReason: EndReason = 'NONE';
  @type('boolean') pausedForDisconnect: boolean = false;
  @type('number') tickRateHz: number = DEFAULT_TICK_RATE_HZ;
  @type('number') snapshotRateHz: number = DEFAULT_SNAPSHOT_RATE_HZ;
  @type({ map: PlayerMetaSchema }) players = new MapSchema<PlayerMetaSchema>();
}
