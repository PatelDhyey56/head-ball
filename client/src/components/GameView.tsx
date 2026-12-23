import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import Phaser from 'phaser';
import {
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  PIXELS_PER_METER,
  SNAPSHOT_INTERPOLATION_DELAY_MS,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type PlayerSlot,
  type PongMessage,
  type RoomStateSummary,
  type ServerEvent,
  type WorldSnapshot,
} from '@headball/shared';
import {
  HeadBallScene,
  type DebugMetrics,
  type TouchControlState,
} from '../game/HeadBallScene.js';
import type { SoundSynthesizer } from '../game/SoundSynthesizer.js';
import type { NetworkImpairmentConfig } from '../network/NetworkImpairment.js';
import type { GameTransport } from '../network/TransportAdapter.js';
import { DebugOverlay } from './DebugOverlay.js';
import type { ClientRuntimeConfig } from './HomeScreen.js';
import { PlayerLogo } from './PlayerLogo.js';
import { TouchControls } from './TouchControls.js';

export interface RealtimeSink {
  onSnapshot: (snapshot: WorldSnapshot) => void;
  onEvent: (event: ServerEvent) => void;
  onPong: (pong: PongMessage) => void;
}

interface GameViewProps {
  transport: GameTransport;
  sound: SoundSynthesizer;
  roomState: RoomStateSummary;
  localSessionId: string;
  hudSnapshot: WorldSnapshot | null;
  hudRttMs: number | null;
  clientConfig: ClientRuntimeConfig;
  onUpdateClientConfig: (patch: Partial<ClientRuntimeConfig>) => void;
  realtimeSinkRef: MutableRefObject<RealtimeSink | null>;
  onRequestRematch: (request: boolean) => void;
  onLeaveRoom: () => void;
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

function detectTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia?.('(pointer: coarse)').matches) return true;
  return 'ontouchstart' in window && navigator.maxTouchPoints > 0 && window.innerWidth <= 1024;
}

function detectSmallPortrait(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth <= 768 && window.innerHeight > window.innerWidth;
}

function detectTouchAutoShow(): boolean {
  if (typeof window === 'undefined') return false;
  if (detectTouchPrimaryDevice() || detectSmallPortrait()) return true;
  return window.innerHeight <= 540 && window.innerWidth <= 960;
}

