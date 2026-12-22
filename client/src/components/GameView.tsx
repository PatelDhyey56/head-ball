import { useCallback, useEffect, useRef, useState } from 'react';
import Phaser from 'phaser';
import {
  PIXELS_PER_METER,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type PlayerSlot,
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
import { TouchControls } from './TouchControls.js';

interface GameViewProps {
  transport: GameTransport;
  sound: SoundSynthesizer;
  roomState: RoomStateSummary;
  localSessionId: string;
  latestSnapshot: WorldSnapshot | null;
  latestEvent: ServerEvent | null;
  rttMs: number;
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

export function GameView({
  transport,
  sound,
  roomState,
  localSessionId,
  latestSnapshot,
  latestEvent,
  rttMs,
  onRequestRematch,
  onLeaveRoom,
}: GameViewProps) {
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<HeadBallScene | null>(null);
  const gameRef = useRef<Phaser.Game | null>(null);

  const [showDebug, setShowDebug] = useState(false);
  const [muted, setMuted] = useState(sound.isMuted());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenSupported] = useState(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenEnabled)
  );
  const [showTouchControls, setShowTouchControls] = useState(detectTouchPrimaryDevice);
  const [impairment, setImpairment] = useState<NetworkImpairmentConfig>(() =>
    transport.getImpairmentConfig()
  );
  const [debugMetrics, setDebugMetrics] = useState<DebugMetrics>({
    fps: 60,
    rttMs: 0,
    serverTick: 0,
    snapshotAgeMs: 0,
    reconciliationError: 0,
    tickDurationMs: 0,
    droppedTicks: 0,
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
      scale: {
        mode: Phaser.Scale.FIT,
        autoCenter: Phaser.Scale.CENTER_BOTH,
      },
      scene: [],
    });

    game.scene.add('HeadBallScene', scene, true, {
      bridge: {
        transport,
        sound,
        localSlot,
        playersMeta: roomState.players,
        onDebugMetrics: (metrics: DebugMetrics) => setDebugMetrics(metrics),
      },
    });

    gameRef.current = game;

    const refreshScale = () => {
      gameRef.current?.scale.refresh();
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            refreshScale();
          })
        : null;
    resizeObserver?.observe(parent);

    const onOrientationChange = () => {
      window.setTimeout(refreshScale, 120);
    };
    window.addEventListener('orientationchange', onOrientationChange);

    return () => {
      window.removeEventListener('orientationchange', onOrientationChange);
      resizeObserver?.disconnect();
      sceneRef.current = null;
      game.destroy(true);
      gameRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync player metadata updates
  useEffect(() => {
    sceneRef.current?.updatePlayersMeta(localSlot, roomState.players);
  }, [localSlot, roomState.players]);

  // Forward incoming snapshots to Phaser scene
  useEffect(() => {
    if (latestSnapshot) {
      sceneRef.current?.onSnapshot(latestSnapshot);
    }
  }, [latestSnapshot]);

  // Forward incoming server events to Phaser scene
  useEffect(() => {
    if (latestEvent) {
      sceneRef.current?.onServerEvent(latestEvent);
    }
  }, [latestEvent]);

  // Forward RTT samples
  useEffect(() => {
    sceneRef.current?.onRttSample(rttMs);
  }, [rttMs]);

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

  // Sync fullscreen status and refresh Phaser canvas scale
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
      window.setTimeout(() => gameRef.current?.scale.refresh(), 60);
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
        await document.exitFullscreen();
      } else {
        await target.requestFullscreen();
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
  const score0 = latestSnapshot?.scores[0] ?? p0?.score ?? 0;
  const score1 = latestSnapshot?.scores[1] ?? p1?.score ?? 0;
  const timeRemainingMs = latestSnapshot?.timeRemainingMs ?? roomState.timeRemainingMs;
  const phase = latestSnapshot?.phase ?? roomState.phase;
  const countdownSeconds =
    latestSnapshot && latestSnapshot.countdownMs > 0
      ? Math.ceil(latestSnapshot.countdownMs / 1000)
      : roomState.countdownSeconds;
  const pausedForDisconnect =
    latestSnapshot?.pausedForDisconnect ?? roomState.pausedForDisconnect;

  const rematchCount = roomState.players.filter((p) => p.rematchRequested).length;
  const bothConnected = roomState.players.length === 2 && roomState.players.every((p) => p.connected);

  let endHeading = 'FULL TIME — DRAW!';
  if (roomState.winnerSlot === 0) {
    endHeading = `${p0?.nickname || 'Blue'} Wins!`;
  } else if (roomState.winnerSlot === 1) {
    endHeading = `${p1?.nickname || 'Red'} Wins!`;
  }

  return (
    <div ref={layoutRef} className="game-layout">
      <header className="hud-bar">
        <div className="hud-left-actions">
          <span className="room-chip">ROOM {roomState.roomCode}</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setShowTouchControls((v) => !v)}
          >
            {showTouchControls ? 'Hide Touch' : 'Touch'}
          </button>
          <button type="button" className="btn btn-ghost btn-xs" onClick={handleToggleMute}>
            {muted ? 'Unmute' : 'Sound'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setShowDebug((v) => !v)}
          >
            Debug
          </button>
          {fullscreenSupported && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={handleToggleFullscreen}
              title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            >
              {isFullscreen ? 'Exit Full' : 'Full'}
            </button>
          )}
        </div>

        <div className="scoreboard" data-testid="scoreboard">
          <div className="team-score blue">
            <span className="team-name">{p0?.nickname || 'Blue'}</span>
            <span className="score-num" data-testid="score-0">{score0}</span>
          </div>
          <div className="match-clock" data-testid="match-timer">
            {formatClock(timeRemainingMs)}
          </div>
          <div className="team-score red">
            <span className="score-num" data-testid="score-1">{score1}</span>
            <span className="team-name">{p1?.nickname || 'Red'}</span>
          </div>
        </div>

        <div className="hud-right-actions">
          <button type="button" className="btn btn-danger btn-xs" onClick={onLeaveRoom}>
            Leave
          </button>
        </div>
      </header>

      <div
        className={`stage-wrapper ${showTouchControls ? 'has-touch' : ''}`}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div ref={containerRef} className="phaser-container" />

        {showDebug && (
          <DebugOverlay
            metrics={debugMetrics}
            impairment={impairment}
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
                {p0?.nickname || 'Blue'} <strong>{score0}</strong> — <strong>{score1}</strong>{' '}
                {p1?.nickname || 'Red'}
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

        {showTouchControls && <TouchControls onChange={setTouchKey} />}
      </div>
    </div>
  );
}
