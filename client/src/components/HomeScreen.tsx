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
  onNicknameChange?: (nickname: string) => void;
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
  onNicknameChange,
  onUpdateClientConfig,
  onStartPractice,
  onCreateRoom,
  onJoinRoom,
  onDismissInvite,
  onReconnect,
  onDismissReconnect,
}: HomeScreenProps) {
  const [nickname, setNickname] = useState(initialNickname);
  const [nameSavedHint, setNameSavedHint] = useState(false);
  const [roomCode, setRoomCode] = useState(inviteRoomCode ?? '');
  const [showScanner, setShowScanner] = useState(false);
  const [showMatchConfig, setShowMatchConfig] = useState(false);
  const [tickRateHz, setTickRateHz] = useState(DEFAULT_TICK_RATE_HZ);
  const [snapshotRateHz, setSnapshotRateHz] = useState(DEFAULT_SNAPSHOT_RATE_HZ);
  const [matchDurationMs, setMatchDurationMs] = useState(DEFAULT_MATCH_DURATION_MS);
  const [practiceSlot, setPracticeSlot] = useState<PlayerSlot>(0);
  const [botDifficulty, setBotDifficulty] = useState<BotDifficulty>('medium');

  useEffect(() => {
    setNickname(initialNickname);
  }, [initialNickname]);

  useEffect(() => {
    if (inviteRoomCode) {
      setRoomCode(inviteRoomCode);
    }
  }, [inviteRoomCode]);

  const handleNicknameInput = (value: string) => {
    setNickname(value);
    onNicknameChange?.(value);
    if (value.trim()) {
      setNameSavedHint(true);
    }
  };

  const handleNicknameBlur = () => {
    const trimmed = nickname.trim().slice(0, 16);
    if (trimmed) {
      setNickname(trimmed);
      onNicknameChange?.(trimmed);
      setNameSavedHint(true);
    } else {
      setNickname(initialNickname || 'Striker');
    }
  };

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
        <div className="brand-hero">
          <div className="brand-hero-copy">
            <span className="pill">LEGO EDITION • 1v1 MULTIPLAYER &amp; AI BOT</span>
            <h1>HEAD BALL ARENA</h1>
            <p className="subtitle">
              Real-time server-authoritative 1v1 football in {Math.round(matchDurationMs / 1000)}s matches as custom{' '}
              <strong>LEGO Messi #10</strong> &amp; <strong>LEGO Ronaldo #7</strong>.
            </p>
            <div className="feature-pills-grid" aria-label="Game Features">
              <span className="feature-pill">⚡ 60 Hz Physics</span>
              <span className="feature-pill">🌐 150ms+ Lag Sync</span>
              <span className="feature-pill">📷 QR Invite &amp; Scan</span>
              <span className="feature-pill">🤖 3-Level AI Bot</span>
              <span className="feature-pill">📱 Touch &amp; Auto-Rotate</span>
              <span className="feature-pill">🔄 15s Reconnect</span>
            </div>
          </div>

          <div className="brand-hero-art">
            <LegoRivalryPoster />
          </div>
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

        <div className="field-group nickname-card">
          <div className="nickname-label-row">
            <label htmlFor="nickname-input">Player Nickname</label>
            <span className="saved-chip">
              {nameSavedHint ? 'Saved locally' : 'Auto-saved in browser'}
            </span>
          </div>
          <input
            id="nickname-input"
            type="text"
            maxLength={16}
            value={nickname}
            onChange={(e) => handleNicknameInput(e.target.value)}
            onBlur={handleNicknameBlur}
            placeholder="Enter your player name"
            disabled={busy}
          />
        </div>

        {/* Section 1: Practice vs AI Bot */}
        <section className="home-section" aria-label="Practice Game">
          <div className="section-header-row">
            <span className="section-tag tag-practice">PRACTICE MODE</span>
            <span className="muted section-sub">Offline 1v1 training vs AI Bot • Instant rematch</span>
          </div>
          <div className="panel-box panel-practice">
            <div className="practice-layout">
              <div className="practice-picker-group">
                <span className="picker-label">Choose Your Star</span>
                <div className="choice-pills-row">
                  <button
                    type="button"
                    className={`choice-card-btn messi ${practiceSlot === 0 ? 'is-selected' : ''}`}
                    onClick={() => setPracticeSlot(0)}
                    disabled={busy}
                  >
                    <PlayerLogo slot={0} size={30} />
                    <span>Messi #10</span>
                  </button>
                  <button
                    type="button"
                    className={`choice-card-btn ronaldo ${practiceSlot === 1 ? 'is-selected' : ''}`}
                    onClick={() => setPracticeSlot(1)}
                    disabled={busy}
                  >
                    <PlayerLogo slot={1} size={30} />
                    <span>Ronaldo #7</span>
                  </button>
                </div>
              </div>

              <div className="practice-picker-group">
                <span className="picker-label">Bot Difficulty</span>
                <div className="choice-pills-row">
                  {(['easy', 'medium', 'hard'] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      className={`diff-pill ${botDifficulty === lvl ? 'is-selected' : ''}`}
                      onClick={() => setBotDifficulty(lvl)}
                      disabled={busy}
                    >
                      {lvl === 'easy' ? 'Easy' : lvl === 'medium' ? 'Medium' : 'Hard'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="practice-cta-wrap">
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
                  Play Practice vs Bot
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Section 2: Public / Online 1v1 Multiplayer */}
        <section className="home-section" aria-label="Public Online Multiplayer">
          <div className="section-header-row">
            <span className="section-tag tag-online">PUBLIC / ONLINE 1v1</span>
            <span className="muted section-sub">Server-authoritative multiplayer via Room Code or QR</span>
          </div>

          <div className="public-actions-grid">
            <form onSubmit={handleCreate} className="panel-box">
              <div className="panel-head">
                <div className="panel-title-row">
                  <h2>Host Match</h2>
                  <span className="mode-badge mode-host">CREATE ROOM</span>
                </div>
                <p className="muted">Create a room and share the 6-char code or QR invite.</p>
              </div>

              <div className="config-toggle-wrap">
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => setShowMatchConfig((v) => !v)}
                >
                  {showMatchConfig
                    ? 'Hide Match Settings'
                    : `Match Settings: ${tickRateHz}Hz • ${Math.round(matchDurationMs / 1000)}s`}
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
              <div className="panel-head">
                <div className="panel-title-row">
                  <h2>Join Match</h2>
                  <span className="mode-badge mode-join">ENTER CODE / QR</span>
                </div>
                <p className="muted">Type a 6-character code or scan an opponent&apos;s QR code.</p>
              </div>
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
              <div className="join-btn-row">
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
                  Scan QR / Upload
                </button>
              </div>
            </form>
          </div>
        </section>

        <div className="instructions-box">
          <h3>Controls &amp; In-Game Tools</h3>
          <div className="controls-list">
            <span><kbd>A</kbd> / <kbd>D</kbd> or <kbd>←</kbd> / <kbd>→</kbd> Move</span>
            <span><kbd>W</kbd> / <kbd>↑</kbd> Jump</span>
            <span><kbd>Space</kbd> / <kbd>K</kbd> Kick</span>
            <span><kbd>F3</kbd> Net Debug &amp; Interp Tuning</span>
          </div>
          <p className="muted small-note">
            In-game HUD includes Touch Controls toggle, Sound FX mute, Live Ping indicator, Fullscreen, and automatic horizontal mode on phones.
          </p>
        </div>
      </div>

      {showScanner && (
        <QrScannerModal onDetected={handleQrDetected} onClose={() => setShowScanner(false)} />
      )}
    </div>
  );
}
