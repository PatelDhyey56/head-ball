import { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import type { RoomStateSummary } from '@headball/shared';
import { buildRoomInviteUrl } from '../utils/qrInvite.js';
import { PlayerLogo } from './PlayerLogo.js';

interface LobbyScreenProps {
  roomState: RoomStateSummary;
  localSessionId: string;
  rttMs: number | null;
  onToggleReady: (nextReady: boolean) => void;
  onLeaveRoom: () => void;
}

export function LobbyScreen({
  roomState,
  localSessionId,
  rttMs,
  onToggleReady,
  onLeaveRoom,
}: LobbyScreenProps) {
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  const player0 = roomState.players.find((p) => p.slot === 0) ?? null;
  const player1 = roomState.players.find((p) => p.slot === 1) ?? null;
  const localPlayer = roomState.players.find((p) => p.sessionId === localSessionId) ?? null;

  const inviteUrl = useMemo(() => buildRoomInviteUrl(roomState.roomCode), [roomState.roomCode]);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(inviteUrl, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [inviteUrl]);

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(roomState.roomCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setCopiedCode(false);
    }
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setCopiedLink(false);
    }
  };

  const renderSlotCard = (slot: 0 | 1, player: typeof player0) => {
    const isLocal = player?.sessionId === localSessionId;
    const teamLabel = slot === 0 ? 'BLUE • MESSI #10' : 'RED • RONALDO #7';
    const goalSideLabel = slot === 0 ? 'Defends Left Goal' : 'Defends Right Goal';
    const teamClass = slot === 0 ? 'slot-blue' : 'slot-red';

    return (
      <div className={`player-slot-card ${teamClass} ${player ? '' : 'slot-empty'} ${isLocal ? 'slot-is-you' : ''}`}>
        <div className="slot-header-row">
          <PlayerLogo slot={slot} size={40} />
          <div className="slot-team-meta">
            <div className="slot-team">{teamLabel}</div>
            <div className="slot-goal-side">{goalSideLabel}</div>
          </div>
        </div>
        {player ? (
          <div className="slot-player-footer">
            <div className="slot-name">
              <span className="slot-name-text">{player.nickname}</span>
              {isLocal && <span className="you-tag">YOU</span>}
            </div>
            <div className={`ready-badge ${player.ready ? 'ready-yes' : 'ready-no'}`}>
              {player.ready ? 'READY' : 'NOT READY'}
            </div>
          </div>
        ) : (
          <div className="slot-waiting">Waiting for opponent to join...</div>
        )}
      </div>
    );
  };

  const joinedCount = roomState.players.length;
  const readyCount = roomState.players.filter((p) => p.ready).length;

  return (
    <div className="screen-center">
      <div className="card lobby-card">
        <div className="lobby-top">
          <div>
            <span className="pill">
              MATCH LOBBY • {roomState.tickRateHz} Hz TICK • {roomState.snapshotRateHz} Hz SNAP •{' '}
              {Math.round(roomState.timeRemainingMs / 1000)}s
            </span>
            <h1>Pre-Match Lobby</h1>
          </div>
          <div className="lobby-top-actions">
            <span
              className={`ping-pill ${
                rttMs !== null && rttMs > 220
                  ? 'ping-poor'
                  : rttMs !== null && rttMs > 110
                    ? 'ping-warn'
                    : 'ping-good'
              }`}
              data-testid="ping-indicator"
              title="Live connection latency (RTT)"
            >
              <span className="ping-dot" aria-hidden="true" />
              PING {rttMs !== null ? `${rttMs}ms` : '--'}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onLeaveRoom}>
              Leave Room
            </button>
          </div>
        </div>

        <div className="lobby-steps-bar" aria-label="Match Setup Steps">
          <span className={`lobby-step ${joinedCount >= 1 ? 'is-done' : ''}`}>1. Room Open</span>
          <span className={`lobby-step ${joinedCount === 2 ? 'is-done' : 'is-active'}`}>
            2. Opponent Joined ({joinedCount}/2)
          </span>
          <span className={`lobby-step ${readyCount === 2 ? 'is-done' : joinedCount === 2 ? 'is-active' : ''}`}>
            3. Ready Up ({readyCount}/2)
          </span>
        </div>

        <div className="lobby-invite-panel">
          {qrDataUrl && (
            <div className="qr-code-box">
              <div className="qr-img-frame">
                <img
                  src={qrDataUrl}
                  alt={`QR code to join room ${roomState.roomCode}`}
                  className="qr-code-img"
                  data-testid="room-qr"
                />
              </div>
              <span className="qr-caption">Scan with phone camera</span>
            </div>
          )}

          <div className="room-code-box">
            <span className="room-code-label">SHARE ROOM CODE</span>
            <span className="room-code-value" data-testid="room-code">
              {roomState.roomCode}
            </span>
            <div className="room-copy-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopyCode}>
                {copiedCode ? 'Code Copied!' : 'Copy Code'}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopyLink}>
                {copiedLink ? 'Link Copied!' : 'Copy Link'}
              </button>
            </div>
          </div>
        </div>

        <div className="slots-grid">
          {renderSlotCard(0, player0)}
          {renderSlotCard(1, player1)}
        </div>

        <div className="lobby-features-strip" aria-label="Available Match Features">
          <span>🎮 Move <kbd>A</kbd>/<kbd>D</kbd> • Jump <kbd>W</kbd> • Kick <kbd>Space</kbd></span>
          <span>📱 Touch &amp; Fullscreen in HUD</span>
          <span>📊 <kbd>F3</kbd> Net/FPS Debug</span>
          <span>🔄 15s Auto-Reconnect</span>
        </div>

        <div className="lobby-footer">
          {roomState.players.length < 2 ? (
            <p className="muted">
              Scan the QR code or share <strong>{roomState.roomCode}</strong> so your opponent can join.
            </p>
          ) : (
            <p className="muted">Both players joined! Press Ready Up to start the 3-second kickoff countdown.</p>
          )}

          {localPlayer && (
            <button
              type="button"
              className={`btn btn-full ${localPlayer.ready ? 'btn-secondary' : 'btn-primary'}`}
              onClick={() => onToggleReady(!localPlayer.ready)}
            >
              {localPlayer.ready ? 'Cancel Ready' : 'Ready Up'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
