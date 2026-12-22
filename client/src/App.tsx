import { useEffect, useMemo, useRef, useState } from 'react';
import type { RoomStateSummary, ServerEvent, WorldSnapshot } from '@headball/shared';
import { GameView } from './components/GameView.js';
import { HomeScreen } from './components/HomeScreen.js';
import { LobbyScreen } from './components/LobbyScreen.js';
import { SoundSynthesizer } from './game/SoundSynthesizer.js';
import { ColyseusTransportAdapter } from './network/ColyseusAdapter.js';

export function App() {
  const transport = useMemo(() => new ColyseusTransportAdapter(), []);
  const sound = useMemo(() => new SoundSynthesizer(), []);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [roomState, setRoomState] = useState<RoomStateSummary | null>(null);
  const [latestSnapshot, setLatestSnapshot] = useState<WorldSnapshot | null>(null);
  const [latestEvent, setLatestEvent] = useState<ServerEvent | null>(null);
  const [rttMs, setRttMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [storedReconnect, setStoredReconnect] = useState<{ roomCode: string } | null>(() =>
    transport.hasStoredSession()
  );

  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = sessionId;

  useEffect(() => {
    transport.setHandlers({
      onStateChange: (nextState) => {
        setRoomState(nextState);
      },
      onSnapshot: (snapshot) => {
        setLatestSnapshot(snapshot);
      },
      onEvent: (event) => {
        setLatestEvent(event);
      },
      onPong: (pong) => {
        const measured = Math.max(0, Math.round(performance.now() - pong.clientTime));
        setRttMs(measured);
      },
      onError: (msg) => {
        setError(msg);
      },
      onDisconnect: (_code, reason) => {
        setSessionId(null);
        setRoomState(null);
        setLatestSnapshot(null);
        setLatestEvent(null);
        setStoredReconnect(transport.hasStoredSession());
        if (reason !== 'Left room') {
          setError('Connection to match lost. You can reconnect if the grace window is active.');
        }
      },
    });
  }, [transport]);

  // Periodic RTT ping while connected to a room
  useEffect(() => {
    if (!sessionId) return;
    const interval = window.setInterval(() => {
      transport.sendPing(performance.now());
    }, 1000);
    return () => window.clearInterval(interval);
  }, [sessionId, transport]);

  const handleCreateRoom = async (nickname: string) => {
    setBusy(true);
    setError(null);
    sound.resetEventCache();
    try {
      const info = await transport.createRoom(nickname);
      setSessionId(info.sessionId);
      setStoredReconnect(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create room.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinRoom = async (code: string, nickname: string) => {
    setBusy(true);
    setError(null);
    sound.resetEventCache();
    try {
      const info = await transport.joinRoomByCode(code, nickname);
      setSessionId(info.sessionId);
      setStoredReconnect(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to join room.');
    } finally {
      setBusy(false);
    }
  };

  const handleReconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const info = await transport.reconnectStoredSession();
      if (!info) {
        setError('Previous match session expired or is no longer available.');
        setStoredReconnect(null);
      } else {
        setSessionId(info.sessionId);
        setStoredReconnect(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reconnect failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleLeaveRoom = async () => {
    await transport.leave(true);
    setSessionId(null);
    setRoomState(null);
    setLatestSnapshot(null);
    setLatestEvent(null);
    setStoredReconnect(null);
  };

  if (!sessionId || !roomState) {
    return (
      <HomeScreen
        initialNickname="Striker"
        busy={busy}
        error={error}
        storedReconnectCode={storedReconnect?.roomCode ?? null}
        onCreateRoom={handleCreateRoom}
        onJoinRoom={handleJoinRoom}
        onReconnect={handleReconnect}
        onDismissReconnect={() => {
          transport.clearStoredSession();
          setStoredReconnect(null);
        }}
      />
    );
  }

  if (roomState.phase === 'WAITING') {
    return (
      <LobbyScreen
        roomState={roomState}
        localSessionId={sessionId}
        onToggleReady={(ready) => transport.sendReady(ready)}
        onLeaveRoom={handleLeaveRoom}
      />
    );
  }

  return (
    <GameView
      transport={transport}
      sound={sound}
      roomState={roomState}
      localSessionId={sessionId}
      latestSnapshot={latestSnapshot}
      latestEvent={latestEvent}
      rttMs={rttMs}
      onRequestRematch={(req) => transport.sendRematch(req)}
      onLeaveRoom={handleLeaveRoom}
    />
  );
}
