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

export interface SnapshotBufferTelemetry {
  underrunCount: number;
  missingIntervals: number;
  extrapolationMs: number;
  maxExtrapCeilingHits: number;
  effectiveDelayMs: number;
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

  const smoothKickAnimMs =
    a.kickAnimMs > 0 && b.kickAnimMs > 0 && a.kickAnimMs >= b.kickAnimMs
      ? lerp(a.kickAnimMs, b.kickAnimMs, t)
      : b.kickAnimMs;

  return {
    ...b,
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    vx: lerp(a.vx, b.vx, t),
    vy: lerp(a.vy, b.vy, t),
    kickAnimMs: smoothKickAnimMs,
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
  private observedSnapshotIntervalMs = 33.33;
  private baseDelayMs = SNAPSHOT_INTERPOLATION_DELAY_MS;
  private effectiveDelayMs = SNAPSHOT_INTERPOLATION_DELAY_MS;
  private maxExtrapCeilingMs = MAX_EXTRAPOLATION_MS;
  private underrunCount = 0;
  private missingIntervals = 0;
  private lastExtrapDurationMs = 0;
  private maxExtrapCeilingHits = 0;
  private wasAtExtrapCeiling = false;
  private lastSamplePerfMs = 0;
  private lastTargetRenderTime = 0;

  // Smooths brief extrapolation-to-interpolation frame mismatches without affecting goal/kickoff teleports
  private lastSampledBall: { x: number; y: number } | null = null;
  private ballVisualOffset = { x: 0, y: 0 };
  private lastSampledPlayers: [{ x: number; y: number } | null, { x: number; y: number } | null] = [
    null,
    null,
  ];
  private playerVisualOffsets: [{ x: number; y: number }, { x: number; y: number }] = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];
  private lastModeWasExtrap = false;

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

  setExtrapCeilingMs(ceilingMs: number): void {
    if (Number.isFinite(ceilingMs)) {
      this.maxExtrapCeilingMs = clamp(Math.round(ceilingMs), 60, MAX_EXTRAPOLATION_MS);
    }
  }

  getBaseDelayMs(): number {
    return this.baseDelayMs;
  }

  getEffectiveDelayMs(): number {
    return Math.round(this.effectiveDelayMs);
  }

