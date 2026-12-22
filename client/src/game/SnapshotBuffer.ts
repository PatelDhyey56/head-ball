import {
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  MAX_EXTRAPOLATION_MS,
  MAX_SNAPSHOT_BUFFER,
  SNAPSHOT_INTERPOLATION_DELAY_MS,
  type BallSnapshot,
  type PlayerSlot,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '@headball/shared';

interface BufferedSnapshot {
  receivedAtPerfMs: number;
  snapshot: WorldSnapshot;
}

export interface InterpolatedWorld {
  ball: BallSnapshot;
  players: [PlayerSnapshot | null, PlayerSnapshot | null];
  latestSnapshot: WorldSnapshot | null;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  const diff = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + diff * t;
}

function interpolatePlayer(
  a: PlayerSnapshot | null,
  b: PlayerSnapshot | null,
  t: number
): PlayerSnapshot | null {
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;

  // Discontinuity guard (e.g. sudden reset/teleport)
  if (Math.hypot(b.x - a.x, b.y - a.y) > 3.5) {
    return b;
  }

  return {
    ...b,
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    vx: lerp(a.vx, b.vx, t),
    vy: lerp(a.vy, b.vy, t),
  };
}

function interpolateBall(a: BallSnapshot, b: BallSnapshot, t: number): BallSnapshot {
  // Discontinuity guard (e.g. goal reset)
  if (Math.hypot(b.x - a.x, b.y - a.y) > 4.5) {
    return b;
  }

  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    vx: lerp(a.vx, b.vx, t),
    vy: lerp(a.vy, b.vy, t),
    angle: lerpAngle(a.angle, b.angle, t),
    angularVelocity: lerp(a.angularVelocity, b.angularVelocity, t),
  };
}

export class SnapshotBuffer {
  private buffer: BufferedSnapshot[] = [];
  private lastAcceptedTick = -1;
  private lastReceivedPerfMs = 0;

  push(snapshot: WorldSnapshot, nowPerfMs: number): boolean {
    // Reject out-of-order or duplicate snapshots
    if (snapshot.tick < this.lastAcceptedTick) {
      return false;
    }
    if (
      snapshot.tick === this.lastAcceptedTick &&
      this.buffer.length > 0 &&
      snapshot.phase === this.buffer[this.buffer.length - 1].snapshot.phase
    ) {
      return false;
    }

    this.lastAcceptedTick = snapshot.tick;
    this.lastReceivedPerfMs = nowPerfMs;

    this.buffer.push({
      receivedAtPerfMs: nowPerfMs,
      snapshot,
    });

    if (this.buffer.length > MAX_SNAPSHOT_BUFFER) {
      this.buffer.shift();
    }
    return true;
  }

  reset(seedSnapshot?: WorldSnapshot, nowPerfMs: number = performance.now()): void {
    this.buffer = [];
    this.lastAcceptedTick = seedSnapshot ? seedSnapshot.tick : -1;
    this.lastReceivedPerfMs = seedSnapshot ? nowPerfMs : 0;
    if (seedSnapshot) {
      this.buffer.push({
        receivedAtPerfMs: nowPerfMs,
        snapshot: seedSnapshot,
      });
    }
  }

  getLatestSnapshot(): WorldSnapshot | null {
    return this.buffer.length > 0 ? this.buffer[this.buffer.length - 1].snapshot : null;
  }

  getSnapshotAgeMs(nowPerfMs: number): number {
    if (this.lastReceivedPerfMs <= 0) return 0;
    return Math.max(0, Math.round(nowPerfMs - this.lastReceivedPerfMs));
  }

  sample(nowPerfMs: number): InterpolatedWorld {
    if (this.buffer.length === 0) {
      return {
        ball: {
          x: BALL_SPAWN_X,
          y: BALL_SPAWN_Y,
          vx: 0,
          vy: 0,
          angle: 0,
          angularVelocity: 0,
        },
        players: [null, null],
        latestSnapshot: null,
      };
    }

    const latestEntry = this.buffer[this.buffer.length - 1];
    if (this.buffer.length === 1) {
      return {
        ball: latestEntry.snapshot.ball,
        players: latestEntry.snapshot.players,
        latestSnapshot: latestEntry.snapshot,
      };
    }

    const targetRenderTime = nowPerfMs - SNAPSHOT_INTERPOLATION_DELAY_MS;

    // Find bracketing snapshots around targetRenderTime
    for (let i = 0; i < this.buffer.length - 1; i++) {
      const older = this.buffer[i];
      const newer = this.buffer[i + 1];

      if (targetRenderTime >= older.receivedAtPerfMs && targetRenderTime <= newer.receivedAtPerfMs) {
        const span = newer.receivedAtPerfMs - older.receivedAtPerfMs;
        const alpha = span > 0 ? Math.max(0, Math.min(1, (targetRenderTime - older.receivedAtPerfMs) / span)) : 1;

        return {
          ball: interpolateBall(older.snapshot.ball, newer.snapshot.ball, alpha),
          players: [
            interpolatePlayer(older.snapshot.players[0], newer.snapshot.players[0], alpha),
            interpolatePlayer(older.snapshot.players[1], newer.snapshot.players[1], alpha),
          ],
          latestSnapshot: latestEntry.snapshot,
        };
      }
    }

    // If targetRenderTime is ahead of the newest snapshot, apply bounded extrapolation
    if (targetRenderTime > latestEntry.receivedAtPerfMs) {
      const extrapMs = Math.min(MAX_EXTRAPOLATION_MS, targetRenderTime - latestEntry.receivedAtPerfMs);
      const dt = extrapMs / 1000;
      const latest = latestEntry.snapshot;

      const extrapolatePlayer = (p: PlayerSnapshot | null): PlayerSnapshot | null => {
        if (!p) return null;
        return {
          ...p,
          x: p.x + p.vx * dt,
          y: p.y + p.vy * dt,
        };
      };

      return {
        ball: {
          ...latest.ball,
          x: latest.ball.x + latest.ball.vx * dt,
          y: latest.ball.y + latest.ball.vy * dt,
          angle: latest.ball.angle + latest.ball.angularVelocity * dt,
        },
        players: [
          extrapolatePlayer(latest.players[0]),
          extrapolatePlayer(latest.players[1]),
        ],
        latestSnapshot: latest,
      };
    }

    const oldest = this.buffer[0].snapshot;
    return {
      ball: oldest.ball,
      players: oldest.players,
      latestSnapshot: latestEntry.snapshot,
    };
  }
}

export function getRemoteSlot(localSlot: PlayerSlot): PlayerSlot {
  return localSlot === 0 ? 1 : 0;
}