export function GameView({
  transport,
  sound,
  roomState,
  localSessionId,
  hudSnapshot,
  hudRttMs,
  clientConfig,
  onUpdateClientConfig,
  realtimeSinkRef,
  onRequestRematch,
  onLeaveRoom,
}: GameViewProps) {
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<HeadBallScene | null>(null);
  const gameRef = useRef<Phaser.Game | null>(null);

  const [showDebug, setShowDebug] = useState(false);
  const showDebugRef = useRef(false);
  showDebugRef.current = showDebug;
  const [muted, setMuted] = useState(sound.isMuted());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenSupported] = useState(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenEnabled)
  );
  const [isSmallPortrait, setIsSmallPortrait] = useState(detectSmallPortrait);
  const [preferHorizontalOnSmall, setPreferHorizontalOnSmall] = useState(true);
  const forceLandscape = isSmallPortrait && preferHorizontalOnSmall;
  const touchManualOverrideRef = useRef(false);
  const [showTouchControls, setShowTouchControls] = useState(detectTouchAutoShow);
  const [impairment, setImpairment] = useState<NetworkImpairmentConfig>(() =>
    transport.getImpairmentConfig()
  );
  const [debugMetrics, setDebugMetrics] = useState<DebugMetrics>({
    fps: 60,
    targetFps: clientConfig.targetFps,
    transportMode: transport.getTransportMode(),
    networkProfile: 'STABLE',
    networkProfileLabel: 'Stable',
    tickRateHz: roomState.tickRateHz || DEFAULT_TICK_RATE_HZ,
    snapshotRateHz: roomState.snapshotRateHz || DEFAULT_SNAPSHOT_RATE_HZ,
    rttMs: 0,
    minRttMs: 0,
    jitterMs: 0,
    clockOffsetMs: 0,
    offsetConfidence: 0,
    interpDelayMs: clientConfig.interpDelayMs || SNAPSHOT_INTERPOLATION_DELAY_MS,
    serverTick: 0,
    snapshotAgeMs: 0,
    underrunCount: 0,
    missingIntervals: 0,
    extrapolationMs: 0,
    reconciliationError: 0,
    ballCorrectionDistance: 0,
    replayDepth: 0,
    tickDurationMs: 0,
    loopLatenessMs: 0,
    simDebtMs: 0,
    stepsPerIteration: 0,
    overloadCount: 0,
    droppedTicks: 0,
    inputAgeMs: 0,
    inputQueueDepth: 0,
    kickAccepted: 0,
    kickRejected: 0,
    kickPostTouchInvalidated: 0,
    pendingInputs: 0,
  });

  const localPlayer = roomState.players.find((p) => p.sessionId === localSessionId);
  const localSlot: PlayerSlot = localPlayer?.slot ?? 0;

  // Mount Phaser game once for the active match
  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const scene = new HeadBallScene();
    sceneRef.current = scene;

    const game = new Phaser.Game({
      type: Phaser.AUTO,
      parent,
      width: WORLD_WIDTH * PIXELS_PER_METER,
      height: WORLD_HEIGHT * PIXELS_PER_METER,
      backgroundColor: '#0b132b',
      render: {
        antialias: true,
        powerPreference: 'high-performance',
      },
      scale: {
        mode: Phaser.Scale.NONE,
      },
      scene: [],
    });

    game.scene.add('HeadBallScene', scene, true, {
      bridge: {
        transport,
        sound,
        localSlot,
        tickRateHz: roomState.tickRateHz,
        snapshotRateHz: roomState.snapshotRateHz,
        targetFps: clientConfig.targetFps,
        interpDelayMs: clientConfig.interpDelayMs,
        playersMeta: roomState.players,
        onDebugMetrics: (metrics: DebugMetrics) => {
          if (showDebugRef.current) {
            setDebugMetrics(metrics);
          }
        },
      },
    });

    gameRef.current = game;

    const fitCanvas = () => {
      const el = containerRef.current;
      const canvas = gameRef.current?.canvas;
      if (!el || !canvas) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 0 || h <= 0) return;
      const aspect = WORLD_WIDTH / WORLD_HEIGHT;
      const fitW = Math.min(w, h * aspect);
      const fitH = fitW / aspect;
      canvas.style.width = `${Math.floor(fitW)}px`;
      canvas.style.height = `${Math.floor(fitH)}px`;
    };

    fitCanvas();
    window.requestAnimationFrame(fitCanvas);

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            fitCanvas();
          })
        : null;
    resizeObserver?.observe(parent);

    return () => {
      resizeObserver?.disconnect();
      sceneRef.current = null;
      game.destroy(true);
      gameRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync player metadata & room tick/snapshot configuration updates
  useEffect(() => {
    sceneRef.current?.updatePlayersMeta(localSlot, roomState.players);
    sceneRef.current?.setTickRateHz(roomState.tickRateHz);
    sceneRef.current?.setSnapshotRateHz(roomState.snapshotRateHz);
  }, [localSlot, roomState.players, roomState.tickRateHz, roomState.snapshotRateHz]);

  // Sync runtime client FPS & interpolation delay updates
  useEffect(() => {
    sceneRef.current?.setTargetFps(clientConfig.targetFps);
    sceneRef.current?.setInterpDelayMs(clientConfig.interpDelayMs);
  }, [clientConfig.targetFps, clientConfig.interpDelayMs]);

  // Wire high-frequency snapshots, events, and RTT directly into Phaser without React re-renders
  useEffect(() => {
    realtimeSinkRef.current = {
      onSnapshot: (snapshot) => {
        sceneRef.current?.onSnapshot(snapshot);
      },
      onEvent: (event) => {
        sceneRef.current?.onServerEvent(event);
      },
      onPong: (pong) => {
        sceneRef.current?.onPong(pong);
      },
    };
    if (hudSnapshot) {
      sceneRef.current?.onSnapshot(hudSnapshot);
    }
    return () => {
      realtimeSinkRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [realtimeSinkRef]);

  // Toggle debug overlay with F3
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'F3') {
        e.preventDefault();
        setShowDebug((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Track small-screen portrait mode so game renders horizontally automatically
  useEffect(() => {
    const syncLayout = () => {
      setIsSmallPortrait(detectSmallPortrait());
      if (!touchManualOverrideRef.current && detectTouchAutoShow()) {
        setShowTouchControls(true);
      }
    };
    window.addEventListener('resize', syncLayout);
    window.addEventListener('orientationchange', syncLayout);
    return () => {
      window.removeEventListener('resize', syncLayout);
      window.removeEventListener('orientationchange', syncLayout);
    };
  }, []);

  // Sync fullscreen status
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const handleToggleMute = () => {
    const next = !muted;
    sound.setMuted(next);
    setMuted(next);
  };

  const handleToggleFullscreen = async () => {
    const target = layoutRef.current;
    if (!target || !fullscreenSupported) return;
    try {
      if (document.fullscreenElement) {
        try {
          (screen.orientation as ScreenOrientation & { unlock?: () => void })?.unlock?.();
        } catch {
          // Ignore unsupported orientation unlock
        }
        await document.exitFullscreen();
      } else {
        await target.requestFullscreen();
        if (window.innerWidth <= 900) {
          try {
            await (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> })?.lock?.(
              'landscape'
            );
          } catch {
            // CSS force-landscape handles orientation when OS lock is unsupported
          }
        }
      }
    } catch {
      // Ignore fullscreen denial on restricted browsers
    }
  };

  const handleUpdateImpairment = (patch: Partial<NetworkImpairmentConfig>) => {
    transport.setImpairmentConfig(patch);
    setImpairment(transport.getImpairmentConfig());
  };

  const setTouchKey = useCallback((patch: Partial<TouchControlState>) => {
    sceneRef.current?.setTouchInput(patch);
  }, []);

  const p0 = roomState.players.find((p) => p.slot === 0);
  const p1 = roomState.players.find((p) => p.slot === 1);
  const score0 = hudSnapshot?.scores[0] ?? p0?.score ?? 0;
  const score1 = hudSnapshot?.scores[1] ?? p1?.score ?? 0;
  const timeRemainingMs = hudSnapshot?.timeRemainingMs ?? roomState.timeRemainingMs;
  const phase = hudSnapshot?.phase ?? roomState.phase;
  const countdownSeconds =
    hudSnapshot && hudSnapshot.countdownMs > 0
      ? Math.ceil(hudSnapshot.countdownMs / 1000)
      : roomState.countdownSeconds;
  const pausedForDisconnect =
    hudSnapshot?.pausedForDisconnect ?? roomState.pausedForDisconnect;

  const rematchCount = roomState.players.filter((p) => p.rematchRequested).length;
  const bothConnected = roomState.players.length === 2 && roomState.players.every((p) => p.connected);

  let endHeading = 'FULL TIME — DRAW!';
  if (roomState.winnerSlot === 0) {
    endHeading = `MESSI (${p0?.nickname || 'Blue'}) Wins!`;
  } else if (roomState.winnerSlot === 1) {
    endHeading = `RONALDO (${p1?.nickname || 'Red'}) Wins!`;
  }

  return (
    <div ref={layoutRef} className={`game-layout ${forceLandscape ? 'force-landscape' : ''}`}>
      <header className="hud-bar">
        <div className="hud-left-actions">
          <span className="room-chip">ROOM {roomState.roomCode}</span>
          <button
            type="button"
            className={`btn btn-xs ${showTouchControls ? 'btn-primary' : 'btn-ghost'}`}
            onClick={(e) => {
              e.currentTarget.blur();
              touchManualOverrideRef.current = true;
              setShowTouchControls((v) => !v);
            }}
            title={showTouchControls ? 'Hide Touch Controls' : 'Show Touch Controls'}
          >
            Touch
          </button>
          <button
            type="button"
            className={`btn btn-xs ${muted ? 'btn-danger' : 'btn-ghost'}`}
            onClick={(e) => {
              e.currentTarget.blur();
              handleToggleMute();
            }}
          >
            {muted ? 'Muted' : 'Sound'}
          </button>
          <button
            type="button"
            className={`btn btn-xs ${showDebug ? 'btn-primary' : 'btn-ghost'}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setShowDebug((v) => !v);
            }}
          >
            Debug
          </button>
          {isSmallPortrait && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={(e) => {
                e.currentTarget.blur();
                setPreferHorizontalOnSmall((v) => !v);
              }}
              title="Toggle Horizontal / Portrait view"
            >
              {forceLandscape ? 'Upright' : 'Horiz'}
            </button>
          )}
          {fullscreenSupported && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={(e) => {
                e.currentTarget.blur();
                void handleToggleFullscreen();
              }}
              title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            >
              {isFullscreen ? 'Exit' : 'Full'}
            </button>
          )}
        </div>

        <div className="scoreboard" data-testid="scoreboard">
          <div className={`team-score blue ${localSlot === 0 ? 'is-local-team' : ''}`}>
            <PlayerLogo slot={0} size={26} className="hud-player-logo" />
            <span className="team-name">{p0?.nickname || 'Messi'}</span>
            {localSlot === 0 && <span className="hud-you-badge">YOU</span>}
            <span className="score-num" data-testid="score-0">{score0}</span>
          </div>
          <div className="match-clock" data-testid="match-timer">
            {formatClock(timeRemainingMs)}
          </div>
          <div className={`team-score red ${localSlot === 1 ? 'is-local-team' : ''}`}>
            <span className="score-num" data-testid="score-1">{score1}</span>
            {localSlot === 1 && <span className="hud-you-badge">YOU</span>}
            <span className="team-name">{p1?.nickname || 'Ronaldo'}</span>
            <PlayerLogo slot={1} size={26} className="hud-player-logo" />
          </div>
        </div>

        <div className="hud-right-actions">
          <span
            className={`ping-pill ${
              hudRttMs !== null && hudRttMs > 220
                ? 'ping-poor'
                : hudRttMs !== null && hudRttMs > 110
                  ? 'ping-warn'
                  : 'ping-good'
            }`}
            data-testid="ping-indicator"
            title="Live connection latency (RTT)"
          >
            <span className="ping-dot" aria-hidden="true" />
            PING {hudRttMs !== null ? `${hudRttMs}ms` : '--'}
          </span>
          <button type="button" className="btn btn-danger btn-xs" onClick={onLeaveRoom}>
            Leave
          </button>
        </div>
      </header>

      <div
        className={`stage-wrapper ${showTouchControls && phase !== 'ENDED' && !pausedForDisconnect ? 'has-touch' : ''}`}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (
            e.target instanceof HTMLElement &&
            e.target.closest('.debug-overlay, .modal-card') === null &&
            document.activeElement instanceof HTMLElement
          ) {
            document.activeElement.blur();
          }
        }}
      >
        <div ref={containerRef} className="phaser-container" />

        {showDebug && (
          <DebugOverlay
            metrics={debugMetrics}
            clientConfig={clientConfig}
            impairment={impairment}
            onUpdateClientConfig={onUpdateClientConfig}
            onUpdateSnapshotRate={(rate) => transport.sendConfig({ snapshotRateHz: rate })}
            onUpdateImpairment={handleUpdateImpairment}
          />
        )}

        {phase === 'COUNTDOWN' && (
          <div className="center-overlay">
            <div className="countdown-badge" data-testid="countdown-value">
              {countdownSeconds > 0 ? countdownSeconds : 'GO!'}
            </div>
            <div className="overlay-subtext">Get ready for kickoff!</div>
          </div>
        )}

        {phase === 'GOAL_PAUSE' && (
          <div className="center-overlay">
            <div className="goal-banner">GOAL!</div>
          </div>
        )}

        {pausedForDisconnect && phase !== 'ENDED' && (
          <div className="center-overlay">
            <div className="card modal-card">
              <h2>Opponent Disconnected</h2>
              <p className="muted">
                Waiting up to 15 seconds for reconnect before awarding forfeit victory...
              </p>
            </div>
          </div>
        )}

        {phase === 'ENDED' && (
          <div className="center-overlay">
            <div className="card modal-card" data-testid="match-ended-modal">
              <span className="pill">
                {roomState.endReason === 'FORFEIT' ? 'FORFEIT' : 'FULL TIME'}
              </span>
              <h2>{endHeading}</h2>
              <div className="final-score">
                <span className="final-team-inline">
                  <PlayerLogo slot={0} size={24} />
                  {p0?.nickname || 'Messi'}
                </span>{' '}
                <strong>{score0}</strong> — <strong>{score1}</strong>{' '}
                <span className="final-team-inline">
                  {p1?.nickname || 'Ronaldo'}
                  <PlayerLogo slot={1} size={24} />
                </span>
              </div>

              <div className="modal-actions">
                {bothConnected && roomState.endReason !== 'FORFEIT' && (
                  <button
                    type="button"
                    className={`btn ${localPlayer?.rematchRequested ? 'btn-secondary' : 'btn-primary'}`}
                    onClick={() => onRequestRematch(!localPlayer?.rematchRequested)}
                  >
                    {localPlayer?.rematchRequested
                      ? `Waiting for Opponent (${rematchCount}/2)`
                      : `Rematch (${rematchCount}/2)`}
                  </button>
                )}
                <button type="button" className="btn btn-ghost" onClick={onLeaveRoom}>
                  Back to Home
                </button>
              </div>
            </div>
          </div>
        )}

        {showTouchControls && phase !== 'ENDED' && !pausedForDisconnect && (
          <TouchControls onChange={setTouchKey} rotated={forceLandscape} />
        )}

        {!showTouchControls && phase === 'COUNTDOWN' && !pausedForDisconnect && (
          <div className="controls-hint-bar" aria-hidden="true">
            <span><kbd>A</kbd>/<kbd>D</kbd> Move</span>
            <span><kbd>W</kbd> Jump</span>
            <span><kbd>Space</kbd> Kick</span>
            <span><kbd>F3</kbd> Debug</span>
          </div>
        )}
      </div>
    </div>
  );
}
