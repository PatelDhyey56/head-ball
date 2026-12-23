import {
  BALL_LINEAR_DAMPING,
  BALL_MAX_SPEED,
  BALL_RADIUS,
  BALL_RESTITUTION,
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  CEILING_Y,
  CROSSBAR_RADIUS,
  DEFAULT_TICK_RATE_HZ,
  GOAL_TOP_Y,
  GRAVITY,
  GROUND_Y,
  LEFT_ARENA_WALL_X,
  MAX_EXTRAPOLATION_MS,
  MAX_SNAPSHOT_BUFFER,
  PITCH_LEFT_X,
  PITCH_RIGHT_X,
  PLAYER_HALF_HEIGHT,
  PLAYER_MAX_X,
  PLAYER_MIN_X,
  PLAYER_RADIUS,
  RIGHT_ARENA_WALL_X,
  SNAPSHOT_INTERPOLATION_DELAY_MS,
  type BallSnapshot,
  type PlayerSlot,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '@headball/shared';

interface BufferedSnapshot {
  playoutPerfMs: number;
  receivedAtPerfMs: number;
  snapshot: WorldSnapshot;
}

export interface InterpolatedWorld {
  ball: BallSnapshot;
  players: [PlayerSnapshot | null, PlayerSnapshot | null];
  latestSnapshot: WorldSnapshot | null;
  renderTick: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  const diff = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + diff * t;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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

function bounceBallCircle(
  ball: BallSnapshot,
  cx: number,
  cy: number,
  cr: number,
  cvx: number,
  cvy: number,
  restitution: number
): void {
  const dx = ball.x - cx;
  const dy = ball.y - cy;
  const minDist = cr + BALL_RADIUS;
  const distSq = dx * dx + dy * dy;
  if (distSq >= minDist * minDist || distSq < 1e-8) return;

  const dist = Math.sqrt(distSq);
  const nx = dx / dist;
  const ny = dy / dist;
  ball.x += nx * (minDist - dist);
  ball.y += ny * (minDist - dist);

  const relVx = ball.vx - cvx;
  const relVy = ball.vy - cvy;
  const relDot = relVx * nx + relVy * ny;
  if (relDot < 0) {
    const bounce = -(1 + restitution) * relDot;
    ball.vx += nx * bounce + cvx * 0.25;
    ball.vy += ny * bounce + cvy * 0.15;
  }
}

export class SnapshotBuffer {
  private buffer: BufferedSnapshot[] = [];
  private lastAcceptedTick = -1;
  private lastReceivedPerfMs = 0;
  private arrivalJitterMs = 0;
  private tickDtMs = 1000 / DEFAULT_TICK_RATE_HZ;
  private networkRttMs = 0;
  private networkJitterMs = 0;
  private baseDelayMs = SNAPSHOT_INTERPOLATION_DELAY_MS;
  private effectiveDelayMs = SNAPSHOT_INTERPOLATION_DELAY_MS;

  setTickRateHz(tickRateHz: number): void {
    if (Number.isFinite(tickRateHz) && tickRateHz > 0) {
      this.tickDtMs = 1000 / tickRateHz;
    }
  }

  setNetworkStats(rttMs: number, jitterMs: number): void {
    if (Number.isFinite(rttMs) && rttMs >= 0) {
      this.networkRttMs = rttMs;
    }
    if (Number.isFinite(jitterMs) && jitterMs >= 0) {
      this.networkJitterMs = jitterMs;
    }
  }

  setBaseDelayMs(delayMs: number): void {
    if (Number.isFinite(delayMs)) {
      this.baseDelayMs = clamp(Math.round(delayMs), 15, 150);
    }
  }

  getBaseDelayMs(): number {
    return this.baseDelayMs;
  }

  getEffectiveDelayMs(): number {
    return Math.round(this.effectiveDelayMs);
  }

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

    let playoutPerfMs = nowPerfMs;
    if (this.lastReceivedPerfMs > 0 && this.buffer.length > 0) {
      const prev = this.buffer[this.buffer.length - 1];
      const arrivalDelta = nowPerfMs - prev.receivedAtPerfMs;
      const tickDelta = snapshot.tick - prev.snapshot.tick;
      // Prefer exact deterministic simulation tick delta to eliminate server setInterval timer jitter
      const rawServerDelta =
        tickDelta > 0 && tickDelta < 60
          ? tickDelta * this.tickDtMs
          : Math.max(0, snapshot.serverTime - prev.snapshot.serverTime);
      const serverDelta = Math.max(0, rawServerDelta);

      if (serverDelta > 0 && serverDelta < 350 && arrivalDelta < 450) {
        const instantJitter = Math.abs(arrivalDelta - serverDelta);
        const alpha = instantJitter > this.arrivalJitterMs ? 0.28 : 0.07;
        this.arrivalJitterMs = lerp(this.arrivalJitterMs, Math.min(120, instantJitter), alpha);
      }

      // Maintain smooth server-paced playout timestamps so TCP packet bunching never teleports the ball
      const stepMs = clamp(serverDelta > 0 ? serverDelta : 33.33, 1, 350);
      const expectedPlayout = prev.playoutPerfMs + stepMs;
      const drift = nowPerfMs - expectedPlayout;
      if (Math.abs(drift) > 220) {
        playoutPerfMs = nowPerfMs;
      } else {
        // Symmetric gentle tracking preserves jitter headroom after bursts
        const adjust = drift < 0 ? 0.1 : 0.08;
        playoutPerfMs = Math.max(prev.playoutPerfMs + 1, expectedPlayout + drift * adjust);
      }
    }

    this.lastAcceptedTick = snapshot.tick;
    this.lastReceivedPerfMs = nowPerfMs;

    this.buffer.push({
      playoutPerfMs,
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
    this.arrivalJitterMs = 0;
    if (seedSnapshot) {
      this.buffer.push({
        playoutPerfMs: nowPerfMs,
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

  private computeAdaptiveDelayMs(): number {
    // At low ping (<80ms) keep tight baseDelayMs; at 150ms+ RTT add a modest TCP-jitter safety floor
    const highRttFloor =
      this.networkRttMs >= 80 ? Math.min(35, (this.networkRttMs - 80) * 0.25) : 0;
    const jitterMargin = Math.max(this.arrivalJitterMs, this.networkJitterMs * 0.5) * 1.5;
    const adaptiveDelayMs = clamp(
      this.baseDelayMs + highRttFloor + jitterMargin,
      this.baseDelayMs,
      200
    );
    this.effectiveDelayMs = adaptiveDelayMs;
    return adaptiveDelayMs;
  }

  getRenderTick(nowPerfMs: number): number | undefined {
    if (this.buffer.length === 0) return undefined;
    const latestEntry = this.buffer[this.buffer.length - 1];
    if (this.buffer.length === 1) return latestEntry.snapshot.tick;

    const adaptiveDelayMs = this.computeAdaptiveDelayMs();
    const targetRenderTime = nowPerfMs - adaptiveDelayMs;

    for (let i = 0; i < this.buffer.length - 1; i++) {
      const older = this.buffer[i];
      const newer = this.buffer[i + 1];
      if (targetRenderTime >= older.playoutPerfMs && targetRenderTime <= newer.playoutPerfMs) {
        const span = newer.playoutPerfMs - older.playoutPerfMs;
        const alpha = span > 0 ? clamp((targetRenderTime - older.playoutPerfMs) / span, 0, 1) : 1;
        return Math.round(lerp(older.snapshot.tick, newer.snapshot.tick, alpha));
      }
    }

    if (targetRenderTime > latestEntry.playoutPerfMs) {
      const extrapMs = Math.min(MAX_EXTRAPOLATION_MS, targetRenderTime - latestEntry.playoutPerfMs);
      return Math.round(latestEntry.snapshot.tick + extrapMs / this.tickDtMs);
    }

    return this.buffer[0].snapshot.tick;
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
        renderTick: 0,
      };
    }

    const latestEntry = this.buffer[this.buffer.length - 1];
    if (this.buffer.length === 1) {
      return {
        ball: latestEntry.snapshot.ball,
        players: latestEntry.snapshot.players,
        latestSnapshot: latestEntry.snapshot,
        renderTick: latestEntry.snapshot.tick,
      };
    }

    const adaptiveDelayMs = this.computeAdaptiveDelayMs();
    const targetRenderTime = nowPerfMs - adaptiveDelayMs;

    // Find bracketing snapshots around targetRenderTime using de-jittered playout timestamps
    for (let i = 0; i < this.buffer.length - 1; i++) {
      const older = this.buffer[i];
      const newer = this.buffer[i + 1];

      if (targetRenderTime >= older.playoutPerfMs && targetRenderTime <= newer.playoutPerfMs) {
        const span = newer.playoutPerfMs - older.playoutPerfMs;
        const alpha = span > 0 ? clamp((targetRenderTime - older.playoutPerfMs) / span, 0, 1) : 1;

        return {
          ball: interpolateBall(older.snapshot.ball, newer.snapshot.ball, alpha),
          players: [
            interpolatePlayer(older.snapshot.players[0], newer.snapshot.players[0], alpha),
            interpolatePlayer(older.snapshot.players[1], newer.snapshot.players[1], alpha),
          ],
          latestSnapshot: latestEntry.snapshot,
          renderTick: lerp(older.snapshot.tick, newer.snapshot.tick, alpha),
        };
      }
    }

    // If targetRenderTime is ahead of the newest snapshot, apply physics-aware bounded extrapolation
    if (targetRenderTime > latestEntry.playoutPerfMs) {
      const extrapMs = Math.min(MAX_EXTRAPOLATION_MS, targetRenderTime - latestEntry.playoutPerfMs);
      const totalDt = extrapMs / 1000;
      const latest = latestEntry.snapshot;

      const extrapolatePlayer = (p: PlayerSnapshot | null): PlayerSnapshot | null => {
        if (!p) return null;
        let x = p.x + p.vx * totalDt;
        let y = p.y;
        let vy = p.vy;
        let grounded = p.grounded;
        if (!grounded) {
          y = p.y + p.vy * totalDt + 0.5 * GRAVITY * totalDt * totalDt;
          vy = p.vy + GRAVITY * totalDt;
        }
        x = clamp(x, PLAYER_MIN_X, PLAYER_MAX_X);
        const floorY = GROUND_Y - PLAYER_HALF_HEIGHT;
        const minY = CEILING_Y + PLAYER_HALF_HEIGHT;
        if (y >= floorY) {
          y = floorY;
          if (vy > 0) vy = 0;
          grounded = true;
        } else if (y < minY) {
          y = minY;
          if (vy < 0) vy = 0;
        }
        return { ...p, x, y, vy, grounded };
      };

      const extrapP0 = extrapolatePlayer(latest.players[0]);
      const extrapP1 = extrapolatePlayer(latest.players[1]);

      const ball: BallSnapshot = { ...latest.ball };
      const subSteps = Math.max(1, Math.ceil(extrapMs / 16.67));
      const subDt = totalDt / subSteps;
      const linDamp = Math.exp(-BALL_LINEAR_DAMPING * subDt);
      const floorY = GROUND_Y - BALL_RADIUS;

      for (let s = 0; s < subSteps; s++) {
        ball.vy += GRAVITY * subDt;
        ball.vx *= linDamp;
        ball.vy *= linDamp;

        const speed = Math.hypot(ball.vx, ball.vy);
        if (speed > BALL_MAX_SPEED) {
          const scale = BALL_MAX_SPEED / speed;
          ball.vx *= scale;
          ball.vy *= scale;
        }

        ball.x += ball.vx * subDt;
        ball.y += ball.vy * subDt;
        ball.angle += ball.angularVelocity * subDt;

        if (ball.y >= floorY) {
          ball.y = floorY;
          if (ball.vy > 0) {
            ball.vy = ball.vy > 1.2 ? -ball.vy * BALL_RESTITUTION : 0;
          }
        } else if (ball.y <= CEILING_Y + BALL_RADIUS) {
          ball.y = CEILING_Y + BALL_RADIUS;
          if (ball.vy < 0) {
            ball.vy = -ball.vy * 0.72;
          }
        }

        if (ball.y < GOAL_TOP_Y - CROSSBAR_RADIUS) {
          if (ball.x < PITCH_LEFT_X + BALL_RADIUS) {
            ball.x = PITCH_LEFT_X + BALL_RADIUS;
            if (ball.vx < 0) ball.vx = -ball.vx * 0.72;
          } else if (ball.x > PITCH_RIGHT_X - BALL_RADIUS) {
            ball.x = PITCH_RIGHT_X - BALL_RADIUS;
            if (ball.vx > 0) ball.vx = -ball.vx * 0.72;
          }
        } else {
          if (ball.x < LEFT_ARENA_WALL_X + BALL_RADIUS) {
            ball.x = LEFT_ARENA_WALL_X + BALL_RADIUS;
            if (ball.vx < 0) ball.vx = -ball.vx * 0.35;
          } else if (ball.x > RIGHT_ARENA_WALL_X - BALL_RADIUS) {
            ball.x = RIGHT_ARENA_WALL_X - BALL_RADIUS;
            if (ball.vx > 0) ball.vx = -ball.vx * 0.35;
          }
          if (
            (ball.x < PITCH_LEFT_X || ball.x > PITCH_RIGHT_X) &&
            ball.y - BALL_RADIUS < GOAL_TOP_Y &&
            ball.vy < 0
          ) {
            ball.y = GOAL_TOP_Y + BALL_RADIUS;
            ball.vy = -ball.vy * 0.45;
          }
        }

        bounceBallCircle(ball, PITCH_LEFT_X, GOAL_TOP_Y, CROSSBAR_RADIUS, 0, 0, 0.75);
        bounceBallCircle(ball, PITCH_RIGHT_X, GOAL_TOP_Y, CROSSBAR_RADIUS, 0, 0, 0.75);
        for (const p of [extrapP0, extrapP1]) {
          if (!p) continue;
          bounceBallCircle(ball, p.x, p.y - 0.19, PLAYER_RADIUS * 0.91, p.vx, p.vy, 0.78);
          bounceBallCircle(ball, p.x, p.y + 0.18, 0.34, p.vx, p.vy, 0.65);
        }
      }

      return {
        ball,
        players: [extrapP0, extrapP1],
        latestSnapshot: latest,
        renderTick: latest.tick + extrapMs / this.tickDtMs,
      };
    }

    const oldest = this.buffer[0].snapshot;
    return {
      ball: oldest.ball,
      players: oldest.players,
      latestSnapshot: latestEntry.snapshot,
      renderTick: oldest.tick,
    };
  }
}

export function getRemoteSlot(localSlot: PlayerSlot): PlayerSlot {
  return localSlot === 0 ? 1 : 0;
}
