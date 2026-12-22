import Phaser from 'phaser';
import {
  BALL_RADIUS,
  BALL_SPAWN_X,
  BALL_SPAWN_Y,
  CROSSBAR_RADIUS,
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
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import type { GameTransport } from '../network/TransportAdapter.js';
import { InputPredictor } from './InputPredictor.js';
import { SnapshotBuffer, getRemoteSlot } from './SnapshotBuffer.js';
import type { SoundSynthesizer } from './SoundSynthesizer.js';

export interface DebugMetrics {
  fps: number;
  rttMs: number;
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
const FIXED_STEP_MS = 1000 / DEFAULT_TICK_RATE_HZ;

export class HeadBallScene extends Phaser.Scene {
  private bridge?: SceneBridge;
  private pendingMeta: { slot: PlayerSlot; playersMeta: PlayerMeta[] } | null = null;
  private predictor = new InputPredictor(0);
  private snapshotBuffer = new SnapshotBuffer();

  private localSlot: PlayerSlot = 0;
  private currentPhase: MatchPhase = 'WAITING';
  private pausedForDisconnect = false;
  private lastSnapshot: WorldSnapshot | null = null;

  private inputAccumulatorMs = 0;
  private lastDebugEmitMs = 0;
  private currentRttMs = 0;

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
    this.predictor.reset(this.localSlot);
    this.snapshotBuffer.reset();
  }

  create(): void {
    this.drawStadiumAndPitch();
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
    const clampedDelta = Math.min(delta, 100);
    const dtSeconds = clampedDelta / 1000;

    const canControl = this.currentPhase === 'PLAYING' && !this.pausedForDisconnect;

    // Fixed 60 Hz simulation input & local prediction loop (0.5ms phase tolerance prevents skipped 60Hz display frames)
    this.inputAccumulatorMs += clampedDelta;
    let steps = 0;
    while (this.inputAccumulatorMs + 0.5 >= FIXED_STEP_MS && steps < 4) {
      this.inputAccumulatorMs -= FIXED_STEP_MS;
      steps += 1;

      const move = this.computeMoveDirection();
      const jump = this.isJumpActive();
      const kick = this.isKickActive();

      this.latchedJumpTap = false;
      this.latchedKickTap = false;

      if (canControl && this.bridge) {
        const msg = this.predictor.stepLocalInput({ move, jump, kick }, nowPerf, true);
        if (msg) {
          this.bridge.transport.sendInput(msg);
        }
      }
    }

    this.predictor.decayVisualError(dtSeconds);

    // Sample interpolated world state at display refresh rate
    const sampled = this.snapshotBuffer.sample(nowPerf);
    const remoteSlot = getRemoteSlot(this.localSlot);

    // Update local player visual from predictor (when playing) or snapshot (when waiting/countdown/paused)
    const localSnap = sampled.players[this.localSlot];
    if (this.currentPhase === 'PLAYING' && !this.pausedForDisconnect) {
      const predicted = this.predictor.getRenderState();
      this.applyPlayerVisual(
        this.localSlot,
        predicted.x,
        predicted.y,
        predicted.facing,
        predicted.kickAnimMs
      );
    } else if (localSnap) {
      this.applyPlayerVisual(
        this.localSlot,
        localSnap.x,
        localSnap.y,
        localSnap.facing,
        localSnap.kickAnimMs
      );
    }

    // Update remote player visual from interpolated snapshot buffer
    const remoteSnap = sampled.players[remoteSlot];
    if (remoteSnap) {
      this.applyPlayerVisual(
        remoteSlot,
        remoteSnap.x,
        remoteSnap.y,
        remoteSnap.facing,
        remoteSnap.kickAnimMs
      );
    }

    // Update ball visual from interpolated snapshot buffer
    const ball = sampled.ball;
    const bx = ball.x * PIXELS_PER_METER;
    const by = ball.y * PIXELS_PER_METER;
    this.ballContainer.setPosition(bx, by);
    this.ballContainer.setRotation(ball.angle);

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
        fps: Math.round(this.game.loop.actualFps || 60),
        rttMs: this.currentRttMs,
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

    const accepted = this.snapshotBuffer.push(snapshot, nowPerf);
    if (!accepted) return;

    this.lastSnapshot = snapshot;
    this.currentPhase = snapshot.phase;
    this.pausedForDisconnect = snapshot.pausedForDisconnect;

    const phaseReset =
      (prevPhase !== 'PLAYING' && snapshot.phase === 'PLAYING') ||
      (prevPhase === 'GOAL_PAUSE' && snapshot.phase === 'PLAYING') ||
      (prevPaused && !snapshot.pausedForDisconnect);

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
    facing: -1 | 1,
    kickAnimMs: number
  ): void {
    const visual = this.playerVisuals[slot];
    const px = worldX * PIXELS_PER_METER;
    const py = worldY * PIXELS_PER_METER;

    visual.container.setPosition(px, py);
    visual.headGroup.setScale(facing, 1);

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