  getTelemetry(): SnapshotBufferTelemetry {
    return {
      underrunCount: this.underrunCount,
      missingIntervals: this.missingIntervals,
      extrapolationMs: Math.round(this.lastExtrapDurationMs),
      maxExtrapCeilingHits: this.maxExtrapCeilingHits,
      effectiveDelayMs: Math.round(this.effectiveDelayMs),
    };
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

      const expectedTicks = Math.max(1, Math.round(this.observedSnapshotIntervalMs / this.tickDtMs));
      if (tickDelta > expectedTicks * 1.75 && tickDelta < 60) {
        this.missingIntervals += Math.max(1, Math.floor(tickDelta / expectedTicks) - 1);
      }

      if (serverDelta > 0 && serverDelta < 350 && arrivalDelta < 450) {
        const instantJitter = Math.abs(arrivalDelta - serverDelta);
        const alpha = instantJitter > this.arrivalJitterMs ? 0.28 : 0.07;
        this.arrivalJitterMs = lerp(this.arrivalJitterMs, Math.min(120, instantJitter), alpha);
        this.observedSnapshotIntervalMs = lerp(
          this.observedSnapshotIntervalMs,
          clamp(serverDelta, 16, 100),
          0.15
        );
      }

      // Maintain smooth server-paced playout timestamps so TCP packet bunching never teleports the ball
      const stepMs = clamp(serverDelta > 0 ? serverDelta : this.observedSnapshotIntervalMs, 1, 350);
      const expectedPlayout = prev.playoutPerfMs + stepMs;
      const drift = nowPerfMs - expectedPlayout;
      if (drift > 220) {
        // Re-space existing entries forward after a stall without pushing buffer[0] past targetRenderTime
        const maxSafeShift = Math.max(
          0,
          nowPerfMs - this.effectiveDelayMs - this.buffer[0].playoutPerfMs
        );
        const shift = Math.min(drift, maxSafeShift);
        if (shift > 0) {
          for (const entry of this.buffer) {
            entry.playoutPerfMs += shift;
          }
        }
        playoutPerfMs = Math.max(prev.playoutPerfMs + stepMs, nowPerfMs);
      } else if (drift < -220) {
        // Avoid shifting buffered history backward into extrapolation
        playoutPerfMs = Math.max(prev.playoutPerfMs + 1, nowPerfMs);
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
    this.underrunCount = 0;
    this.missingIntervals = 0;
    this.lastExtrapDurationMs = 0;
    this.maxExtrapCeilingHits = 0;
    this.wasAtExtrapCeiling = false;
    this.lastSamplePerfMs = 0;
    this.lastTargetRenderTime = 0;
    this.lastSampledBall = null;
    this.ballVisualOffset = { x: 0, y: 0 };
    this.lastSampledPlayers = [null, null];
    this.playerVisualOffsets = [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ];
    this.lastModeWasExtrap = false;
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

  private computeAdaptiveDelayMs(dtSeconds?: number): number {
    // When running 60 Hz UDP snapshots (interval <= 22ms), use a tighter 28ms floor at low ping;
    // at 30 Hz keep baseDelayMs (45ms) and scale headroom smoothly for high RTT or UDP jitter.
    const effectiveBase =
      this.observedSnapshotIntervalMs <= 22
        ? Math.min(this.baseDelayMs, 28)
        : this.baseDelayMs;
    const intervalFloor = Math.max(effectiveBase, this.observedSnapshotIntervalMs * 1.15);
    const highRttFloor =
      this.networkRttMs >= 95 ? Math.min(45, (this.networkRttMs - 95) * 0.3) : 0;
    const jitterMargin = Math.max(this.arrivalJitterMs, this.networkJitterMs * 0.5) * 1.6;
    const targetDelayMs = clamp(
      intervalFloor + highRttFloor + jitterMargin,
      intervalFloor,
      220
    );

    if (dtSeconds !== undefined && this.effectiveDelayMs > targetDelayMs) {
      // Slew buffer delay down gradually so jitter recovery never skips frames forward
      const maxDrop = Math.max(1, dtSeconds * 45);
      this.effectiveDelayMs = Math.max(targetDelayMs, this.effectiveDelayMs - maxDrop);
    } else {
      this.effectiveDelayMs = targetDelayMs;
    }
    return this.effectiveDelayMs;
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

  sample(nowPerfMs: number, dtSeconds: number = 1 / 60): InterpolatedWorld {
    const { world: raw, isExtrapolated } = this.sampleRaw(nowPerfMs, dtSeconds);

    // Detect transitions out of extrapolation or sudden post-drop frame jumps and smooth them cleanly
    const transitionFromExtrap = this.lastModeWasExtrap && !isExtrapolated;
    if (isExtrapolated && !this.lastModeWasExtrap) {
      this.underrunCount += 1;
    }
    this.lastModeWasExtrap = isExtrapolated;
    if (!isExtrapolated) {
      this.lastExtrapDurationMs = 0;
      this.wasAtExtrapCeiling = false;
    }

    const clampedDt = Math.max(0.001, Math.min(0.1, dtSeconds));
    const decay = Math.exp(-13 * clampedDt);
    const ballSpeed = Math.hypot(raw.ball.vx, raw.ball.vy);
    const ballJumpThreshold = Math.max(BALL_MAX_SPEED, ballSpeed) * clampedDt * 1.45 + 0.14;

    // Ball smoothing
    if (this.lastSampledBall) {
      const prevVisualX = this.lastSampledBall.x + this.ballVisualOffset.x;
      const prevVisualY = this.lastSampledBall.y + this.ballVisualOffset.y;
      const rawJumpDist = Math.hypot(
        raw.ball.x - this.lastSampledBall.x,
        raw.ball.y - this.lastSampledBall.y
      );
      if (rawJumpDist >= 3.5) {
        // Intentional goal/kickoff reset: snap immediately
        this.ballVisualOffset = { x: 0, y: 0 };
      } else if (transitionFromExtrap || rawJumpDist > ballJumpThreshold) {
        this.ballVisualOffset = {
          x: prevVisualX - raw.ball.x,
          y: prevVisualY - raw.ball.y,
        };
      } else {
        this.ballVisualOffset.x *= decay;
        this.ballVisualOffset.y *= decay;
        if (Math.abs(this.ballVisualOffset.x) < 0.002) this.ballVisualOffset.x = 0;
        if (Math.abs(this.ballVisualOffset.y) < 0.002) this.ballVisualOffset.y = 0;
      }
    }
    this.lastSampledBall = { x: raw.ball.x, y: raw.ball.y };

    // Remote/snapshot player smoothing
    const smoothedPlayers: [PlayerSnapshot | null, PlayerSnapshot | null] = [
      raw.players[0],
      raw.players[1],
    ];
    for (const slot of [0, 1] as const) {
      const p = raw.players[slot];
      const prevP = this.lastSampledPlayers[slot];
      const offset = this.playerVisualOffsets[slot];
      if (!p) {
        this.lastSampledPlayers[slot] = null;
        offset.x = 0;
        offset.y = 0;
        continue;
      }
      if (prevP) {
        const prevVisualX = prevP.x + offset.x;
        const prevVisualY = prevP.y + offset.y;
        const rawJumpDist = Math.hypot(p.x - prevP.x, p.y - prevP.y);
        const playerSpeed = Math.hypot(p.vx, p.vy);
        const playerJumpThreshold = Math.max(13.5, playerSpeed) * clampedDt * 1.45 + 0.12;
        if (rawJumpDist >= 3.0) {
          offset.x = 0;
          offset.y = 0;
        } else if (transitionFromExtrap || rawJumpDist > playerJumpThreshold) {
          offset.x = prevVisualX - p.x;
          offset.y = prevVisualY - p.y;
        } else {
          offset.x *= decay;
          offset.y *= decay;
          if (Math.abs(offset.x) < 0.002) offset.x = 0;
          if (Math.abs(offset.y) < 0.002) offset.y = 0;
        }
      }
      this.lastSampledPlayers[slot] = { x: p.x, y: p.y };
      smoothedPlayers[slot] = {
        ...p,
        x: p.x + offset.x,
        y: p.y + offset.y,
      };
    }

    return {
      ball: {
        ...raw.ball,
        x: raw.ball.x + this.ballVisualOffset.x,
        y: raw.ball.y + this.ballVisualOffset.y,
      },
      players: smoothedPlayers,
      latestSnapshot: raw.latestSnapshot,
      renderTick: raw.renderTick,
    };
  }

  private sampleRaw(
    nowPerfMs: number,
    dtSeconds: number = 1 / 60
  ): { world: InterpolatedWorld; isExtrapolated: boolean } {
    if (this.buffer.length === 0) {
      return {
        isExtrapolated: false,
        world: {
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
        },
      };
    }

    const latestEntry = this.buffer[this.buffer.length - 1];
    if (this.buffer.length === 1) {
      this.lastSamplePerfMs = nowPerfMs;
      this.lastTargetRenderTime = latestEntry.playoutPerfMs;
      return {
        isExtrapolated: false,
        world: {
          ball: latestEntry.snapshot.ball,
          players: latestEntry.snapshot.players,
          latestSnapshot: latestEntry.snapshot,
          renderTick: latestEntry.snapshot.tick,
        },
      };
    }

    const adaptiveDelayMs = this.computeAdaptiveDelayMs(dtSeconds);
    const rawTargetRenderTime = nowPerfMs - adaptiveDelayMs;
    const dtSampleMs =
      this.lastSamplePerfMs > 0 ? Math.max(0, nowPerfMs - this.lastSamplePerfMs) : 0;
    this.lastSamplePerfMs = nowPerfMs;

    let targetRenderTime = rawTargetRenderTime;
    if (this.lastTargetRenderTime > 0 && rawTargetRenderTime < this.lastTargetRenderTime) {
      // Avoid rewinding playback time when adaptive delay widens; advance slowly until buffer catches up
      targetRenderTime = Math.min(
        rawTargetRenderTime + 120,
        this.lastTargetRenderTime + dtSampleMs * 0.35
      );
    }
    this.lastTargetRenderTime = targetRenderTime;

    // Find bracketing snapshots around targetRenderTime using de-jittered playout timestamps
    for (let i = 0; i < this.buffer.length - 1; i++) {
      const older = this.buffer[i];
      const newer = this.buffer[i + 1];

      if (targetRenderTime >= older.playoutPerfMs && targetRenderTime <= newer.playoutPerfMs) {
        const span = newer.playoutPerfMs - older.playoutPerfMs;
        const alpha = span > 0 ? clamp((targetRenderTime - older.playoutPerfMs) / span, 0, 1) : 1;

        return {
          isExtrapolated: false,
          world: {
            ball: interpolateBall(older.snapshot.ball, newer.snapshot.ball, alpha),
            players: [
              interpolatePlayer(older.snapshot.players[0], newer.snapshot.players[0], alpha),
              interpolatePlayer(older.snapshot.players[1], newer.snapshot.players[1], alpha),
            ],
            latestSnapshot: latestEntry.snapshot,
            renderTick: lerp(older.snapshot.tick, newer.snapshot.tick, alpha),
          },
        };
      }
    }

    // If targetRenderTime is ahead of the newest snapshot, apply physics-aware bounded extrapolation
    if (targetRenderTime > latestEntry.playoutPerfMs) {
      const rawAheadMs = targetRenderTime - latestEntry.playoutPerfMs;
      const extrapMs = Math.min(this.maxExtrapCeilingMs, rawAheadMs);
      this.lastExtrapDurationMs = extrapMs;
      if (rawAheadMs >= this.maxExtrapCeilingMs) {
        if (!this.wasAtExtrapCeiling) {
          this.maxExtrapCeilingHits += 1;
          this.wasAtExtrapCeiling = true;
        }
      } else {
        this.wasAtExtrapCeiling = false;
      }

      // Use conservative player extrapolation cap so remote opponents don't overshoot during stalls
      const playerExtrapDt = Math.min(extrapMs, Math.min(this.maxExtrapCeilingMs, 95)) / 1000;
      const totalDt = extrapMs / 1000;
      const latest = latestEntry.snapshot;

      const extrapolatePlayer = (p: PlayerSnapshot | null): PlayerSnapshot | null => {
        if (!p) return null;
        let x = p.x + p.vx * playerExtrapDt;
        let y = p.y;
        let vy = p.vy;
        let grounded = p.grounded;
        if (!grounded) {
          y = p.y + p.vy * playerExtrapDt + 0.5 * GRAVITY * playerExtrapDt * playerExtrapDt;
          vy = p.vy + GRAVITY * playerExtrapDt;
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
        isExtrapolated: true,
        world: {
          ball,
          players: [extrapP0, extrapP1],
          latestSnapshot: latest,
          renderTick: latest.tick + extrapMs / this.tickDtMs,
        },
      };
    }

    const oldest = this.buffer[0].snapshot;
    return {
      isExtrapolated: false,
      world: {
        ball: oldest.ball,
        players: oldest.players,
        latestSnapshot: latestEntry.snapshot,
        renderTick: oldest.tick,
      },
    };
  }
}

export function getRemoteSlot(localSlot: PlayerSlot): PlayerSlot {
  return localSlot === 0 ? 1 : 0;
}
