import { useState, type FormEvent } from 'react';
import { ROOM_CODE_LENGTH, normalizeRoomCode } from '@headball/shared';

interface HomeScreenProps {
  initialNickname: string;
  busy: boolean;
  error: string | null;
  storedReconnectCode: string | null;
  onCreateRoom: (nickname: string) => void;
  onJoinRoom: (roomCode: string, nickname: string) => void;
  onReconnect: () => void;
  onDismissReconnect: () => void;
}

export function HomeScreen({
  initialNickname,
  busy,
  error,
  storedReconnectCode,
  onCreateRoom,
  onJoinRoom,
  onReconnect,
  onDismissReconnect,
}: HomeScreenProps) {
  const [nickname, setNickname] = useState(initialNickname);
  const [roomCode, setRoomCode] = useState('');

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    onCreateRoom(nickname);
  };

  const handleJoin = (e: FormEvent) => {
    e.preventDefault();
    onJoinRoom(roomCode, nickname);
  };

  return (
    <div className="screen-center">
      <div className="card home-card">
        <div className="brand-header">
          <span className="pill">1v1 AUTHORITATIVE MULTIPLAYER</span>
          <h1>HEAD BALL ARENA</h1>
          <p className="subtitle">
            Score more goals in 90 seconds. Big heads, crisp physics, real-time multiplayer.
          </p>
        </div>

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
          <form onSubmit={handleCreate} className="panel-box">
            <h2>Create Match</h2>
            <p className="muted">Generate a private 6-character room code and invite a friend.</p>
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
            <button
              type="submit"
              className="btn btn-secondary btn-full"
              disabled={busy || roomCode.length < ROOM_CODE_LENGTH}
            >
              {busy ? 'Joining...' : 'Join Room'}
            </button>
          </form>
        </div>

        <div className="instructions-box">
          <h3>Controls</h3>
          <div className="controls-list">
            <span><kbd>A</kbd> / <kbd>D</kbd> or <kbd>←</kbd> / <kbd>→</kbd> Move</span>
            <span><kbd>W</kbd> / <kbd>↑</kbd> / <kbd>Space</kbd> Jump</span>
            <span><kbd>K</kbd> Kick</span>
            <span><kbd>F3</kbd> Debug Overlay</span>
          </div>
          <p className="muted small-note">
            Touch controls are built in for mobile devices.
          </p>
        </div>
      </div>
    </div>
  );
}
