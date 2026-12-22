import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_MATCH_DURATION_MS,
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  ROOM_CODE_LENGTH,
  normalizeRoomCode,
  type PlayerSlot,
  type RoomCreateConfig,
} from '@headball/shared';
import type { BotDifficulty } from '../game/LocalPracticeTransport.js';
import { LegoRivalryPoster, PlayerLogo } from './PlayerLogo.js';
import { QrScannerModal } from './QrScannerModal.js';

export interface ClientRuntimeConfig {
  targetFps: number | null;
  interpDelayMs: number;
}

interface HomeScreenProps {
  initialNickname: string;
  inviteRoomCode: string | null;
  busy: boolean;
  error: string | null;
  storedReconnectCode: string | null;
  clientConfig: ClientRuntimeConfig;
  onUpdateClientConfig: (patch: Partial<ClientRuntimeConfig>) => void;
  onStartPractice: (
    nickname: string,
    playerSlot: PlayerSlot,
    difficulty: BotDifficulty,
    roomConfig?: RoomCreateConfig
  ) => void;
  onCreateRoom: (nickname: string, roomConfig?: RoomCreateConfig) => void;
  onJoinRoom: (roomCode: string, nickname: string) => void;
  onDismissInvite: () => void;
  onReconnect: () => void;
  onDismissReconnect: () => void;
}

