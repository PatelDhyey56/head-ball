import { useState } from 'react';
import type { RoomStateSummary } from '@headball/shared';

interface LobbyScreenProps {
  roomState: RoomStateSummary;
  localSessionId: string;
  onToggleReady: (nextReady: boolean) => void;
  onLeaveRoom: () => void;
}

export function LobbyScreen({
  roomState,
  localSessionId,
  onToggleReady,
  onLeaveRoom,
}: LobbyScreenProps) {
  const [copied, setCopied] = useState(false);

  const player0 = roomState.players.find((p) => p.slot === 0) ?? null;
  const player1 = roomState.players.find((p) => p.slot === 1) ?? null;
  const localPlayer = roomState.players.find((p) => p.sessionId === localSessionId) ?? null;

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(roomState.roomCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const renderSlotCard = (slot: 0 | 1, player: typeof player0) => {
    const isLocal = player?.sessionId === localSessionId;
    const teamLabel = slot === 0 ? 'BLUE TEAM (LEFT)' : 'RED TEAM (RIGHT)';
    const teamClass = slot === 0 ? 'slot-blue' : 'slot-red';

    return (
      <div className={`player-slot-card ${teamClass} ${player ? '' : 'slot-empty'}`}>
        <div className="slot-team">{teamLabel}</div>
        {player ? (
          <>
            <div className="slot-name">
              {player.nickname} {isLocal && <span className="you-tag">YOU</span>}
            </div>
            <div className={`ready-badge ${player.ready ? 'ready-yes' : 'ready-no'}`}>
              {player.ready ? 'READY' : 'NOT READY'}
            </div>
          </>
        ) : (
          <div className="slot-waiting">Waiting for opponent...</div>
        )}
      </div>
    );
  };

  return (
    <div className="screen-center">
      <div className="card lobby-card">
        <div className="lobby-top">
          <div>
            <span className="pill">MATCH LOBBY</span>
            <h1>Share Room Code</h1>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onLeaveRoom}>
            Leave Room
          </button>
        </div>

        <div className="room-code-box">
          <span className="room-code-value" data-testid="room-code">
            {roomState.roomCode}
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopyCode}>
            {copied ? 'Copied!' : 'Copy Code'}
          </button>
        </div>

        <div className="slots-grid">
          {renderSlotCard(0, player0)}
          {renderSlotCard(1, player1)}
        </div>

        <div className="lobby-footer">
          {roomState.players.length < 2 ? (
            <p className="muted">Waiting for a second player to join using code <strong>{roomState.roomCode}</strong>...</p>
          ) : (
            <p className="muted">Both players joined! Press Ready to start the 3-second kickoff countdown.</p>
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
