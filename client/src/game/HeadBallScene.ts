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
  RIGHT_ARENA_WALL_X,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  classifyNetworkProfile,
  ensureRapierInitialized,
  type MatchPhase,
  type MoveDirection,
  type NetworkQualityProfile,
  type NetworkTransportMode,
  type PlayerMeta,
  type PlayerSlot,
  type PongMessage,
  type RedundantInputAction,
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import type { GameTransport } from '../network/TransportAdapter.js';
import { ClockSync } from './ClockSync.js';
import { RollbackPredictor } from './RollbackPredictor.js';
import { SnapshotBuffer, getRemoteSlot } from './SnapshotBuffer.js';
import type { SoundSynthesizer } from './SoundSynthesizer.js';

export interface DebugMetrics {
  fps: number;
  targetFps: number | null;
  transportMode: NetworkTransportMode;
  networkProfile: NetworkQualityProfile;
  networkProfileLabel: string;
  tickRateHz: number;
  snapshotRateHz: number;
  rttMs: number;
  minRttMs: number;
  jitterMs: number;
  clockOffsetMs: number;
  offsetConfidence: number;
  interpDelayMs: number;
  serverTick: number;
  snapshotAgeMs: number;
  underrunCount: number;
  missingIntervals: number;
  extrapolationMs: number;
  reconciliationError: number;
  ballCorrectionDistance: number;
  replayDepth: number;
  tickDurationMs: number;
  loopLatenessMs: number;
  simDebtMs: number;
  stepsPerIteration: number;
  overloadCount: number;
  droppedTicks: number;
  inputAgeMs: number;
  inputQueueDepth: number;
  kickAccepted: number;
  kickRejected: number;
  kickPostTouchInvalidated: number;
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
  bodyGroup: Phaser.GameObjects.Container;
  headGroup: Phaser.GameObjects.Container;
  leftArm: Phaser.GameObjects.Container;
  rightArm: Phaser.GameObjects.Container;
  backLeg: Phaser.GameObjects.Container;
  boot: Phaser.GameObjects.Container;
  shadow: Phaser.GameObjects.Ellipse;
  label: Phaser.GameObjects.Text;
  eyeLeft: Phaser.GameObjects.Arc;
  eyeRight: Phaser.GameObjects.Arc;
  stridePhase: number;
}

interface CelebrationSpec {
  id:
    | 'SKY_POINT'
    | 'SHIRT_HOLD'
    | 'KNEE_SLIDE'
    | 'EAR_CUP'
    | 'IRON_MAN'
    | 'CHEST_THUMP'
    | 'GOAT_CROWN'
    | 'SIUUU'
    | 'CALMA'
    | 'COLD_NAP'
    | 'SITTING_ADBOARD'
    | 'CHEST_STAND'
    | 'TELESCOPE_SALUTE'
    | 'CR7_SHUSH';
  callout: string;
}

const MESSI_CELEBRATIONS: readonly CelebrationSpec[] = [
  { id: 'SKY_POINT', callout: '☝️ SKY POINT!' },
  { id: 'EAR_CUP', callout: '👂 TOPO GIGIO!' },
  { id: 'SHIRT_HOLD', callout: '👕 #10 SHIRT HOLD!' },
  { id: 'IRON_MAN', callout: '🦾 IRON MAN BLAST!' },
  { id: 'KNEE_SLIDE', callout: '🔥 VAMOS SLIDE!' },
  { id: 'CHEST_THUMP', callout: '💙 VAMOS HEARTBEAT!' },
  { id: 'GOAT_CROWN', callout: '👑 G.O.A.T. CROWN!' },
];

const RONALDO_CELEBRATIONS: readonly CelebrationSpec[] = [
  { id: 'SIUUU', callout: '⚡ SIUUU!' },
  { id: 'CALMA', callout: '✋ CALMA, CALMA!' },
  { id: 'SITTING_ADBOARD', callout: '🪑 KING ON THE BOARD!' },
  { id: 'CHEST_STAND', callout: '😤 EU ESTOU AQUI!' },
  { id: 'TELESCOPE_SALUTE', callout: '🫡 COMMANDER SALUTE!' },
  { id: 'CR7_SHUSH', callout: '🤫 SHUSH THE CROWD!' },
  { id: 'COLD_NAP', callout: '😴 COLD NAP + FLEX!' },
];

const LOGICAL_WIDTH = WORLD_WIDTH * PIXELS_PER_METER; // 1280
const LOGICAL_HEIGHT = WORLD_HEIGHT * PIXELS_PER_METER; // 720

export class HeadBallScene extends Phaser.Scene {
  private bridge?: SceneBridge;
  private pendingMeta: { slot: PlayerSlot; playersMeta: PlayerMeta[] } | null = null;
  private predictor = new RollbackPredictor(0);
  private snapshotBuffer = new SnapshotBuffer();
  private clockSync = new ClockSync();
  private lastLocalKickPerfMs = -1000;
  private lastLocalJumpPerfMs = -1000;
  private lastRenderAlpha = 1;
  private nextActionId = 0;
  private prevStepJump = false;
  private prevStepKick = false;
  private recentDiscreteActions: Array<{ action: RedundantInputAction; remainingSends: number }> = [];
  private snapshotReceivedCount = 0;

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
  private pendingReconcileSnapshot: WorldSnapshot | null = null;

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
  private latchedMoveTap: MoveDirection = 0;
  private latchedJumpTap = false;
  private latchedKickTap = false;
  private touchState: TouchControlState = { left: false, right: false, jump: false, kick: false };