export function HomeScreen({
  initialNickname,
  inviteRoomCode,
  busy,
  error,
  storedReconnectCode,
  clientConfig,
  onUpdateClientConfig,
  onStartPractice,
  onCreateRoom,
  onJoinRoom,
  onDismissInvite,
  onReconnect,
  onDismissReconnect,
}: HomeScreenProps) {
  const [nickname, setNickname] = useState(initialNickname);
  const [roomCode, setRoomCode] = useState(inviteRoomCode ?? '');
  const [showScanner, setShowScanner] = useState(false);
  const [showMatchConfig, setShowMatchConfig] = useState(false);
  const [tickRateHz, setTickRateHz] = useState(DEFAULT_TICK_RATE_HZ);
  const [snapshotRateHz, setSnapshotRateHz] = useState(DEFAULT_SNAPSHOT_RATE_HZ);
  const [matchDurationMs, setMatchDurationMs] = useState(DEFAULT_MATCH_DURATION_MS);
  const [practiceSlot, setPracticeSlot] = useState<PlayerSlot>(0);
  const [botDifficulty, setBotDifficulty] = useState<BotDifficulty>('medium');

  useEffect(() => {
    if (inviteRoomCode) {
      setRoomCode(inviteRoomCode);
    }
  }, [inviteRoomCode]);

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    onCreateRoom(nickname, {
      tickRateHz,
      snapshotRateHz: Math.min(snapshotRateHz, tickRateHz),
      matchDurationMs,
    });
  };

  const handleJoin = (e: FormEvent) => {
    e.preventDefault();
    onJoinRoom(roomCode, nickname);
  };

  const handleQrDetected = (scannedCode: string) => {
    setShowScanner(false);
    setRoomCode(scannedCode);
    onJoinRoom(scannedCode, nickname);
  };

  return (
    <div className="screen-center">
      <div className="card home-card">
        <div className="brand-header">
          <span className="pill">LEGO EDITION • 1v1 MULTIPLAYER &amp; BOT</span>
          <h1>HEAD BALL ARENA</h1>
          <LegoRivalryPoster />
          <div className="rivalry-banner">
            <span className="rivalry-side messi">
              <PlayerLogo slot={0} size={24} /> LEGO MESSI #10
            </span>
            <span className="rivalry-vs">VS</span>
            <span className="rivalry-side ronaldo">
              LEGO RONALDO #7 <PlayerLogo slot={1} size={24} />
            </span>
          </div>
          <p className="subtitle">
            Score more goals in {Math.round(matchDurationMs / 1000)} seconds as custom LEGO Messi &amp; LEGO Ronaldo.
          </p>
        </div>

        {inviteRoomCode && (
          <div className="banner banner-info" data-testid="qr-invite-banner">
            <div>
              <strong>Room invite ready:</strong> <code>{inviteRoomCode}</code>
            </div>
            <div className="banner-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onJoinRoom(inviteRoomCode, nickname)}
                disabled={busy}
              >
                {busy ? 'Joining...' : 'Join Now'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onDismissInvite}
                disabled={busy}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {storedReconnectCode && (
          <div className="banner banner-info">
            <div>
              <strong>Active match detected</strong> (Room {storedReconnectCode})
            </div>
            <div className="banner-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={onReconnect} disabled={busy}>
                Reconnect
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissReconnect} disabled={busy}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="banner banner-error" role="alert">
            {error}
          </div>
        )}

        <div className="field-group">
          <label htmlFor="nickname-input">Nickname</label>
          <input
            id="nickname-input"
            type="text"
            maxLength={16}
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder="Enter nickname"
            disabled={busy}
          />
        </div>

        <div className="home-actions-grid">
          <div className="panel-box panel-practice">
            <div>
              <h2>Practice vs Bot</h2>
              <p className="muted">Offline 1v1 training against an AI opponent with instant restart.</p>
            </div>
            <div className="home-config-grid">
              <label className="config-field">
                <span>Play As</span>
                <select
                  value={practiceSlot}
                  onChange={(e) => setPracticeSlot(Number(e.target.value) as PlayerSlot)}
                  disabled={busy}
                >
                  <option value={0}>Messi #10 (Blue)</option>
                  <option value={1}>Ronaldo #7 (Red)</option>
                </select>
              </label>

              <label className="config-field">
                <span>Bot Level</span>
                <select
                  value={botDifficulty}
                  onChange={(e) => setBotDifficulty(e.target.value as BotDifficulty)}
                  disabled={busy}
                >
                  <option value="easy">Easy</option>
                  <option value="medium">Medium</option>
                  <option value="hard">Hard</option>
                </select>
              </label>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-full"
              disabled={busy}
              onClick={() =>
                onStartPractice(nickname, practiceSlot, botDifficulty, {
                  tickRateHz,
                  snapshotRateHz: Math.min(snapshotRateHz, tickRateHz),
                  matchDurationMs,
                })
              }
              data-testid="start-practice-btn"
            >
              Play vs Bot
            </button>
          </div>

          <form onSubmit={handleCreate} className="panel-box">
            <div>
              <h2>Create Match</h2>
              <p className="muted">Generate a room code &amp; QR invite and challenge a friend.</p>
            </div>

            <div className="config-toggle-wrap">
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => setShowMatchConfig((v) => !v)}
              >
                {showMatchConfig ? 'Hide Tick / FPS Config' : 'Tick / FPS / Rate Config'}
              </button>
            </div>

            {showMatchConfig && (
              <div className="home-config-grid">
                <label className="config-field">
                  <span>Tick Rate</span>
                  <select
                    value={tickRateHz}
                    onChange={(e) => {
                      const nextTick = Number(e.target.value);
                      setTickRateHz(nextTick);
                      if (snapshotRateHz > nextTick) {
                        setSnapshotRateHz(nextTick);
                      }
                    }}
                    disabled={busy}
                  >
                    <option value={30}>30 Hz</option>
                    <option value={45}>45 Hz</option>
                    <option value={60}>60 Hz (Default)</option>
                    <option value={90}>90 Hz</option>
                  </select>
                </label>

                <label className="config-field">
                  <span>Snapshot Rate</span>
                  <select
                    value={snapshotRateHz}
                    onChange={(e) => setSnapshotRateHz(Number(e.target.value))}
                    disabled={busy}
                  >
                    <option value={15}>15 Hz</option>
                    <option value={20}>20 Hz</option>
                    <option value={30}>30 Hz (Default)</option>
                    {tickRateHz >= 60 && <option value={60}>60 Hz</option>}
                  </select>
                </label>

                <label className="config-field">
                  <span>Match Time</span>
                  <select
                    value={matchDurationMs}
                    onChange={(e) => setMatchDurationMs(Number(e.target.value))}
                    disabled={busy}
                  >
                    <option value={30000}>30s</option>
                    <option value={60000}>60s</option>
                    <option value={90000}>90s (Default)</option>
                    <option value={120000}>120s</option>
                  </select>
                </label>

                <label className="config-field">
                  <span>Client FPS</span>
                  <select
                    value={clientConfig.targetFps ?? 'auto'}
                    onChange={(e) =>
                      onUpdateClientConfig({
                        targetFps: e.target.value === 'auto' ? null : Number(e.target.value),
                      })
                    }
                    disabled={busy}
                  >
                    <option value="auto">Auto (Display)</option>
                    <option value={60}>60 FPS</option>
                    <option value={30}>30 FPS</option>
                    <option value={15}>15 FPS (Low Test)</option>
                  </select>
                </label>
              </div>
            )}

            <button type="submit" className="btn btn-primary btn-full" disabled={busy}>
              {busy ? 'Creating...' : 'Create Room'}
            </button>
          </form>

          <form onSubmit={handleJoin} className="panel-box">
            <h2>Join Match</h2>
            <label htmlFor="room-code-input" className="sr-only">
              Room Code
            </label>
            <input
              id="room-code-input"
              type="text"
              maxLength={ROOM_CODE_LENGTH}
              value={roomCode}
              onChange={(e) => setRoomCode(normalizeRoomCode(e.target.value))}
              placeholder="6-CHAR CODE"
              className="code-input"
              disabled={busy}
            />
            <div className="join-btn-stack">
              <button
                type="submit"
                className="btn btn-secondary btn-full"
                disabled={busy || roomCode.length < ROOM_CODE_LENGTH}
              >
                {busy ? 'Joining...' : 'Join Room'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-full"
                onClick={() => setShowScanner(true)}
                disabled={busy}
                data-testid="scan-qr-btn"
              >
                Scan QR Code
              </button>
            </div>
          </form>
        </div>

        <div className="instructions-box">
          <h3>Controls</h3>
          <div className="controls-list">
            <span><kbd>A</kbd> / <kbd>D</kbd> or <kbd>←</kbd> / <kbd>→</kbd> Move</span>
            <span><kbd>W</kbd> / <kbd>↑</kbd> Jump</span>
            <span><kbd>Space</kbd> / <kbd>K</kbd> Kick</span>
            <span><kbd>F3</kbd> Debug &amp; Config</span>
          </div>
          <p className="muted small-note">
            Touch controls and QR code room joining work on mobile, tablet, and desktop.
          </p>
        </div>
      </div>

      {showScanner && (
        <QrScannerModal onDetected={handleQrDetected} onClose={() => setShowScanner(false)} />
      )}
    </div>
  );
}
