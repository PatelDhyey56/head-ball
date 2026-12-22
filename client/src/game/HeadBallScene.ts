import Phaser from 'phaser';
import {
  BALL_RADIUS,
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  CROSSBAR_RADIUS,
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  GOAL_TOP_Y,
  GROUND_Y,
  LEFT_ARENA_WALL_X,
  PITCH_LEFT_X,
  PITCH_RIGHT_X,
  PIXELS_PER_METER,
  PLAYER_HALF_HEIGHT,
  PLAYER_RADIUS,
  RIGHT_ARENA_WALL_X,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type MatchPhase,
  type MoveDirection,
  type PlayerMeta,
  type PlayerSlot,
  type PongMessage,
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import type { GameTransport } from '../network/TransportAdapter.js';
import { ClockSync } from './ClockSync.js';
import { InputPredictor } from './InputPredictor.js';
import { SnapshotBuffer, getRemoteSlot } from './SnapshotBuffer.js';
import type { SoundSynthesizer } from './SoundSynthesizer.js';

export interface DebugMetrics {
  fps: number;
  targetFps: number | null;
  tickRateHz: number;
  snapshotRateHz: number;
  rttMs: number;
  jitterMs: number;
  interpDelayMs: number;
  serverTick: number;
  snapshotAgeMs: number;
  reconciliationError: number;
  tickDurationMs: number;
  droppedTicks: number;
  pendingInputs: number;
}

export interface TouchControlState {
  left: boolean;
  right: boolean;
  jump: boolean;
  kick: boolean;
}

export interface SceneBridge {
  transport: GameTransport;
  sound: SoundSynthesizer;
  localSlot: PlayerSlot;
  tickRateHz?: number;
  snapshotRateHz?: number;
  targetFps?: number | null;
  interpDelayMs?: number;
  playersMeta: PlayerMeta[];
  onDebugMetrics: (metrics: DebugMetrics) => void;
}

interface PlayerVisual {
  container: Phaser.GameObjects.Container;
  headGroup: Phaser.GameObjects.Container;
  boot: Phaser.GameObjects.Container;
  shadow: Phaser.GameObjects.Ellipse;
  label: Phaser.GameObjects.Text;
  eyeLeft: Phaser.GameObjects.Arc;
  eyeRight: Phaser.GameObjects.Arc;
}

const LOGICAL_WIDTH = WORLD_WIDTH * PIXELS_PER_METER; // 1280
const LOGICAL_HEIGHT = WORLD_HEIGHT * PIXELS_PER_METER; // 720

export class HeadBallScene extends Phaser.Scene {
  private bridge?: SceneBridge;
  private pendingMeta: { slot: PlayerSlot; playersMeta: PlayerMeta[] } | null = null;
  private predictor = new InputPredictor(0);
  private snapshotBuffer = new SnapshotBuffer();
  private clockSync = new ClockSync();

  private localSlot: PlayerSlot = 0;
  private tickRateHz = DEFAULT_TICK_RATE_HZ;
  private snapshotRateHz = DEFAULT_SNAPSHOT_RATE_HZ;
  private fixedStepMs = 1000 / DEFAULT_TICK_RATE_HZ;
  private targetFps: number | null = null;
  private renderThrottleAccumMs = 0;
  private renderedFramesWindowCount = 0;
  private renderedFpsWindowStartMs = 0;
  private measuredRenderFps = 60;

  private currentPhase: MatchPhase = 'WAITING';
  private pausedForDisconnect = false;
  private lastSnapshot: WorldSnapshot | null = null;

  private inputAccumulatorMs = 0;
  private lastDebugEmitMs = 0;
  private currentRttMs = 0;
  private prevGrounded: [boolean, boolean] = [true, true];
  private prevDustEmpty = true;
  private prevTrailEmpty = true;
  private ballTrail: Array<{ x: number; y: number; alpha: number }> = [];
  private ballTrailG!: Phaser.GameObjects.Graphics;
  private dustParticles: Array<{ x: number; y: number; vx: number; vy: number; alpha: number; r: number }> = [];
  private dustG!: Phaser.GameObjects.Graphics;

  // Input states
  private keysDown = new Set<string>();
  private latchedJumpTap = false;
  private latchedKickTap = false;
  private touchState: TouchControlState = { left: false, right: false, jump: false, kick: false };

  // Visual objects
  private playerVisuals!: [PlayerVisual, PlayerVisual];
  private ballContainer!: Phaser.GameObjects.Container;
  private ballShadow!: Phaser.GameObjects.Ellipse;
  private goalParticles: Phaser.GameObjects.Arc[] = [];
  private kickFlashCircle!: Phaser.GameObjects.Arc;

  private boundKeyDown!: (e: KeyboardEvent) => void;
  private boundKeyUp!: (e: KeyboardEvent) => void;
  private boundBlur!: () => void;
  private boundVisibilityChange!: () => void;

  constructor() {
    super({ key: 'HeadBallScene' });
  }

  init(data: { bridge: SceneBridge }): void {
    this.bridge = data.bridge;
    if (this.pendingMeta) {
      this.localSlot = this.pendingMeta.slot;
      this.bridge.playersMeta = this.pendingMeta.playersMeta;
      this.pendingMeta = null;
    } else {
      this.localSlot = data.bridge.localSlot;
    }
    if (data.bridge.tickRateHz) {
      this.setTickRateHz(data.bridge.tickRateHz);
    }
    if (data.bridge.snapshotRateHz) {
      this.snapshotRateHz = data.bridge.snapshotRateHz;
    }
    if (data.bridge.targetFps !== undefined) {
      this.setTargetFps(data.bridge.targetFps);
    }
    if (data.bridge.interpDelayMs !== undefined) {
      this.snapshotBuffer.setBaseDelayMs(data.bridge.interpDelayMs);
    }
    this.predictor.reset(this.localSlot);
    this.snapshotBuffer.reset();
    this.clockSync.reset();
  }

  setTickRateHz(hz: number): void {
    if (!Number.isFinite(hz) || hz <= 0) return;
    this.tickRateHz = Math.round(hz);
    this.fixedStepMs = 1000 / this.tickRateHz;
    this.predictor.setTickRateHz(this.tickRateHz);
    this.clockSync.setTickRateHz(this.tickRateHz);
  }

  setSnapshotRateHz(hz: number): void {
    if (Number.isFinite(hz) && hz > 0) {
      this.snapshotRateHz = Math.round(hz);
    }
  }

  setTargetFps(fps: number | null): void {
    this.targetFps = fps && fps > 0 ? Math.round(fps) : null;
    this.renderThrottleAccumMs = 0;
  }

  setInterpDelayMs(delayMs: number): void {
    this.snapshotBuffer.setBaseDelayMs(delayMs);
  }

  create(): void {
    this.drawStadiumAndPitch();
    this.ballTrailG = this.add.graphics().setDepth(8);
    this.dustG = this.add.graphics().setDepth(8);
    this.createBallVisual();
    this.playerVisuals = [
      this.createPlayerVisual(0, this.getNickname(0)),
      this.createPlayerVisual(1, this.getNickname(1)),
    ];
    this.drawGoalsForeground();

    this.kickFlashCircle = this.add.circle(0, 0, 26, 0xfef08a, 0).setDepth(15);

    this.setupInputListeners();
  }

  update(_time: number, delta: number): void {
    const nowPerf = performance.now();
    let effectiveDelta = delta;

    // Optional target FPS cap for testing low-FPS gameplay (e.g. 15 / 30 FPS) while keeping simulation real-time
    if (this.targetFps !== null) {
      this.renderThrottleAccumMs += delta;
      const frameBudgetMs = 1000 / this.targetFps;
      if (this.renderThrottleAccumMs + 0.5 < frameBudgetMs) {
        return;
      }
      effectiveDelta = this.renderThrottleAccumMs;
      this.renderThrottleAccumMs = 0;
    }

    if (this.renderedFpsWindowStartMs === 0) {
      this.renderedFpsWindowStartMs = nowPerf;
    }
    this.renderedFramesWindowCount += 1;
    const fpsWindowElapsed = nowPerf - this.renderedFpsWindowStartMs;
    if (fpsWindowElapsed >= 500) {
      this.measuredRenderFps = Math.round((this.renderedFramesWindowCount * 1000) / fpsWindowElapsed);
      this.renderedFramesWindowCount = 0;
      this.renderedFpsWindowStartMs = nowPerf;
    }

    const clampedDelta = Math.min(effectiveDelta, 120);
    const dtSeconds = clampedDelta / 1000;

    const canControl = this.currentPhase === 'PLAYING' && !this.pausedForDisconnect;
    const remoteSlot = getRemoteSlot(this.localSlot);
    const baseTargetTick = this.clockSync.estimateServerTick(nowPerf);

    // Fixed-step simulation input & local prediction loop (supports down to ~10-15 FPS without slowing down)
    this.inputAccumulatorMs += clampedDelta;
    let steps = 0;
    while (this.inputAccumulatorMs + 0.5 >= this.fixedStepMs && steps < 8) {
      this.inputAccumulatorMs -= this.fixedStepMs;
      const targetTick = baseTargetTick !== undefined ? baseTargetTick + steps : undefined;
      steps += 1;

      const move = this.computeMoveDirection();
      const jump = this.isJumpActive();
      const kick = this.isKickActive();

      this.latchedJumpTap = false;
      this.latchedKickTap = false;

      if (canControl && this.bridge) {
        const msg = this.predictor.stepLocalInput({ move, jump, kick }, nowPerf, true, targetTick);
        if (msg) {
          this.bridge.transport.sendInput(msg);
        }
      }
    }

    this.predictor.decayVisualError(dtSeconds);

    // Sample interpolated world state at display refresh rate
    const sampled = this.snapshotBuffer.sample(nowPerf);

    // Update ball first so player eye tracking points directly at the rendered ball
    const ball = sampled.ball;
    const bx = ball.x * PIXELS_PER_METER;
    const by = ball.y * PIXELS_PER_METER;
    this.ballContainer.setPosition(bx, by);
    this.ballContainer.setRotation(ball.angle);

    // Update local player visual from predictor (when playing) or snapshot (when waiting/countdown/paused)
    const localSnap = sampled.players[this.localSlot];
    if (this.currentPhase === 'PLAYING' && !this.pausedForDisconnect) {
      const predicted = this.predictor.getRenderState();
      this.checkDustTrigger(this.localSlot, predicted.x, predicted.grounded);
      this.applyPlayerVisual(
        this.localSlot,
        predicted.x,
        predicted.y,
        predicted.vx,
        predicted.facing,
        predicted.kickAnimMs,
        bx,
        by
      );
    } else if (localSnap) {
      this.checkDustTrigger(this.localSlot, localSnap.x, localSnap.grounded);
      this.applyPlayerVisual(
        this.localSlot,
        localSnap.x,
        localSnap.y,
        localSnap.vx,
        localSnap.facing,
        localSnap.kickAnimMs,
        bx,
        by
      );
    }

    // Update remote player visual from interpolated snapshot buffer
    const remoteSnap = sampled.players[remoteSlot];
    if (remoteSnap) {
      this.checkDustTrigger(remoteSlot, remoteSnap.x, remoteSnap.grounded);
      this.applyPlayerVisual(
        remoteSlot,
        remoteSnap.x,
        remoteSnap.y,
        remoteSnap.vx,
        remoteSnap.facing,
        remoteSnap.kickAnimMs,
        bx,
        by
      );
    }

    // Fast-shot motion trail & turf dust FX (shed automatically on low FPS < 25)
    const currentFps =
      this.targetFps !== null ? this.measuredRenderFps : Math.round(this.game.loop.actualFps || 60);
    const ballSpeed = Math.hypot(ball.vx, ball.vy);
    if (currentFps >= 25) {
      this.updateBallTrail(bx, by, ballSpeed, dtSeconds);
      this.updateDustParticles(dtSeconds);
    } else {
      if (!this.prevTrailEmpty) {
        this.ballTrail = [];
        this.ballTrailG.clear();
        this.prevTrailEmpty = true;
      }
      if (!this.prevDustEmpty) {
        this.dustParticles = [];
        this.dustG.clear();
        this.prevDustEmpty = true;
      }
    }

    const groundPx = GROUND_Y * PIXELS_PER_METER;
    const heightAboveGround = Math.max(0, groundPx - (by + BALL_RADIUS * PIXELS_PER_METER));
    const shadowScale = Math.max(0.35, 1 - heightAboveGround / 480);
    this.ballShadow.setPosition(bx, groundPx + 4);
    this.ballShadow.setScale(shadowScale, shadowScale * 0.45);
    this.ballShadow.setAlpha(0.32 * shadowScale);

    // Animate kick flash fade
    if (this.kickFlashCircle.alpha > 0) {
      this.kickFlashCircle.alpha = Math.max(0, this.kickFlashCircle.alpha - dtSeconds * 4.5);
    }

    // Emit debug metrics at ~10 Hz
    if (this.bridge && nowPerf - this.lastDebugEmitMs >= 100) {
      this.lastDebugEmitMs = nowPerf;
      this.bridge.onDebugMetrics({
        fps: this.targetFps !== null ? this.measuredRenderFps : Math.round(this.game.loop.actualFps || 60),
        targetFps: this.targetFps,
        tickRateHz: this.tickRateHz,
        snapshotRateHz: this.snapshotRateHz,
        rttMs: this.currentRttMs,
        jitterMs: this.clockSync.getJitterMs(),
        interpDelayMs: this.snapshotBuffer.getEffectiveDelayMs(),
        serverTick: this.lastSnapshot?.tick ?? 0,
        snapshotAgeMs: this.snapshotBuffer.getSnapshotAgeMs(nowPerf),
        reconciliationError: Number(this.predictor.getReconciliationError().toFixed(3)),
        tickDurationMs: this.lastSnapshot?.tickDurationMs ?? 0,
        droppedTicks: this.lastSnapshot?.droppedTicks ?? 0,
        pendingInputs: this.predictor.getPendingCount(),
      });
    }
  }

  onSnapshot(snapshot: WorldSnapshot): void {
    const nowPerf = performance.now();
    const prevPhase = this.currentPhase;
    const prevPaused = this.pausedForDisconnect;
    const prevTick = this.lastSnapshot?.tick ?? 0;

    const accepted = this.snapshotBuffer.push(snapshot, nowPerf);
    if (!accepted) return;

    this.lastSnapshot = snapshot;
    this.currentPhase = snapshot.phase;
    this.pausedForDisconnect = snapshot.pausedForDisconnect;
    this.clockSync.onSnapshotTick(snapshot.tick, nowPerf);

    const phaseReset =
      (prevPhase !== 'PLAYING' && snapshot.phase === 'PLAYING') ||
      (prevPhase === 'GOAL_PAUSE' && snapshot.phase === 'PLAYING') ||
      (prevPaused && !snapshot.pausedForDisconnect) ||
      (prevTick > 0 && snapshot.tick - prevTick > 30);

    if (phaseReset) {
      this.snapshotBuffer.reset(snapshot, nowPerf);
    }

    const localPlayerSnap = snapshot.players[this.localSlot];
    if (localPlayerSnap) {
      if (snapshot.phase !== 'PLAYING' || phaseReset) {
        this.predictor.reset(this.localSlot, localPlayerSnap);
      } else {
        this.predictor.reconcile(localPlayerSnap, false);
      }
    }
  }

  onServerEvent(event: ServerEvent): void {
    if (!this.bridge) return;
    const isNew = this.bridge.sound.handleServerEvent(event);
    if (!isNew || !this.ballContainer || !this.kickFlashCircle) return;

    if (event.type === 'BALL_KICKED') {
      const bx = this.ballContainer.x;
      const by = this.ballContainer.y;
      this.kickFlashCircle.setPosition(bx, by);
      this.kickFlashCircle.setAlpha(0.75);
      this.kickFlashCircle.setScale(0.7);
      this.tweens.add({
        targets: this.kickFlashCircle,
        scale: 1.8,
        alpha: 0,
        duration: 180,
        ease: 'Cubic.easeOut',
      });
    } else if (event.type === 'GOAL_SCORED') {
      this.spawnGoalBurst(event.scoringSlot);
    }
  }

  onPong(pong: PongMessage): void {
    this.currentRttMs = this.clockSync.onPong(pong, performance.now());
  }

  onRttSample(rttMs: number): void {
    this.currentRttMs = rttMs;
  }

  updatePlayersMeta(slot: PlayerSlot, playersMeta: PlayerMeta[]): void {
    this.localSlot = slot;
    if (!this.bridge) {
      this.pendingMeta = { slot, playersMeta };
      return;
    }
    this.bridge.playersMeta = playersMeta;
    if (this.playerVisuals) {
      this.playerVisuals[0].label.setText(this.getNickname(0));
      this.playerVisuals[1].label.setText(this.getNickname(1));
    }
  }

  setTouchInput(next: Partial<TouchControlState>): void {
    if (next.jump && !this.touchState.jump) {
      this.latchedJumpTap = true;
    }
    if (next.kick && !this.touchState.kick) {
      this.latchedKickTap = true;
    }
    this.touchState = { ...this.touchState, ...next };
  }

  clearInputs(): void {
    this.keysDown.clear();
    this.latchedJumpTap = false;
    this.latchedKickTap = false;
    this.touchState = { left: false, right: false, jump: false, kick: false };
    if (this.currentPhase === 'PLAYING' && this.bridge) {
      const msg = this.predictor.stepLocalInput(
        { move: 0, jump: false, kick: false },
        performance.now(),
        true
      );
      if (msg) {
        this.bridge.transport.sendInput(msg);
      }
    }
  }

  private getNickname(slot: PlayerSlot): string {
    const found = this.bridge?.playersMeta.find((p) => p.slot === slot);
    return found?.nickname || (slot === 0 ? 'Player 1' : 'Player 2');
  }

  private computeMoveDirection(): MoveDirection {
    const left =
      this.keysDown.has('KeyA') ||
      this.keysDown.has('ArrowLeft') ||
      this.touchState.left;
    const right =
      this.keysDown.has('KeyD') ||
      this.keysDown.has('ArrowRight') ||
      this.touchState.right;

    if (left && !right) return -1;
    if (right && !left) return 1;
    return 0;
  }

  private isJumpActive(): boolean {
    return (
      this.latchedJumpTap ||
      this.keysDown.has('KeyW') ||
      this.keysDown.has('ArrowUp') ||
      this.keysDown.has('Space') ||
      this.touchState.jump
    );
  }

  private isKickActive(): boolean {
    return (
      this.latchedKickTap ||
      this.keysDown.has('KeyK') ||
      this.keysDown.has('KeyJ') ||
      this.touchState.kick
    );
  }

  private setupInputListeners(): void {
    this.boundKeyDown = (e: KeyboardEvent) => {
      if (
        e.code === 'Space' ||
        e.code === 'ArrowUp' ||
        e.code === 'ArrowLeft' ||
        e.code === 'ArrowRight'
      ) {
        e.preventDefault();
      }
      if (!this.keysDown.has(e.code)) {
        if (e.code === 'KeyW' || e.code === 'ArrowUp' || e.code === 'Space') {
          this.latchedJumpTap = true;
        }
        if (e.code === 'KeyK' || e.code === 'KeyJ') {
          this.latchedKickTap = true;
        }
      }
      this.keysDown.add(e.code);
    };

    this.boundKeyUp = (e: KeyboardEvent) => {
      this.keysDown.delete(e.code);
    };

    this.boundBlur = () => {
      this.clearInputs();
    };

    this.boundVisibilityChange = () => {
      if (document.hidden) {
        this.clearInputs();
      }
    };

    window.addEventListener('keydown', this.boundKeyDown);
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundBlur);
    document.addEventListener('visibilitychange', this.boundVisibilityChange);

    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      window.removeEventListener('keydown', this.boundKeyDown);
      window.removeEventListener('keyup', this.boundKeyUp);
      window.removeEventListener('blur', this.boundBlur);
      document.removeEventListener('visibilitychange', this.boundVisibilityChange);
    });
  }

  private drawStadiumAndPitch(): void {
    const g = this.add.graphics();
    const groundPx = GROUND_Y * PIXELS_PER_METER; // 620
    const leftLinePx = PITCH_LEFT_X * PIXELS_PER_METER; // 100
    const rightLinePx = PITCH_RIGHT_X * PIXELS_PER_METER; // 1180

    // Evening stadium sky backdrop
    g.fillGradientStyle(0x0b132b, 0x0b132b, 0x1c2541, 0x1c2541, 1);
    g.fillRect(0, 0, LOGICAL_WIDTH, groundPx);

    // Distant stands silhouette
    g.fillStyle(0x162038, 1);
    g.fillRect(0, groundPx - 190, LOGICAL_WIDTH, 190);
    g.fillStyle(0x233152, 0.8);
    for (let x = 24; x < LOGICAL_WIDTH; x += 28) {
      for (let row = 0; row < 4; row++) {
        const y = groundPx - 165 + row * 28 + ((x / 28) % 2) * 4;
        g.fillCircle(x, y, 5);
      }
    }

    // Stadium floodlights
    const floodXs = [220, 1060];
    for (const fx of floodXs) {
      g.fillStyle(0x334155, 1);
      g.fillRect(fx - 6, 40, 12, groundPx - 230);
      g.fillStyle(0xe2e8f0, 0.95);
      g.fillRoundedRect(fx - 38, 28, 76, 26, 6);
      g.fillStyle(0xfef9c3, 0.08);
      g.fillTriangle(fx, 54, fx - 240, groundPx, fx + 240, groundPx);
    }

    // Advertising board strip behind pitch
    g.fillStyle(0x0f172a, 1);
    g.fillRect(0, groundPx - 28, LOGICAL_WIDTH, 28);
    g.fillStyle(0x38bdf8, 0.6);
    g.fillRect(0, groundPx - 28, LOGICAL_WIDTH, 3);

    // Turf stripes
    const stripeCount = 12;
    const stripeW = LOGICAL_WIDTH / stripeCount;
    for (let i = 0; i < stripeCount; i++) {
      g.fillStyle(i % 2 === 0 ? 0x15803d : 0x166534, 1);
      g.fillRect(i * stripeW, groundPx, stripeW + 1, LOGICAL_HEIGHT - groundPx);
    }

    // Crisp pitch top line & markings
    g.fillStyle(0x22c55e, 1);
    g.fillRect(0, groundPx, LOGICAL_WIDTH, 5);

    g.lineStyle(3, 0xffffff, 0.85);
    g.lineBetween(leftLinePx, groundPx + 14, rightLinePx, groundPx + 14);
    g.lineBetween(LOGICAL_WIDTH / 2, groundPx + 5, LOGICAL_WIDTH / 2, LOGICAL_HEIGHT - 12);
    g.strokeCircle(LOGICAL_WIDTH / 2, groundPx + 42, 34);
  }

  private drawGoalsForeground(): void {
    const g = this.add.graphics().setDepth(12);
    const groundPx = GROUND_Y * PIXELS_PER_METER;
    const goalTopPx = GOAL_TOP_Y * PIXELS_PER_METER;
    const leftPostPx = PITCH_LEFT_X * PIXELS_PER_METER;
    const rightPostPx = PITCH_RIGHT_X * PIXELS_PER_METER;
    const leftBackPx = LEFT_ARENA_WALL_X * PIXELS_PER_METER;
    const rightBackPx = RIGHT_ARENA_WALL_X * PIXELS_PER_METER;
    const postRadiusPx = CROSSBAR_RADIUS * PIXELS_PER_METER;

    const drawGoal = (frontX: number, backX: number) => {
      const minX = Math.min(frontX, backX);
      const maxX = Math.max(frontX, backX);

      // Net mesh
      g.lineStyle(1.5, 0xe2e8f0, 0.35);
      for (let x = minX; x <= maxX; x += 14) {
        g.lineBetween(x, goalTopPx, x, groundPx);
      }
      for (let y = goalTopPx; y <= groundPx; y += 16) {
        g.lineBetween(minX, y, maxX, y);
      }

      // Goal frame & crossbar
      g.lineStyle(6, 0xf8fafc, 1);
      g.lineBetween(backX, goalTopPx, frontX, goalTopPx);
      g.lineBetween(backX, goalTopPx, backX, groundPx);

      g.fillStyle(0xffffff, 1);
      g.fillCircle(frontX, goalTopPx, postRadiusPx + 2);
      g.lineStyle(2, 0x94a3b8, 1);
      g.strokeCircle(frontX, goalTopPx, postRadiusPx + 2);
    };

    drawGoal(leftPostPx, leftBackPx);
    drawGoal(rightPostPx, rightBackPx);
  }

  private createBallVisual(): void {
    const r = BALL_RADIUS * PIXELS_PER_METER; // ~24.8px
    this.ballShadow = this.add
      .ellipse(BALL_SPAWN_X * PIXELS_PER_METER, GROUND_Y * PIXELS_PER_METER + 4, r * 2, r * 0.6, 0x000000, 0.3)
      .setDepth(5);

    this.ballContainer = this.add
      .container(BALL_SPAWN_X * PIXELS_PER_METER, BALL_SPAWN_Y * PIXELS_PER_METER)
      .setDepth(10);

    const ballG = this.add.graphics();
    ballG.fillStyle(0xf8fafc, 1);
    ballG.fillCircle(0, 0, r);
    ballG.lineStyle(2.5, 0x0f172a, 1);
    ballG.strokeCircle(0, 0, r);

    // Classic soccer pentagon patches so rotation is clearly visible
    ballG.fillStyle(0x1e293b, 1);
    ballG.fillCircle(0, 0, r * 0.34);
    for (let i = 0; i < 5; i++) {
      const a = (i * Math.PI * 2) / 5 - Math.PI / 2;
      const px = Math.cos(a) * (r * 0.78);
      const py = Math.sin(a) * (r * 0.78);
      ballG.fillCircle(px, py, r * 0.22);
    }

    this.ballContainer.add(ballG);
  }

  private createPlayerVisual(slot: PlayerSlot, nickname: string): PlayerVisual {
    const isBlue = slot === 0;
    const kitPrimary = isBlue ? 0x2563eb : 0xdc2626;
    const kitAccent = isBlue ? 0x93c5fd : 0xfca5a5;
    const skinColor = isBlue ? 0xfcd5b5 : 0xf5c69c;
    const hairColor = isBlue ? 0x1e293b : 0x78350f;

    const shadow = this.add
      .ellipse(0, GROUND_Y * PIXELS_PER_METER + 4, 58, 16, 0x000000, 0.32)
      .setDepth(5);

    const container = this.add.container(0, 0).setDepth(9);

    // Kicking boot
    const boot = this.add.container(0, 32);
    const bootG = this.add.graphics();
    bootG.fillStyle(0x111827, 1);
    bootG.fillRoundedRect(-10, -6, 26, 14, 6);
    bootG.fillStyle(kitAccent, 1);
    bootG.fillRect(-6, -6, 10, 4);
    boot.add(bootG);

    // Torso / jersey
    const torso = this.add.graphics();
    torso.fillStyle(kitPrimary, 1);
    torso.fillRoundedRect(-18, 6, 36, 30, 8);
    torso.lineStyle(2, 0x0f172a, 0.9);
    torso.strokeRoundedRect(-18, 6, 36, 30, 8);
    // Jersey stripe
    torso.fillStyle(kitAccent, 1);
    torso.fillRect(-5, 8, 10, 26);

    // Big cartoon head
    const headGroup = this.add.container(0, -16);
    const headG = this.add.graphics();
    const headR = PLAYER_RADIUS * PIXELS_PER_METER * 0.92; // ~33.8px
    headG.fillStyle(skinColor, 1);
    headG.fillCircle(0, 0, headR);
    headG.lineStyle(2.5, 0x0f172a, 1);
    headG.strokeCircle(0, 0, headR);

    // Sweatband / hair cap
    headG.fillStyle(hairColor, 1);
    headG.slice(0, -4, headR, Phaser.Math.DegToRad(195), Phaser.Math.DegToRad(345), false);
    headG.fillPath();

    headG.fillStyle(kitPrimary, 1);
    headG.fillRoundedRect(-headR + 3, -headR * 0.42, (headR - 3) * 2, 9, 4);

    // Eyes
    const eyeWhiteL = this.add.circle(4, -2, 6.5, 0xffffff).setStrokeStyle(1.5, 0x0f172a);
    const eyeWhiteR = this.add.circle(17, -2, 6.5, 0xffffff).setStrokeStyle(1.5, 0x0f172a);
    const eyeLeft = this.add.circle(6, -2, 3, 0x0f172a);
    const eyeRight = this.add.circle(19, -2, 3, 0x0f172a);

    // Smile / determination mouth
    const mouth = this.add.graphics();
    mouth.lineStyle(2.5, 0x0f172a, 1);
    mouth.lineBetween(4, 14, 18, 13);

    headGroup.add([headG, eyeWhiteL, eyeWhiteR, eyeLeft, eyeRight, mouth]);

    const label = this.add
      .text(0, -PLAYER_HALF_HEIGHT * PIXELS_PER_METER - 20, nickname, {
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '14px',
        fontStyle: 'bold',
        color: '#f8fafc',
        backgroundColor: 'rgba(15, 23, 42, 0.72)',
        padding: { x: 6, y: 2 },
      })
      .setOrigin(0.5, 1);

    container.add([torso, boot, headGroup, label]);

    return {
      container,
      headGroup,
      boot,
      shadow,
      label,
      eyeLeft,
      eyeRight,
    };
  }

  private applyPlayerVisual(
    slot: PlayerSlot,
    worldX: number,
    worldY: number,
    vx: number,
    facing: -1 | 1,
    kickAnimMs: number,
    ballPx: number,
    ballPy: number
  ): void {
    const visual = this.playerVisuals[slot];
    const px = worldX * PIXELS_PER_METER;
    const py = worldY * PIXELS_PER_METER;

    visual.container.setPosition(px, py);
    // Subtle sprint lean toward movement velocity
    visual.container.setRotation(Math.max(-0.11, Math.min(0.11, vx * 0.015)));
    visual.headGroup.setScale(facing, 1);

    // Track ball with pupils relative to facing head space
    const dx = (ballPx - px) * facing;
    const dy = ballPy - (py - 16);
    const angle = Math.atan2(dy, dx);
    const pupilOffsetX = Math.cos(angle) * 2.1;
    const pupilOffsetY = Math.sin(angle) * 2.1;
    visual.eyeLeft.setPosition(4 + pupilOffsetX, -2 + pupilOffsetY);
    visual.eyeRight.setPosition(17 + pupilOffsetX, -2 + pupilOffsetY);

    // Kick animation arc
    const kickProgress = kickAnimMs > 0 ? Math.sin((kickAnimMs / 180) * Math.PI) : 0;
    visual.boot.setScale(facing, 1);
    visual.boot.setPosition(facing * (6 + kickProgress * 22), 34 - kickProgress * 14);
    visual.boot.setRotation(facing * (-kickProgress * 0.65));

    // Ground shadow scales with height
    const groundPx = GROUND_Y * PIXELS_PER_METER;
    const heightAboveGround = Math.max(0, groundPx - (py + PLAYER_HALF_HEIGHT * PIXELS_PER_METER));
    const scale = Math.max(0.4, 1 - heightAboveGround / 360);
    visual.shadow.setPosition(px, groundPx + 4);
    visual.shadow.setScale(scale, scale * 0.45);
    visual.shadow.setAlpha(0.32 * scale);
  }

  private checkDustTrigger(slot: PlayerSlot, worldX: number, grounded: boolean): void {
    const wasGrounded = this.prevGrounded[slot];
    if (wasGrounded !== grounded) {
      this.prevGrounded[slot] = grounded;
      const px = worldX * PIXELS_PER_METER;
      const groundPx = GROUND_Y * PIXELS_PER_METER;
      for (let i = 0; i < 4; i++) {
        this.dustParticles.push({
          x: px + (Math.random() - 0.5) * 24,
          y: groundPx - 2,
          vx: (Math.random() - 0.5) * 90,
          vy: -18 - Math.random() * 40,
          alpha: 0.55,
          r: 3 + Math.random() * 3,
        });
      }
      if (this.dustParticles.length > 28) {
        this.dustParticles.splice(0, this.dustParticles.length - 28);
      }
    }
  }

  private updateBallTrail(bx: number, by: number, speedMps: number, dtSeconds: number): void {
    if (speedMps > 10.5 && this.currentPhase === 'PLAYING') {
      this.ballTrail.push({ x: bx, y: by, alpha: Math.min(0.45, (speedMps - 9) * 0.03) });
      if (this.ballTrail.length > 8) {
        this.ballTrail.shift();
      }
    }
    if (this.ballTrail.length === 0) {
      if (!this.prevTrailEmpty) {
        this.ballTrailG.clear();
        this.prevTrailEmpty = true;
      }
      return;
    }
    this.prevTrailEmpty = false;
    this.ballTrailG.clear();
    for (let i = this.ballTrail.length - 1; i >= 0; i--) {
      const node = this.ballTrail[i];
      node.alpha -= dtSeconds * 2.2;
      if (node.alpha <= 0) {
        this.ballTrail.splice(i, 1);
      } else {
        const radius = BALL_RADIUS * PIXELS_PER_METER * (0.45 + 0.4 * (i / Math.max(1, this.ballTrail.length)));
        this.ballTrailG.fillStyle(0xfef08a, node.alpha);
        this.ballTrailG.fillCircle(node.x, node.y, radius);
      }
    }
  }

  private updateDustParticles(dtSeconds: number): void {
    if (this.dustParticles.length === 0) {
      if (!this.prevDustEmpty) {
        this.dustG.clear();
        this.prevDustEmpty = true;
      }
      return;
    }
    this.prevDustEmpty = false;
    this.dustG.clear();
    for (let i = this.dustParticles.length - 1; i >= 0; i--) {
      const p = this.dustParticles[i];
      p.x += p.vx * dtSeconds;
      p.y += p.vy * dtSeconds;
      p.alpha -= dtSeconds * 1.8;
      if (p.alpha <= 0) {
        this.dustParticles.splice(i, 1);
      } else {
        this.dustG.fillStyle(0xd1fae5, p.alpha);
        this.dustG.fillCircle(p.x, p.y, p.r);
      }
    }
  }

  private spawnGoalBurst(scoringSlot: PlayerSlot): void {
    const goalX = (scoringSlot === 0 ? PITCH_RIGHT_X : PITCH_LEFT_X) * PIXELS_PER_METER;
    const goalY = (GOAL_TOP_Y + 1.2) * PIXELS_PER_METER;
    const color = scoringSlot === 0 ? 0x60a5fa : 0xf87171;

    for (const p of this.goalParticles) {
      p.destroy();
    }
    this.goalParticles = [];

    for (let i = 0; i < 18; i++) {
      const particle = this.add.circle(goalX, goalY, Phaser.Math.Between(4, 9), color, 1).setDepth(20);
      this.goalParticles.push(particle);
      const angle = Phaser.Math.FloatBetween(0, Math.PI * 2);
      const speed = Phaser.Math.Between(80, 260);
      this.tweens.add({
        targets: particle,
        x: goalX + Math.cos(angle) * speed,
        y: goalY + Math.sin(angle) * speed,
        alpha: 0,
        scale: 0.2,
        duration: 650,
        ease: 'Cubic.easeOut',
        onComplete: () => particle.destroy(),
      });
    }
  }
}