  // Visual objects
  private playerVisuals!: [PlayerVisual, PlayerVisual];
  private ballContainer!: Phaser.GameObjects.Container;
  private ballShadow!: Phaser.GameObjects.Ellipse;
  private goalParticles: Phaser.GameObjects.Arc[] = [];
  private kickFlashCircle!: Phaser.GameObjects.Arc;
  private celebrationFxG!: Phaser.GameObjects.Graphics;
  private celebrationJersey!: Phaser.GameObjects.Container;
  private celebrationBanner!: Phaser.GameObjects.Text;
  private celebrationSlot: PlayerSlot | null = null;
  private activeCelebration: CelebrationSpec | null = null;
  private celebrationCounters: [number, number] = [0, 0];
  private celebrationStartMs = 0;
  private celebrationEndMs = 0;
  private pendingEvents: Array<{ event: ServerEvent; queuedAtPerfMs: number }> = [];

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
    this.pendingReconcileSnapshot = null;
    this.pendingEvents = [];
    this.lastLocalKickPerfMs = -1000;
    this.lastLocalJumpPerfMs = -1000;
    this.prevStepJump = false;
    this.prevStepKick = false;
    this.recentDiscreteActions = [];
    this.snapshotReceivedCount = 0;
    void ensureRapierInitialized().then(() => {
      if (this.scene && this.scene.key) {
        this.predictor.initPhysics();
      }
    });
  }

  setTickRateHz(hz: number): void {
    if (!Number.isFinite(hz) || hz <= 0) return;
    this.tickRateHz = Math.round(hz);
    this.fixedStepMs = 1000 / this.tickRateHz;
    this.predictor.setTickRateHz(this.tickRateHz);
    this.clockSync.setTickRateHz(this.tickRateHz);
    this.snapshotBuffer.setTickRateHz(this.tickRateHz);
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

    this.celebrationFxG = this.add.graphics().setDepth(14);
    this.celebrationJersey = this.createMessiJerseyProp();
    this.celebrationBanner = this.add
      .text(0, 0, '', {
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '18px',
        fontStyle: 'bold',
        color: '#fef08a',
        backgroundColor: 'rgba(15, 23, 42, 0.9)',
        stroke: '#0f172a',
        strokeThickness: 4,
        padding: { x: 10, y: 4 },
      })
      .setOrigin(0.5)
      .setDepth(22)
      .setVisible(false);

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
    const baseTargetTick = this.clockSync.estimateArrivalTick(nowPerf);

    // Coalesce reconciliation to once per rendered frame to avoid burst Rapier WASM spikes
    if (canControl && this.pendingReconcileSnapshot) {
      const snapToReconcile = this.pendingReconcileSnapshot;
      this.pendingReconcileSnapshot = null;
      this.predictor.reconcile(snapToReconcile, false, this.lastRenderAlpha);
    }

    // Fixed-step simulation input & full-world rollback prediction loop
    this.inputAccumulatorMs += clampedDelta;
    let steps = 0;
    let triggeredLocalKick = false;
    let triggeredLocalJump = false;
    while (this.inputAccumulatorMs >= this.fixedStepMs && steps < 8) {
      this.inputAccumulatorMs -= this.fixedStepMs;
      const targetTick = baseTargetTick !== undefined ? baseTargetTick + steps : undefined;
      steps += 1;

      const move = this.computeMoveDirection();
      const jump = this.isJumpActive();
      const kick = this.isKickActive();

      this.latchedMoveTap = 0;
      this.latchedJumpTap = false;
      this.latchedKickTap = false;

      if (canControl && this.bridge) {
        const kickEdge = kick && !this.prevStepKick;
        const jumpEdge = jump && !this.prevStepJump;
        this.prevStepJump = jump;
        this.prevStepKick = kick;

        const stepOut = this.predictor.stepLocalInput(
          { move, jump, kick },
          nowPerf,
          true,
          targetTick
        );
        if (stepOut.message) {
          let jumpActionId: number | undefined;
          let kickActionId: number | undefined;

          if (kickEdge) {
            this.nextActionId += 1;
            kickActionId = this.nextActionId;
            const viewTick = stepOut.message.viewTick;
            this.bridge.transport.sendAction({
              actionId: kickActionId,
              type: 'KICK',
              clientTime: Math.round(nowPerf),
              ...(viewTick !== undefined ? { viewTick } : {}),
            });
            this.recentDiscreteActions.push({
              action: {
                actionId: kickActionId,
                type: 'KICK',
                ...(viewTick !== undefined ? { viewTick } : {}),
              },
              remainingSends: 3,
            });
          }
          if (jumpEdge) {
            this.nextActionId += 1;
            jumpActionId = this.nextActionId;
            this.bridge.transport.sendAction({
              actionId: jumpActionId,
              type: 'JUMP_PRESS',
              clientTime: Math.round(nowPerf),
            });
            this.recentDiscreteActions.push({
              action: { actionId: jumpActionId, type: 'JUMP_PRESS' },
              remainingSends: 3,
            });
          }

          if (this.recentDiscreteActions.length > 3) {
            this.recentDiscreteActions = this.recentDiscreteActions.slice(-3);
          }

          const redundantActions =
            this.recentDiscreteActions.length > 0
              ? this.recentDiscreteActions.map((item) => item.action)
              : undefined;

          // Send continuous state + recent discrete actions so up to 2 consecutive dropped or
          // out-of-order UDP packets still execute every kick/jump reliably at 0 extra latency.
          this.bridge.transport.sendInput({
            ...stepOut.message,
            ...(jumpActionId !== undefined ? { jumpActionId } : {}),
            ...(kickActionId !== undefined ? { kickActionId } : {}),
            ...(redundantActions ? { recentActions: redundantActions } : {}),
          });

          if (this.recentDiscreteActions.length > 0) {
            this.recentDiscreteActions = this.recentDiscreteActions
              .map((item) => ({ ...item, remainingSends: item.remainingSends - 1 }))
              .filter((item) => item.remainingSends > 0);
          }
        }
        if (stepOut.localKicked) triggeredLocalKick = true;
        if (stepOut.localJumped) triggeredLocalJump = true;
      } else {
        this.prevStepJump = false;
        this.prevStepKick = false;
        this.recentDiscreteActions = [];
      }
    }

    if (steps >= 8 && this.inputAccumulatorMs >= this.fixedStepMs) {
      this.inputAccumulatorMs = this.fixedStepMs * 0.99;
    }

    this.predictor.decayVisualErrors(dtSeconds);

    const renderAlpha = Math.max(0, Math.min(1, this.inputAccumulatorMs / this.fixedStepMs));
    this.lastRenderAlpha = renderAlpha;
    const useRollbackWorld = canControl && this.lastSnapshot !== null;
    const rollbackState = useRollbackWorld ? this.predictor.getRenderState(renderAlpha) : null;
    const sampled = this.snapshotBuffer.sample(nowPerf, dtSeconds);

    // Hybrid ball prediction: immediate client response + authoritative server reconciliation
    const ball = rollbackState ? rollbackState.ball : sampled.ball;
    const bx = ball.x * PIXELS_PER_METER;
    const by = ball.y * PIXELS_PER_METER;
    this.ballContainer.setPosition(bx, by);
    this.ballContainer.setRotation(ball.angle);

    if (triggeredLocalKick && this.bridge) {
      this.lastLocalKickPerfMs = nowPerf;
      this.bridge.sound.playKick();
      this.triggerKickFlash(bx, by);
    }
    if (triggeredLocalJump && this.bridge) {
      this.lastLocalJumpPerfMs = nowPerf;
      this.bridge.sound.playJump();
    }

    // Dispatch buffered gameplay events once interpolated visuals reach their tick
    if (!useRollbackWorld) {
      this.flushPendingEvents(sampled.renderTick, nowPerf);
    }

    // Local player uses immediate prediction; remote player uses buffered snapshot interpolation (Section 4.2)
    if (rollbackState) {
      const localState = rollbackState.local;
      this.checkDustTrigger(this.localSlot, localState.x, localState.grounded);
      this.applyPlayerVisual(
        this.localSlot,
        localState.x,
        localState.y,
        localState.vx,
        localState.grounded,
        localState.facing,
        localState.kickAnimMs,
        bx,
        by,
        dtSeconds
      );

      const remoteSnap = sampled.players[remoteSlot];
      const remoteSource = remoteSnap ?? rollbackState.remote;
      this.checkDustTrigger(remoteSlot, remoteSource.x, remoteSource.grounded);
      this.applyPlayerVisual(
        remoteSlot,
        remoteSource.x,
        remoteSource.y,
        remoteSource.vx,
        remoteSource.grounded,
        remoteSource.facing,
        remoteSource.kickAnimMs,
        bx,
        by,
        dtSeconds
      );
    } else {
      const localSnap = sampled.players[this.localSlot];
      if (localSnap) {
        this.checkDustTrigger(this.localSlot, localSnap.x, localSnap.grounded);
        this.applyPlayerVisual(
          this.localSlot,
          localSnap.x,
          localSnap.y,
          localSnap.vx,
          localSnap.grounded,
          localSnap.facing,
          localSnap.kickAnimMs,
          bx,
          by,
          dtSeconds
        );
      }

      const remoteSnap = sampled.players[remoteSlot];
      if (remoteSnap) {
        this.checkDustTrigger(remoteSlot, remoteSnap.x, remoteSnap.grounded);
        this.applyPlayerVisual(
          remoteSlot,
          remoteSnap.x,
          remoteSnap.y,
          remoteSnap.vx,
          remoteSnap.grounded,
          remoteSnap.facing,
          remoteSnap.kickAnimMs,
          bx,
          by,
          dtSeconds
        );
      }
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
      const snapTel = this.snapshotBuffer.getTelemetry();
      const totalSnapExpected = this.snapshotReceivedCount + snapTel.missingIntervals;
      const packetLossPct =
        totalSnapExpected > 0 ? (snapTel.missingIntervals / totalSnapExpected) * 100 : 0;
      const assessment = classifyNetworkProfile({
        rttMs: this.currentRttMs,
        jitterMs: this.clockSync.getJitterMs(),
        packetLossPct,
        underruns: snapTel.underrunCount,
      });
      this.snapshotBuffer.setExtrapCeilingMs(assessment.conservativeExtrapCeilingMs);

      const simTel = this.lastSnapshot?.simTelemetry;
      this.bridge.onDebugMetrics({
        fps:
          this.targetFps !== null
            ? this.measuredRenderFps
            : Math.round(this.game.loop.actualFps || 60),
        targetFps: this.targetFps,
        transportMode: this.bridge.transport.getTransportMode(),
        networkProfile: assessment.profile,
        networkProfileLabel: assessment.label,
        tickRateHz: this.tickRateHz,
        snapshotRateHz: this.snapshotRateHz,
        rttMs: this.currentRttMs,
        minRttMs: this.clockSync.getMinRttMs(),
        jitterMs: this.clockSync.getJitterMs(),
        clockOffsetMs: this.clockSync.getClockOffsetMs(),
        offsetConfidence: this.clockSync.getOffsetConfidence(),
        interpDelayMs: snapTel.effectiveDelayMs,
        serverTick: this.lastSnapshot?.tick ?? 0,
        snapshotAgeMs: this.snapshotBuffer.getSnapshotAgeMs(nowPerf),
        underrunCount: snapTel.underrunCount,
        missingIntervals: snapTel.missingIntervals,
        extrapolationMs: snapTel.extrapolationMs,
        reconciliationError: Number(this.predictor.getReconciliationError().toFixed(3)),
        ballCorrectionDistance: Number(this.predictor.getBallCorrectionDistance().toFixed(3)),
        replayDepth: this.predictor.getReplayDepth(),
        tickDurationMs: simTel?.tickDurationMs ?? this.lastSnapshot?.tickDurationMs ?? 0,
        loopLatenessMs: simTel?.loopLatenessMs ?? 0,
        simDebtMs: simTel?.debtMs ?? 0,
        stepsPerIteration: simTel?.stepsPerIteration ?? 0,
        overloadCount: simTel?.overloadCount ?? 0,
        droppedTicks: simTel?.droppedTicks ?? this.lastSnapshot?.droppedTicks ?? 0,
        inputAgeMs: simTel?.inputAgeMs ?? 0,
        inputQueueDepth: simTel?.inputQueueDepth ?? 0,
        kickAccepted: simTel?.kickAccepted ?? 0,
        kickRejected: simTel?.kickRejected ?? 0,
        kickPostTouchInvalidated: simTel?.kickPostTouchInvalidated ?? 0,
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
    this.snapshotReceivedCount += 1;

    this.lastSnapshot = snapshot;
    this.currentPhase = snapshot.phase;
    this.pausedForDisconnect = snapshot.pausedForDisconnect;
    this.clockSync.onSnapshotTick(snapshot.tick, nowPerf);
    this.snapshotBuffer.setNetworkStats(this.clockSync.getRttMs(), this.clockSync.getJitterMs());

    const phaseReset =
      (prevPhase !== 'PLAYING' && snapshot.phase === 'PLAYING') ||
      (prevPhase === 'GOAL_PAUSE' && snapshot.phase === 'PLAYING') ||
      (prevPaused && !snapshot.pausedForDisconnect);
    const largeSnapshotGap = prevTick > 0 && snapshot.tick - prevTick > 60;

    if (phaseReset || largeSnapshotGap) {
      this.snapshotBuffer.reset(snapshot, nowPerf);
    }

    if (phaseReset) {
      this.pendingEvents = [];
      this.celebrationSlot = null;
      this.activeCelebration = null;
      this.celebrationEndMs = 0;
      this.celebrationFxG?.clear();
      this.celebrationJersey?.setVisible(false);
      this.celebrationBanner?.setVisible(false);
    }

    const localPlayerSnap = snapshot.players[this.localSlot];
    if (localPlayerSnap) {
      if (snapshot.phase !== 'PLAYING' || phaseReset || largeSnapshotGap) {
        this.pendingReconcileSnapshot = null;
        this.predictor.reset(this.localSlot, snapshot);
      } else {
        this.pendingReconcileSnapshot = snapshot;
      }
    }
  }

  onServerEvent(event: ServerEvent): void {
    if (!this.bridge) return;
    const nowPerf = performance.now();

    // Avoid double-playing local kick/jump audio or flash already triggered by client prediction
    const localDedupWindowMs = Math.max(450, this.currentRttMs + 250);
    if (
      event.type === 'BALL_KICKED' &&
      event.slot === this.localSlot &&
      nowPerf - this.lastLocalKickPerfMs < localDedupWindowMs
    ) {
      this.bridge.sound.markEventHandled(event.id);
      return;
    }
    if (
      event.type === 'PLAYER_JUMPED' &&
      event.slot === this.localSlot &&
      nowPerf - this.lastLocalJumpPerfMs < localDedupWindowMs
    ) {
      this.bridge.sound.markEventHandled(event.id);
      return;
    }

    if (
      event.type === 'MATCH_STARTED' ||
      event.type === 'MATCH_ENDED' ||
      event.type === 'GOAL_SCORED' ||
      (this.currentPhase === 'PLAYING' && !this.pausedForDisconnect)
    ) {
      this.dispatchServerEvent(event);
      return;
    }

    const renderTick = this.snapshotBuffer.getRenderTick(nowPerf);
    if (renderTick === undefined || renderTick >= event.tick) {
      this.dispatchServerEvent(event);
    } else {
      this.pendingEvents.push({ event, queuedAtPerfMs: nowPerf });
      if (this.pendingEvents.length > 32) {
        const oldest = this.pendingEvents.shift();
        if (oldest) this.dispatchServerEvent(oldest.event);
      }
    }
  }

  private triggerKickFlash(bx: number, by: number): void {
    if (!this.kickFlashCircle) return;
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
  }

  private flushPendingEvents(renderTick: number, nowPerf: number): void {
    if (this.pendingEvents.length === 0) return;
    const remaining: Array<{ event: ServerEvent; queuedAtPerfMs: number }> = [];
    for (const item of this.pendingEvents) {
      if (
        item.event.tick <= renderTick ||
        nowPerf - item.queuedAtPerfMs >= 220 ||
        this.currentPhase === 'ENDED'
      ) {
        this.dispatchServerEvent(item.event);
      } else {
        remaining.push(item);
      }
    }
    this.pendingEvents = remaining;
  }

  private dispatchServerEvent(event: ServerEvent): void {
    if (!this.bridge) return;
    const isNew = this.bridge.sound.handleServerEvent(event);
    if (!isNew || !this.ballContainer || !this.kickFlashCircle) return;

    if (event.type === 'BALL_KICKED') {
      this.triggerKickFlash(this.ballContainer.x, this.ballContainer.y);
    } else if (event.type === 'GOAL_SCORED') {
      const nowPerf = performance.now();
      this.celebrationSlot = event.scoringSlot;
      const list = event.scoringSlot === 0 ? MESSI_CELEBRATIONS : RONALDO_CELEBRATIONS;
      const idx = this.celebrationCounters[event.scoringSlot] % list.length;
      this.celebrationCounters[event.scoringSlot] += 1;
      this.activeCelebration = list[idx];
      this.celebrationStartMs = nowPerf;
      this.celebrationEndMs = nowPerf + 1950;
      this.celebrationBanner
        .setText(this.activeCelebration.callout)
        .setColor(event.scoringSlot === 0 ? '#bae6fd' : '#fecaca')
        .setVisible(true)
        .setScale(0.6);
      this.tweens.add({
        targets: this.celebrationBanner,
        scale: 1,
        duration: 240,
        ease: 'Back.easeOut',
      });
      this.spawnGoalBurst(event.scoringSlot);
    }
  }

  onPong(pong: PongMessage): void {
    this.currentRttMs = this.clockSync.onPong(pong, performance.now());
    this.snapshotBuffer.setNetworkStats(this.clockSync.getRttMs(), this.clockSync.getJitterMs());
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
    if (next.left && !this.touchState.left && !next.right) {
      this.latchedMoveTap = -1;
    } else if (next.right && !this.touchState.right && !next.left) {
      this.latchedMoveTap = 1;
    }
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
    this.latchedMoveTap = 0;
    this.latchedJumpTap = false;
    this.latchedKickTap = false;
    this.touchState = { left: false, right: false, jump: false, kick: false };
    if (this.currentPhase === 'PLAYING' && this.bridge) {
      const stepOut = this.predictor.stepLocalInput(
        { move: 0, jump: false, kick: false },
        performance.now(),
        true
      );
      if (stepOut.message) {
        this.bridge.transport.sendInput(stepOut.message);
      }
    }
  }

  private getNickname(slot: PlayerSlot): string {
    const star = slot === 0 ? 'MESSI 10' : 'RONALDO 7';
    const found = this.bridge?.playersMeta.find((p) => p.slot === slot);
    const nick = found?.nickname?.trim();
    if (!nick || nick.toLowerCase() === 'messi' || nick.toLowerCase() === 'ronaldo') {
      return star;
    }
    return `${star} • ${nick}`;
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
    if (!left && !right && this.latchedMoveTap !== 0) {
      return this.latchedMoveTap;
    }
    return 0;
  }

  private isJumpActive(): boolean {
    return (
      this.latchedJumpTap ||
      this.keysDown.has('KeyW') ||
      this.keysDown.has('ArrowUp') ||
      this.touchState.jump
    );
  }

  private isKickActive(): boolean {
    return (
      this.latchedKickTap ||
      this.keysDown.has('Space') ||
      this.keysDown.has('KeyK') ||
      this.keysDown.has('KeyJ') ||
      this.touchState.kick
    );
  }

  private isFormElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
    if (target.tagName === 'INPUT') {
      const inputType = (target as HTMLInputElement).type.toLowerCase();
      return (
        inputType !== 'range' &&
        inputType !== 'checkbox' &&
        inputType !== 'radio' &&
        inputType !== 'button' &&
        inputType !== 'submit' &&
        inputType !== 'reset'
      );
    }
    return false;
  }

  private isGameControlCode(code: string): boolean {
    return (
      code === 'Space' ||
      code === 'KeyW' ||
      code === 'KeyA' ||
      code === 'KeyD' ||
      code === 'KeyK' ||
      code === 'KeyJ' ||
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight'
    );
  }

  private setupInputListeners(): void {
    this.boundKeyDown = (e: KeyboardEvent) => {
      if (this.isFormElement(e.target)) return;

      if (this.isGameControlCode(e.code)) {
        if (
          e.code === 'Space' ||
          e.code === 'ArrowUp' ||
          e.code === 'ArrowDown' ||
          e.code === 'ArrowLeft' ||
          e.code === 'ArrowRight'
        ) {
          e.preventDefault();
        }
        // Prevent focused HUD/debug controls from intercepting Space/Arrows during gameplay
        if (
          document.activeElement instanceof HTMLButtonElement ||
          document.activeElement instanceof HTMLSelectElement ||
          document.activeElement instanceof HTMLInputElement
        ) {
          document.activeElement.blur();
        }
      }

      if (!this.keysDown.has(e.code)) {
        if (e.code === 'KeyA' || e.code === 'ArrowLeft') {
          this.latchedMoveTap = -1;
        } else if (e.code === 'KeyD' || e.code === 'ArrowRight') {
          this.latchedMoveTap = 1;
        } else if (e.code === 'KeyW' || e.code === 'ArrowUp') {
          this.latchedJumpTap = true;
        } else if (e.code === 'Space' || e.code === 'KeyK' || e.code === 'KeyJ') {
          this.latchedKickTap = true;
        }
      }
      this.keysDown.add(e.code);
    };

    this.boundKeyUp = (e: KeyboardEvent) => {
      if (!this.isFormElement(e.target) && (e.code === 'Space' || e.code.startsWith('Arrow'))) {
        e.preventDefault();
      }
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
      this.predictor.destroy();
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

    // Advertising board strip behind pitch with M10 & CR7 logos
    g.fillStyle(0x0f172a, 1);
    g.fillRect(0, groundPx - 28, LOGICAL_WIDTH, 28);
    g.fillStyle(0x38bdf8, 0.75);
    g.fillRect(0, groundPx - 28, LOGICAL_WIDTH / 2, 3);
    g.fillStyle(0xef4444, 0.75);
    g.fillRect(LOGICAL_WIDTH / 2, groundPx - 28, LOGICAL_WIDTH / 2, 3);

    // M10 and CR7 logo medallions along pitch boards
    const drawBoardCrest = (cx: number, isMessi: boolean) => {
      g.fillStyle(isMessi ? 0x1d4ed8 : 0x991b1b, 1);
      g.fillRoundedRect(cx - 56, groundPx - 24, 112, 20, 5);
      g.lineStyle(1.5, 0xfde047, 0.9);
      g.strokeRoundedRect(cx - 56, groundPx - 24, 112, 20, 5);
      this.add
        .text(cx, groundPx - 14, isMessi ? '★ M10 MESSI ★' : '♛ CR7 RONALDO ♛', {
          fontFamily: 'system-ui, -apple-system, sans-serif',
          fontSize: '10px',
          fontStyle: 'bold',
          color: '#fef08a',
        })
        .setOrigin(0.5);
    };
    drawBoardCrest(240, true);
    drawBoardCrest(500, true);
    drawBoardCrest(780, false);
    drawBoardCrest(1040, false);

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
    const isMessi = slot === 0;
    const jerseyPrimary = isMessi ? 0xf8fafc : 0xdc2626; // White w/ sky-blue stripes vs Crimson Red
    const shortsColor = isMessi ? 0x0f172a : 0x7f1d1d;
    const sockColor = isMessi ? 0x0284c7 : 0x15803d;
    const skinColor = isMessi ? 0xf3c6a5 : 0xe5b28a;
    const hairColor = isMessi ? 0x3e2723 : 0x171717;
    const cleatTrim = isMessi ? 0x38bdf8 : 0xfacc15;

    const shadow = this.add
      .ellipse(0, GROUND_Y * PIXELS_PER_METER + 4, 60, 15, 0x000000, 0.34)
      .setDepth(5);

    const container = this.add.container(0, 0).setDepth(9);

    // Classic blocky LEGO articulated leg + molded rectangular foot
    const makeLegoLeg = (isBack: boolean) => {
      const leg = this.add.container(isBack ? -7 : 7, 29);
      const legG = this.add.graphics();
      const shadeAlpha = isBack ? 0.86 : 1;

      // Upper LEGO leg block (shorts)
      legG.fillStyle(shortsColor, shadeAlpha);
      legG.fillRoundedRect(-6, -2, 12, 9, 2);
      // Lower LEGO shin / sock block
      legG.fillStyle(sockColor, shadeAlpha);
      legG.fillRoundedRect(-5.5, 6, 11, 7, 1.5);
      // Blocky rectangular LEGO foot / cleat protruding forward
      legG.fillStyle(isBack ? 0x1e293b : 0x111827, 1);
      legG.fillRoundedRect(-6, 12, 17, 7.5, 2);
      // Turf stud trim + LEGO plastic edge
      legG.fillStyle(cleatTrim, shadeAlpha);
      legG.fillRect(-4, 12, 11, 2.5);
      legG.lineStyle(1.6, 0x0f172a, 0.95);
      legG.strokeRoundedRect(-6, -2, 12, 14, 2);
      legG.strokeRoundedRect(-6, 12, 17, 7.5, 2);
      leg.add(legG);
      return leg;
    };

    // Classic curved LEGO minifigure arm ending in an iconic C-claw hand
    const makeLegoArm = (isBack: boolean) => {
      const arm = this.add.container(isBack ? -14 : 14, 7);
      const armG = this.add.graphics();
      const shadeAlpha = isBack ? 0.86 : 1;

      // Sleeve cylinder
      armG.fillStyle(jerseyPrimary, shadeAlpha);
      armG.fillRoundedRect(-4, -1, 8, 9, 3);
      if (isMessi) {
        // Adidas 3 black shoulder stripes & black cuff from reference photo
        armG.fillStyle(0x0f172a, shadeAlpha);
        armG.fillRect(-3.5, 0, 7, 2);
        armG.fillRect(-3.5, 6, 7, 2);
      } else {
        // Emerald green Portugal cuff accent from reference photo
        armG.fillStyle(0x15803d, shadeAlpha);
        armG.fillRect(-4, 5.5, 8, 2.8);
      }
      armG.lineStyle(1.5, 0x0f172a, 0.9);
      armG.strokeRoundedRect(-4, -1, 8, 9, 3);

      // LEGO wrist/forearm cylinder
      armG.fillStyle(skinColor, shadeAlpha);
      armG.fillRoundedRect(-3.2, 7.5, 6.4, 7, 2.5);
      armG.lineStyle(1.4, 0x0f172a, 0.9);
      armG.strokeRoundedRect(-3.2, 7.5, 6.4, 7, 2.5);

      // Iconic LEGO C-shaped claw hand
      armG.lineStyle(3.4, skinColor, shadeAlpha);
      armG.beginPath();
      armG.arc(0.5, 17, 4.3, Phaser.Math.DegToRad(35), Phaser.Math.DegToRad(315), false);
      armG.strokePath();
      armG.lineStyle(1.2, 0x0f172a, 0.85);
      armG.beginPath();
      armG.arc(0.5, 17, 5.6, Phaser.Math.DegToRad(40), Phaser.Math.DegToRad(310), false);
      armG.strokePath();

      arm.add(armG);
      return arm;
    };

    const backLeg = makeLegoLeg(true);
    const boot = makeLegoLeg(false);
    const leftArm = makeLegoArm(true);
    const rightArm = makeLegoArm(false);

    // Classic LEGO Trapezoidal Torso + Waist Hip T-Block
    const bodyGroup = this.add.container(0, 0);
    const torso = this.add.graphics();
    const trapPts = [
      new Phaser.Geom.Point(-13, 2),
      new Phaser.Geom.Point(13, 2),
      new Phaser.Geom.Point(18, 27),
      new Phaser.Geom.Point(-18, 27),
    ];

    if (isMessi) {
      // Argentina home jersey: white base + 3 sky-blue vertical stripes + black crew neck + 10
      torso.fillStyle(0xf8fafc, 1);
      torso.fillPoints(trapPts, true);
      torso.fillStyle(0x38bdf8, 1);
      torso.fillRect(-13.5, 4, 5.5, 22);
      torso.fillRect(-2.75, 4, 5.5, 22);
      torso.fillRect(8, 4, 5.5, 22);
      // Black collar
      torso.fillStyle(0x0f172a, 1);
      torso.fillRect(-12, 2, 24, 3);
    } else {
      // Portugal home jersey: crimson red base + diagonal emerald green lower-right sash
      torso.fillStyle(0xdc2626, 1);
      torso.fillPoints(trapPts, true);
      torso.fillStyle(0x15803d, 1);
      torso.fillTriangle(-17, 26.5, 15, 7, 17.5, 26.5);
      // Dark crimson collar
      torso.fillStyle(0x7f1d1d, 1);
      torso.fillRect(-12, 2, 24, 3);
    }

    // Plastic highlight + dark minifigure torso border
    torso.fillStyle(0xffffff, 0.16);
    torso.fillTriangle(-12, 4, -8, 4, -12, 25);
    torso.lineStyle(2, 0x0f172a, 1);
    torso.strokePoints(trapPts, true);

    // Chest crest & brand detail matching reference image
    if (isMessi) {
      torso.fillStyle(0x0f172a, 1);
      torso.fillTriangle(-11, 11, -6, 11, -8.5, 8);
      torso.fillStyle(0xfde047, 1);
      torso.fillRoundedRect(6, 7, 6, 7, 2);
    } else {
      torso.fillStyle(0xfde047, 1);
      torso.fillTriangle(-11, 10, -5, 8, -9, 12);
      torso.fillStyle(0xf8fafc, 1);
      torso.fillRoundedRect(6, 7, 6.5, 7.5, 2);
      torso.lineStyle(1.2, 0x15803d, 1);
      torso.strokeRoundedRect(6, 7, 6.5, 7.5, 2);
    }

    // Center jersey number (bold black 10 on Messi, crisp gold 7 on Ronaldo)
    const chestNum = this.add
      .text(0, 18.5, isMessi ? '10' : '7', {
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '12px',
        fontStyle: 'bold',
        color: isMessi ? '#0f172a' : '#fef08a',
      })
      .setOrigin(0.5);

    // Classic LEGO Hip / Pelvis piece
    torso.fillStyle(shortsColor, 1);
    torso.fillRoundedRect(-17, 26.5, 34, 6.5, 2);
    torso.fillRect(-3.5, 29, 7, 5);
    torso.lineStyle(1.6, 0x0f172a, 1);
    torso.strokeRoundedRect(-17, 26.5, 34, 6.5, 2);

    bodyGroup.add([torso, chestNum]);

    // Iconic Cylindrical LEGO Minifigure Head + Top Stud + Molded Hairpiece
    // Width matches PLAYER_RADIUS * PIXELS_PER_METER (~36.8px half-width -> 31px visual + hair)
    const headGroup = this.add.container(0, -21);
    const headG = this.add.graphics();
    const headHalfW = 30;
    const headHalfH = 21;

    // Cylindrical LEGO neck post
    headG.fillStyle(skinColor, 1);
    headG.fillRect(-7.5, headHalfH - 1, 15, 6);
    headG.lineStyle(1.6, 0x0f172a, 1);
    headG.strokeRect(-7.5, headHalfH - 1, 15, 6);

    // Top LEGO minifigure stud knob
    headG.fillStyle(0xfde047, 0.96);
    headG.fillRoundedRect(-9, -headHalfH - 10, 18, 8, 2);
    headG.lineStyle(1.8, 0x0f172a, 1);
    headG.strokeRoundedRect(-9, -headHalfH - 10, 18, 8, 2);

    // Cylindrical LEGO head block
    headG.fillStyle(skinColor, 1);
    headG.fillRoundedRect(-headHalfW, -headHalfH, headHalfW * 2, headHalfH * 2, 10);
    headG.fillStyle(0xffffff, 0.22);
    headG.fillRoundedRect(-headHalfW + 4, -headHalfH + 4, 7, headHalfH * 2 - 8, 4);
    headG.lineStyle(2.4, 0x0f172a, 1);
    headG.strokeRoundedRect(-headHalfW, -headHalfH, headHalfW * 2, headHalfH * 2, 10);

    if (isMessi) {
      // Messi sculpted brown LEGO hairpiece
      headG.fillStyle(hairColor, 1);
      headG.fillRoundedRect(-headHalfW - 2, -headHalfH - 5, headHalfW * 2 + 4, 15, 6);
      headG.fillRoundedRect(-12, -headHalfH - 8, 28, 10, 5);
      headG.fillRect(-headHalfW - 1, -headHalfH + 4, 7, 13);
      headG.lineStyle(2, 0x0f172a, 1);
      headG.strokeRoundedRect(-headHalfW - 2, -headHalfH - 5, headHalfW * 2 + 4, 15, 6);

      // LEGO printed Messi trimmed beard + mustache
      headG.fillStyle(0x4e342e, 0.94);
      headG.fillRoundedRect(-headHalfW + 2, 7, headHalfW * 2 - 4, 14, 7);
      headG.fillStyle(skinColor, 1);
      headG.fillRoundedRect(-5, 9, 19, 8, 4);
      headG.fillStyle(0x4e342e, 0.96);
      headG.fillRoundedRect(-4, 7.5, 17, 3.2, 1.5);

      headG.lineStyle(2.4, hairColor, 1);
      headG.lineBetween(-7, -8, 1, -7.5);
      headG.lineBetween(9, -7.5, 17, -8);
    } else {
      // Ronaldo sculpted black LEGO hairpiece with razor side-part line
      headG.fillStyle(hairColor, 1);
      headG.fillRoundedRect(-headHalfW - 2, -headHalfH - 6, headHalfW * 2 + 4, 14, 6);
      headG.fillRoundedRect(-14, -headHalfH - 9, 32, 10, 4);
      headG.fillRect(-headHalfW - 1, -headHalfH + 4, 6, 11);
      headG.lineStyle(2, 0x0f172a, 1);
      headG.strokeRoundedRect(-headHalfW - 2, -headHalfH - 6, headHalfW * 2 + 4, 14, 6);

      // Side-part razor line
      headG.lineStyle(1.8, 0xd4d4d8, 0.85);
      headG.lineBetween(-15, -headHalfH - 1, 8, -headHalfH - 4);

      headG.lineStyle(2.6, hairColor, 1);
      headG.lineBetween(-7, -7.5, 2, -9);
      headG.lineBetween(9, -9, 18, -7.5);
    }

    // Classic LEGO printed glossy eyes with ball-tracking shine pupils
    const eyeWhiteL = this.add.circle(-1, -1.5, 5.2, 0x0f172a);
    const eyeWhiteR = this.add.circle(13, -1.5, 5.2, 0x0f172a);
    const eyeLeft = this.add.circle(0.5, -2.5, 2.2, 0xffffff);
    const eyeRight = this.add.circle(14.5, -2.5, 2.2, 0xffffff);

    const mouth = this.add.graphics();
    mouth.lineStyle(2.1, 0x0f172a, 1);
    mouth.lineBetween(1, 13, 10, 12.2);

    headGroup.add([headG, eyeWhiteL, eyeWhiteR, eyeLeft, eyeRight, mouth]);

    const label = this.add
      .text(0, -PLAYER_HALF_HEIGHT * PIXELS_PER_METER - 28, nickname, {
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '13px',
        fontStyle: 'bold',
        color: isMessi ? '#bae6fd' : '#fecaca',
        backgroundColor: 'rgba(15, 23, 42, 0.78)',
        padding: { x: 6, y: 2 },
      })
      .setOrigin(0.5, 1);

    container.add([leftArm, backLeg, bodyGroup, boot, rightArm, headGroup, label]);

    return {
      container,
      bodyGroup,
      headGroup,
      leftArm,
      rightArm,
      backLeg,
      boot,
      shadow,
      label,
      eyeLeft,
      eyeRight,
      stridePhase: 0,
    };
  }

  private applyPlayerVisual(
    slot: PlayerSlot,
    worldX: number,
    worldY: number,
    vx: number,
    grounded: boolean,
    facing: -1 | 1,
    kickAnimMs: number,
    ballPx: number,
    ballPy: number,
    dtSeconds: number
  ): void {
    const visual = this.playerVisuals[slot];
    const px = worldX * PIXELS_PER_METER;
    let py = worldY * PIXELS_PER_METER;

    const nowPerf = performance.now();
    const inGoalCelebration =
      this.celebrationSlot !== null &&
      nowPerf < this.celebrationEndMs &&
      this.currentPhase === 'GOAL_PAUSE';
    const isCelebrating = inGoalCelebration && this.celebrationSlot === slot;
    const isConceding = inGoalCelebration && this.celebrationSlot !== slot;

    if (isCelebrating && this.activeCelebration) {
      const elapsedSec = (nowPerf - this.celebrationStartMs) / 1000;
      this.applyCelebrationPose(slot, visual, px, py, facing, elapsedSec, this.activeCelebration.id);
    } else if (isConceding) {
      // Conceding player slumps shoulders & bows head while scorer celebrates
      const elapsedSec = (nowPerf - this.celebrationStartMs) / 1000;
      visual.container.setPosition(px, py + 3);
      visual.container.setRotation(facing * 0.08);
      visual.headGroup.setScale(facing, 1).setRotation(facing * (0.14 + Math.sin(elapsedSec * 4) * 0.03));
      visual.bodyGroup.setScale(facing, 1);
      visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 10).setRotation(facing * 0.15);
      visual.rightArm.setScale(facing, 1).setPosition(facing * 14, 10).setRotation(facing * 0.2);
      visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(0);
      visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(0);
    } else {
      if (this.celebrationSlot === slot) {
        this.celebrationFxG?.clear();
        this.celebrationJersey?.setVisible(false);
        this.celebrationBanner?.setVisible(false);
      }
      visual.container.setPosition(px, py);
      visual.container.setRotation(Math.max(-0.12, Math.min(0.12, vx * 0.018)));
      visual.headGroup.setScale(facing, 1).setRotation(0);
      visual.bodyGroup.setScale(facing, 1);

      // Natural running stride & arm swing
      const speed = Math.abs(vx);
      if (grounded && speed > 0.35) {
        visual.stridePhase += speed * dtSeconds * 3.1;
      } else {
        visual.stridePhase *= 0.82;
      }
      const stride = grounded && speed > 0.35 ? Math.sin(visual.stridePhase) : 0;
      const airTuck = grounded ? 0 : 0.35;

      visual.leftArm
        .setScale(facing, 1)
        .setPosition(facing * -14, 7)
        .setRotation(facing * (stride * 0.55 - airTuck));
      visual.rightArm
        .setScale(facing, 1)
        .setPosition(facing * 14, 7)
        .setRotation(facing * (-stride * 0.55 + airTuck));

      visual.backLeg
        .setScale(facing, 1)
        .setPosition(facing * (-7 - stride * 5), 29 - (grounded ? 0 : 4))
        .setRotation(facing * (-stride * 0.45 + airTuck));

      // Front kicking leg & kick follow-through
      const kickProgress = kickAnimMs > 0 ? Math.sin((kickAnimMs / 180) * Math.PI) : 0;
      visual.boot
        .setScale(facing, 1)
        .setPosition(
          facing * (7 + stride * 5 + kickProgress * 18),
          29 - (grounded ? 0 : 4) - kickProgress * 12
        )
        .setRotation(facing * (stride * 0.45 - airTuck - kickProgress * 0.85));
    }

    // Track ball with LEGO eye shine highlights relative to facing head space
    const dx = (ballPx - px) * facing;
    const dy = ballPy - (py - 21);
    const angle = Math.atan2(dy, dx);
    const pupilOffsetX = Math.cos(angle) * 1.9;
    const pupilOffsetY = Math.sin(angle) * 1.9;
    visual.eyeLeft.setPosition(-1 + pupilOffsetX, -1.5 + pupilOffsetY);
    visual.eyeRight.setPosition(13 + pupilOffsetX, -1.5 + pupilOffsetY);

    // Ground shadow scales with height
    const groundPx = GROUND_Y * PIXELS_PER_METER;
    const visualPx = visual.container.x;
    const visualPy = visual.container.y;
    const heightAboveGround = Math.max(0, groundPx - (visualPy + PLAYER_HALF_HEIGHT * PIXELS_PER_METER));
    const scale = Math.max(0.4, 1 - heightAboveGround / 360);
    visual.shadow.setPosition(visualPx, groundPx + 4);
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

  private createMessiJerseyProp(): Phaser.GameObjects.Container {
    const jersey = this.add.container(0, 0).setDepth(19).setVisible(false);
    const g = this.add.graphics();
    // Outstretched #10 Argentina kit held aloft
    g.fillStyle(0xf8fafc, 1);
    g.fillRoundedRect(-17, -14, 34, 30, 4);
    g.fillStyle(0x38bdf8, 1);
    g.fillRect(-13, -13, 6, 28);
    g.fillRect(-3, -13, 6, 28);
    g.fillRect(7, -13, 6, 28);
    // Sleeves
    g.fillStyle(0xf8fafc, 1);
    g.fillRoundedRect(-24, -14, 8, 12, 3);
    g.fillRoundedRect(16, -14, 8, 12, 3);
    g.lineStyle(2, 0x0f172a, 1);
    g.strokeRoundedRect(-17, -14, 34, 30, 4);
    const num = this.add
      .text(0, 3, '10', {
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontSize: '15px',
        fontStyle: 'bold',
        color: '#0f172a',
      })
      .setOrigin(0.5);
    jersey.add([g, num]);
    return jersey;
  }

  private applyCelebrationPose(
    _slot: PlayerSlot,
    visual: PlayerVisual,
    px: number,
    basePy: number,
    facing: -1 | 1,
    elapsedSec: number,
    id: CelebrationSpec['id']
  ): void {
    const groundPx = GROUND_Y * PIXELS_PER_METER;
    let py = basePy;
    this.celebrationFxG.clear();
    this.celebrationJersey.setVisible(false);

    const setBannerAt = (x: number, y: number) => {
      const clampedX = Math.max(120, Math.min(LOGICAL_WIDTH - 120, x));
      this.celebrationBanner.setPosition(clampedX, y - 94);
    };

    switch (id) {
      case 'SKY_POINT': {
        // Messi: Signature tribute pointing both arms skyward with radiant golden beam
        const hop = Math.abs(Math.sin(elapsedSec * 9.5)) * 18;
        py -= hop;
        visual.container.setPosition(px, py).setRotation(facing * -0.05);
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.18);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -11, 4).setRotation(facing * -2.85);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 11, 4).setRotation(facing * -2.95);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(0);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(0);

        const rayAlpha = 0.12 + Math.abs(Math.sin(elapsedSec * 7)) * 0.12;
        this.celebrationFxG.fillStyle(0xfef08a, rayAlpha);
        this.celebrationFxG.fillTriangle(px, py - 50, px - 72, py - 210, px + 72, py - 210);
        break;
      }
      case 'EAR_CUP': {
        // Messi: Iconic "Topo Gigio" cupping both hands behind ears with soundwave ripples
        const march = Math.sin(elapsedSec * 8) * 10;
        const step = Math.sin(elapsedSec * 12) * 0.28;
        const cx = Math.max(120, Math.min(LOGICAL_WIDTH - 120, px + march));
        py -= Math.abs(Math.sin(elapsedSec * 12)) * 5;
        visual.container.setPosition(cx, py).setRotation(facing * -0.04);
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.08);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -15, 2).setRotation(facing * -2.45);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 15, 2).setRotation(facing * 2.45);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(facing * step);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(facing * -step);

        for (let i = 0; i < 3; i++) {
          const r = 18 + i * 10 + ((elapsedSec * 36) % 10);
          const alpha = Math.max(0.15, 0.75 - i * 0.22);
          this.celebrationFxG.lineStyle(2.2, 0x38bdf8, alpha);
          this.celebrationFxG.beginPath();
          this.celebrationFxG.arc(cx - 26, py - 22, r, Phaser.Math.DegToRad(130), Phaser.Math.DegToRad(230), false);
          this.celebrationFxG.strokePath();
          this.celebrationFxG.beginPath();
          this.celebrationFxG.arc(cx + 26, py - 22, r, Phaser.Math.DegToRad(-50), Phaser.Math.DegToRad(50), false);
          this.celebrationFxG.strokePath();
        }
        setBannerAt(cx, py);
        return;
      }
      case 'SHIRT_HOLD': {
        // Messi: Iconic Bernabeu #10 jersey display toward the stands with camera flashes
        const pulse = Math.sin(elapsedSec * 7) * 3;
        py -= 6 + pulse;
        visual.container.setPosition(px, py).setRotation(facing * -0.06);
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.05);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -13, 6).setRotation(facing * -1.9);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 13, 6).setRotation(facing * 1.9);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(0);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(0);

        this.celebrationJersey
          .setVisible(true)
          .setPosition(px + facing * 12, py - 8 + pulse)
          .setRotation(Math.sin(elapsedSec * 6) * 0.05);

        if (Math.floor(elapsedSec * 10) % 2 === 0) {
          this.celebrationFxG.fillStyle(0xffffff, 0.7);
          this.celebrationFxG.fillCircle(px - 44, py - 52, 6);
          this.celebrationFxG.fillCircle(px + 48, py - 44, 5);
        }
        break;
      }
      case 'IRON_MAN': {
        // Messi: Signature Marvel superhero repulsor blast pose with glowing cyan energy beams
        const hover = 14 + Math.sin(elapsedSec * 8) * 5;
        py -= hover;
        visual.container.setPosition(px, py).setRotation(facing * 0.08);
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.08);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -12, 8).setRotation(facing * -1.35);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 14, 7).setRotation(facing * -1.55);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -8, 29).setRotation(facing * 0.25);
        visual.boot.setScale(facing, 1).setPosition(facing * 8, 29).setRotation(facing * -0.18);

        const beamLen = 58 + Math.sin(elapsedSec * 20) * 14;
        const handX = px + facing * 28;
        const handY = py + 8;
        this.celebrationFxG.fillStyle(0x38bdf8, 0.45);
        this.celebrationFxG.fillTriangle(handX, handY - 4, handX + facing * beamLen, handY - 18, handX + facing * beamLen, handY + 18);
        this.celebrationFxG.fillStyle(0xe0f2fe, 0.9);
        this.celebrationFxG.fillCircle(handX, handY, 7 + Math.sin(elapsedSec * 18) * 2);
        this.celebrationFxG.lineStyle(2.5, 0xfef08a, 0.8);
        this.celebrationFxG.strokeCircle(handX, handY, 12 + ((elapsedSec * 36) % 16));
        break;
      }
      case 'KNEE_SLIDE': {
        // Messi: Turf knee slide with double fist pump and blue-white sparks
        const slideOffset = Math.min(48, elapsedSec * 56) * facing;
        const slidePx = Math.max(120, Math.min(LOGICAL_WIDTH - 120, px + slideOffset));
        const pump = Math.sin(elapsedSec * 16) * 0.45;
        py += 11;
        visual.container.setPosition(slidePx, py).setRotation(facing * -0.2);
        visual.headGroup.setScale(facing, 1).setRotation(facing * 0.08);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 6).setRotation(facing * (-1.3 + pump));
        visual.rightArm.setScale(facing, 1).setPosition(facing * 14, 6).setRotation(facing * (1.3 - pump));
        visual.backLeg.setScale(facing, 1).setPosition(facing * -9, 27).setRotation(facing * 1.15);
        visual.boot.setScale(facing, 1).setPosition(facing * 5, 27).setRotation(facing * 1.05);

        for (let i = 0; i < 4; i++) {
          const sx = slidePx - facing * (14 + i * 11 + ((elapsedSec * 40) % 10));
          this.celebrationFxG.fillStyle(i % 2 === 0 ? 0x38bdf8 : 0xf8fafc, 0.8);
          this.celebrationFxG.fillCircle(sx, groundPx - 4 - i * 3, 4 - i * 0.5);
        }
        setBannerAt(slidePx, py);
        return;
      }
      case 'CHEST_THUMP': {
        // Messi: Passionate crest thump then crowd point with pulsing sky-blue heartbeat aura
        const thumpPhase = elapsedSec < 0.95;
        const beat = Math.abs(Math.sin(elapsedSec * 11));
        py -= thumpPhase ? beat * 6 : 12;
        visual.container.setPosition(px, py).setRotation(facing * (thumpPhase ? 0.04 : -0.06));
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.08);
        visual.bodyGroup.setScale(facing, 1);
        if (thumpPhase) {
          visual.leftArm.setScale(facing, 1).setPosition(facing * -12, 8).setRotation(facing * 0.95);
          visual.rightArm.setScale(facing, 1).setPosition(facing * 8, 8).setRotation(facing * (1.45 + beat * 0.4));
        } else {
          visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 6).setRotation(facing * -0.9);
          visual.rightArm.setScale(facing, 1).setPosition(facing * 14, 4).setRotation(facing * -2.25);
        }
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(0);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(0);

        const ringR = 14 + ((elapsedSec * 48) % 34);
        this.celebrationFxG.lineStyle(3, 0x38bdf8, 0.85 - (ringR - 14) / 42);
        this.celebrationFxG.strokeCircle(px, py + 12, ringR);
        this.celebrationFxG.lineStyle(2, 0xfef08a, 0.75);
        this.celebrationFxG.strokeCircle(px, py + 12, 10 + beat * 8);
        break;
      }
      case 'GOAT_CROWN': {
        // Messi: Adjusting the golden G.O.A.T. crown above head with orbiting stars
        const hop = Math.abs(Math.sin(elapsedSec * 5.5)) * 10;
        py -= hop;
        visual.container.setPosition(px, py).setRotation(0);
        visual.headGroup.setScale(facing, 1).setRotation(Math.sin(elapsedSec * 4) * 0.06);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 3).setRotation(facing * -2.55);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 14, 3).setRotation(facing * 2.55);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(0);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(0);

        const crownY = py - 58 + Math.sin(elapsedSec * 6) * 2.5;
        this.celebrationFxG.fillStyle(0xfacc15, 1);
        this.celebrationFxG.fillTriangle(px - 16, crownY + 8, px - 18, crownY - 7, px - 6, crownY + 2);
        this.celebrationFxG.fillTriangle(px - 8, crownY + 6, px, crownY - 12, px + 8, crownY + 6);
        this.celebrationFxG.fillTriangle(px + 6, crownY + 2, px + 18, crownY - 7, px + 16, crownY + 8);
        this.celebrationFxG.fillRoundedRect(px - 16, crownY + 5, 32, 6, 2);
        this.celebrationFxG.lineStyle(1.8, 0x0f172a, 1);
        this.celebrationFxG.strokeRoundedRect(px - 16, crownY + 5, 32, 6, 2);
        for (let i = 0; i < 3; i++) {
          const a = elapsedSec * 3.5 + (i * Math.PI * 2) / 3;
          this.celebrationFxG.fillStyle(0xfef08a, 0.9);
          this.celebrationFxG.fillCircle(px + Math.cos(a) * 32, crownY + Math.sin(a) * 10, 3.5);
        }
        break;
      }
      case 'SIUUU': {
        // Ronaldo: Iconic 360-degree leap-spin into explosive landing wide-arms SIUUU stance
        const leapArc = elapsedSec < 0.72 ? Math.sin((elapsedSec / 0.72) * Math.PI) * 38 : 0;
        const spinT = Math.min(1, Math.max(0, (elapsedSec - 0.1) / 0.52));
        const spinAngle = spinT > 0 && spinT < 1 ? spinT * Math.PI * 2 * facing : 0;
        py -= leapArc;
        visual.container.setPosition(px, py).setRotation(spinAngle);
        visual.headGroup.setScale(facing, 1).setRotation(0);
        visual.bodyGroup.setScale(facing, 1);
        const armOpen = elapsedSec > 0.68 ? 1.48 : 0.7;
        visual.leftArm.setScale(facing, 1).setPosition(facing * -15, 7).setRotation(facing * -armOpen);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 15, 7).setRotation(facing * armOpen);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -9, 29).setRotation(facing * 0.28);
        visual.boot.setScale(facing, 1).setPosition(facing * 9, 29).setRotation(facing * -0.28);

        if (elapsedSec >= 0.68 && elapsedSec < 1.55) {
          const ringT = (elapsedSec - 0.68) / 0.87;
          this.celebrationFxG.lineStyle(3.5, 0xfef08a, 1 - ringT);
          this.celebrationFxG.strokeEllipse(px, groundPx + 2, 48 + ringT * 120, 14 + ringT * 26);
          this.celebrationFxG.lineStyle(2.5, 0xef4444, (1 - ringT) * 0.9);
          this.celebrationFxG.strokeEllipse(px, groundPx + 2, 26 + ringT * 88, 10 + ringT * 18);
        }
        break;
      }
      case 'CALMA': {
        // Ronaldo: Signature "Calma, Calma" cool stride + rhythmic downward palm pats
        const swagger = Math.sin(elapsedSec * 6) * 14;
        const patY = Math.abs(Math.sin(elapsedSec * 12)) * 0.35;
        const cx = Math.max(120, Math.min(LOGICAL_WIDTH - 120, px + swagger));
        visual.container.setPosition(cx, py).setRotation(0);
        visual.headGroup.setScale(facing, 1).setRotation(Math.sin(elapsedSec * 6) * 0.08);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -15, 8).setRotation(facing * (-0.85 - patY));
        visual.rightArm.setScale(facing, 1).setPosition(facing * 15, 8).setRotation(facing * (0.85 + patY));
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(facing * 0.12);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(facing * -0.12);

        const rippleR = ((elapsedSec * 70) % 45) + 22;
        this.celebrationFxG.lineStyle(2, 0xfacc15, 0.55);
        this.celebrationFxG.strokeEllipse(cx, groundPx, rippleR * 1.4, 10);
        setBannerAt(cx, py);
        return;
      }
      case 'SITTING_ADBOARD': {
        // Ronaldo: Iconic seated "King on the ad-board" chin-rest pose with golden spotlight
        const sitY = py - 8;
        this.celebrationFxG.fillStyle(0xfef08a, 0.14);
        this.celebrationFxG.fillTriangle(px, sitY - 120, px - 68, groundPx, px + 68, groundPx);
        this.celebrationFxG.fillStyle(0x1e293b, 1);
        this.celebrationFxG.fillRoundedRect(px - 34, groundPx - 24, 68, 24, 5);
        this.celebrationFxG.lineStyle(2, 0xfacc15, 0.95);
        this.celebrationFxG.strokeRoundedRect(px - 34, groundPx - 24, 68, 24, 5);

        visual.container.setPosition(px, sitY).setRotation(facing * -0.04);
        visual.headGroup.setScale(facing, 1).setRotation(facing * 0.08 + Math.sin(elapsedSec * 4) * 0.04);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 9).setRotation(facing * 0.45);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 11, 5).setRotation(facing * -2.05);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -2, 27).setRotation(facing * -1.28);
        visual.boot.setScale(facing, 1).setPosition(facing * 10, 27).setRotation(facing * -1.15);
        break;
      }
      case 'CHEST_STAND': {
        // Ronaldo: "Eu Estou Aqui!" jump-plant stance pointing firmly down at the pitch
        const plantDrop = elapsedSec < 0.35 ? Math.sin((elapsedSec / 0.35) * Math.PI) * 24 : 0;
        py -= plantDrop;
        visual.container.setPosition(px, py).setRotation(0);
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.05);
        visual.bodyGroup.setScale(facing, 1);
        const pointBias = elapsedSec >= 0.35 ? 0.35 : 1.1;
        visual.leftArm.setScale(facing, 1).setPosition(facing * -15, 8).setRotation(facing * -pointBias);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 15, 8).setRotation(facing * pointBias);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -10, 29).setRotation(facing * 0.32);
        visual.boot.setScale(facing, 1).setPosition(facing * 10, 29).setRotation(facing * -0.32);

        if (elapsedSec >= 0.32) {
          const t = (elapsedSec - 0.32) % 0.8;
          this.celebrationFxG.lineStyle(3, 0xef4444, Math.max(0.15, 1 - t));
          this.celebrationFxG.strokeEllipse(px, groundPx + 2, 34 + t * 95, 12 + t * 20);
          this.celebrationFxG.lineStyle(2, 0xfef08a, Math.max(0.15, 0.9 - t));
          this.celebrationFxG.strokeCircle(px + facing * 16, py + 24, 6 + t * 18);
        }
        break;
      }
      case 'TELESCOPE_SALUTE': {
        // Ronaldo: Crisp "Commander" military salute while marching proudly
        const marchX = Math.max(120, Math.min(LOGICAL_WIDTH - 120, px + Math.sin(elapsedSec * 5) * 14));
        const legSwing = Math.sin(elapsedSec * 12) * 0.42;
        py -= Math.abs(Math.sin(elapsedSec * 12)) * 5;
        visual.container.setPosition(marchX, py).setRotation(facing * -0.05);
        visual.headGroup.setScale(facing, 1).setRotation(facing * -0.06);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 7).setRotation(facing * (0.35 + legSwing * 0.5));
        visual.rightArm.setScale(facing, 1).setPosition(facing * 13, 3).setRotation(facing * -2.65);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(facing * legSwing);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(facing * -legSwing);

        for (let i = 0; i < 3; i++) {
          const sx = marchX - 24 + i * 24;
          const sy = py - 58 - Math.abs(Math.sin(elapsedSec * 6 + i)) * 8;
          this.celebrationFxG.fillStyle(0xfacc15, 0.95);
          this.celebrationFxG.fillCircle(sx, sy, 4);
        }
        setBannerAt(marchX, py);
        return;
      }
      case 'CR7_SHUSH': {
        // Ronaldo: Cool "Shush" finger-to-lips walk silencing the crowd with crimson-gold sound rings
        const walkX = Math.max(120, Math.min(LOGICAL_WIDTH - 120, px + Math.sin(elapsedSec * 4.5) * 16));
        const stride = Math.sin(elapsedSec * 10) * 0.28;
        visual.container.setPosition(walkX, py).setRotation(0);
        visual.headGroup.setScale(facing, 1).setRotation(Math.sin(elapsedSec * 5) * 0.05);
        visual.bodyGroup.setScale(facing, 1);
        visual.leftArm.setScale(facing, 1).setPosition(facing * -14, 8).setRotation(facing * 0.45);
        visual.rightArm.setScale(facing, 1).setPosition(facing * 9, 4).setRotation(facing * -2.35);
        visual.backLeg.setScale(facing, 1).setPosition(facing * -7, 29).setRotation(facing * stride);
        visual.boot.setScale(facing, 1).setPosition(facing * 7, 29).setRotation(facing * -stride);

        const waveR = 16 + ((elapsedSec * 42) % 36);
        this.celebrationFxG.lineStyle(2.4, 0xef4444, Math.max(0.15, 1 - (waveR - 16) / 36));
        this.celebrationFxG.strokeCircle(walkX + facing * 10, py - 12, waveR);
        this.celebrationFxG.lineStyle(1.8, 0xfef08a, 0.65);
        this.celebrationFxG.strokeCircle(walkX + facing * 10, py - 12, waveR * 0.6);
        setBannerAt(walkX, py);
        return;
      }
      case 'COLD_NAP': {
        // Ronaldo: Signature hands-clasped "Cold Nap" -> snaps into double bicep flex power pose
        const isFlexPhase = elapsedSec >= 0.92;
        const snapBounce = isFlexPhase && elapsedSec < 1.15 ? 8 : 0;
        py -= snapBounce;
        visual.container.setPosition(px, py).setRotation(0);
        visual.bodyGroup.setScale(facing, 1);
        if (!isFlexPhase) {
          visual.headGroup.setScale(facing, 1).setRotation(facing * 0.24);
          visual.leftArm.setScale(facing, 1).setPosition(facing * -12, 4).setRotation(facing * -2.05);
          visual.rightArm.setScale(facing, 1).setPosition(facing * 12, 4).setRotation(facing * 1.85);
          visual.backLeg.setScale(facing, 1).setPosition(facing * -6, 29).setRotation(0);
          visual.boot.setScale(facing, 1).setPosition(facing * 6, 29).setRotation(0);
        } else {
          visual.headGroup.setScale(facing, 1).setRotation(0);
          visual.leftArm.setScale(facing, 1).setPosition(facing * -15, 6).setRotation(facing * -2.25);
          visual.rightArm.setScale(facing, 1).setPosition(facing * 15, 6).setRotation(facing * 2.25);
          visual.backLeg.setScale(facing, 1).setPosition(facing * -8, 29).setRotation(facing * 0.22);
          visual.boot.setScale(facing, 1).setPosition(facing * 8, 29).setRotation(facing * -0.22);

          const pulse = Math.abs(Math.sin((elapsedSec - 0.92) * 10));
          this.celebrationFxG.lineStyle(2.5, 0xfef08a, 0.75 * pulse);
          this.celebrationFxG.strokeCircle(px, py - 10, 46 + pulse * 14);
        }
        break;
      }
    }

    setBannerAt(px, py);
  }

  private spawnGoalBurst(scoringSlot: PlayerSlot): void {
    const goalX = (scoringSlot === 0 ? PITCH_RIGHT_X : PITCH_LEFT_X) * PIXELS_PER_METER;
    const goalY = (GOAL_TOP_Y + 1.2) * PIXELS_PER_METER;
    const color = scoringSlot === 0 ? 0x60a5fa : 0xf87171;
    const accent = 0xfef08a;

    for (const p of this.goalParticles) {
      p.destroy();
    }
    this.goalParticles = [];

    for (let i = 0; i < 20; i++) {
      const particle = this.add
        .circle(goalX, goalY, Phaser.Math.Between(4, 9), i % 3 === 0 ? accent : color, 1)
        .setDepth(20);
      this.goalParticles.push(particle);
      const angle = Phaser.Math.FloatBetween(0, Math.PI * 2);
      const speed = Phaser.Math.Between(85, 270);
      this.tweens.add({
        targets: particle,
        x: goalX + Math.cos(angle) * speed,
        y: goalY + Math.sin(angle) * speed,
        alpha: 0,
        scale: 0.2,
        duration: 700,
        ease: 'Cubic.easeOut',
        onComplete: () => particle.destroy(),
      });
    }

    // Stadium crowd cheer confetti rain across the stands
    for (let i = 0; i < 16; i++) {
      const cx = Phaser.Math.Between(100, LOGICAL_WIDTH - 100);
      const cy = Phaser.Math.Between(120, 320);
      const confetti = this.add
        .circle(cx, cy, Phaser.Math.Between(3, 6), i % 2 === 0 ? color : accent, 0.95)
        .setDepth(18);
      this.goalParticles.push(confetti);
      this.tweens.add({
        targets: confetti,
        y: cy + Phaser.Math.Between(70, 160),
        x: cx + Phaser.Math.Between(-35, 35),
        alpha: 0,
        duration: 1200,
        ease: 'Quad.easeOut',
        onComplete: () => confetti.destroy(),
      });
    }
  }
}
