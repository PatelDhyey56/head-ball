import { useEffect, useMemo, useRef, useState } from 'react';
import {
  SNAPSHOT_INTERPOLATION_DELAY_MS,
  ensureRapierInitialized,
  type PlayerSlot,
  type RoomCreateConfig,
  type RoomStateSummary,
  type WorldSnapshot,
} from '@headball/shared';
import { GameView, type RealtimeSink } from './components/GameView.js';
import { HomeScreen, type ClientRuntimeConfig } from './components/HomeScreen.js';
import { LobbyScreen } from './components/LobbyScreen.js';
import { LocalPracticeTransport, type BotDifficulty } from './game/LocalPracticeTransport.js';
import { SoundSynthesizer } from './game/SoundSynthesizer.js';
import { UdpTransportAdapter } from './network/UdpTransportAdapter.js';
import type { GameTransport, TransportHandlers } from './network/TransportAdapter.js';
import {
  clearRoomCodeFromUrl,
  loadSavedNickname,
  readInitialRoomCodeFromUrl,
  saveNickname,
} from './utils/qrInvite.js';

function getHudSignature(s: WorldSnapshot): string {
  const clockSec = Math.max(0, Math.ceil(s.timeRemainingMs / 1000));
  const cdSec = s.countdownMs > 0 ? Math.ceil(s.countdownMs / 1000) : 0;
  return `${s.phase}|${s.pausedForDisconnect}|${s.scores[0]}:${s.scores[1]}|${clockSec}|${cdSec}`;
}

function readEnvPositiveInt(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function App() {
  const onlineTransport = useMemo(() => new UdpTransportAdapter(), []);
  const practiceTransport = useMemo(() => new LocalPracticeTransport(), []);
  const sound = useMemo(() => new SoundSynthesizer(), []);

  const [matchMode, setMatchMode] = useState<'online' | 'practice'>('online');
  const activeTransport: GameTransport =
    matchMode === 'practice' ? practiceTransport : onlineTransport;

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [roomState, setRoomState] = useState<RoomStateSummary | null>(null);
  const [hudSnapshot, setHudSnapshot] = useState<WorldSnapshot | null>(null);
  const [hudRttMs, setHudRttMs] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clientConfig, setClientConfig] = useState<ClientRuntimeConfig>(() => ({
    targetFps: readEnvPositiveInt(import.meta.env.VITE_TARGET_FPS),
    interpDelayMs:
      readEnvPositiveInt(import.meta.env.VITE_INTERP_DELAY_MS) ?? SNAPSHOT_INTERPOLATION_DELAY_MS,
  }));
  const [savedNickname, setSavedNickname] = useState<string>(() => loadSavedNickname('Striker'));
  const [inviteRoomCode, setInviteRoomCode] = useState<string | null>(() => readInitialRoomCodeFromUrl());
  const [storedReconnect, setStoredReconnect] = useState<{ roomCode: string } | null>(() =>
    onlineTransport.hasStoredSession()
  );

  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = sessionId;
  const realtimeSinkRef = useRef<RealtimeSink | null>(null);
  const lastHudSigRef = useRef<string>('');
  const lastHudRttAtRef = useRef<number>(0);

  // Pre-warm shared Rapier 2D WASM physics for zero-delay client rollback & practice mode
  useEffect(() => {
    void ensureRapierInitialized();
  }, []);

  useEffect(() => {
    const handlers: TransportHandlers = {
      onStateChange: (nextState) => {
        setRoomState(nextState);
      },
      onSnapshot: (snapshot) => {
        realtimeSinkRef.current?.onSnapshot(snapshot);
        const nextSig = getHudSignature(snapshot);
        if (nextSig !== lastHudSigRef.current) {
          lastHudSigRef.current = nextSig;
          setHudSnapshot(snapshot);
        }
      },
      onEvent: (event) => {
        realtimeSinkRef.current?.onEvent(event);
      },
      onPong: (pong) => {
        const now = performance.now();
        const measured = Math.max(0, Math.round(now - pong.clientTime));
        realtimeSinkRef.current?.onPong(pong);
        setHudRttMs((prev) => {
          if (prev === null || Math.abs(prev - measured) >= 8 || now - lastHudRttAtRef.current >= 750) {
            lastHudRttAtRef.current = now;
            return measured;
          }
          return prev;
        });
      },
      onError: (msg) => {
        setError(msg);
      },
      onDisconnect: (_code, reason) => {
        setSessionId(null);
        setRoomState(null);
        lastHudSigRef.current = '';
        setHudSnapshot(null);
        setHudRttMs(null);
        setStoredReconnect(onlineTransport.hasStoredSession());
        if (reason !== 'Left room') {
          setError('Connection to match lost. You can reconnect if the grace window is active.');
        }
      },
    };
    onlineTransport.setHandlers(handlers);
    practiceTransport.setHandlers(handlers);
  }, [onlineTransport, practiceTransport]);

  // Measure RTT immediately on join and every 250ms while connected
  useEffect(() => {
    if (!sessionId) return;
    activeTransport.sendPing(performance.now());
    const interval = window.setInterval(() => {
      activeTransport.sendPing(performance.now());
    }, 250);
    return () => window.clearInterval(interval);
  }, [sessionId, activeTransport]);

  const handleNicknameChange = (nextNickname: string) => {
    setSavedNickname(nextNickname);
    saveNickname(nextNickname);
  };

  const handleStartPractice = (
    nickname: string,
    playerSlot: PlayerSlot,
    difficulty: BotDifficulty,
    roomConfig?: RoomCreateConfig
  ) => {
    setError(null);
    sound.resetEventCache();
    saveNickname(nickname);
    setSavedNickname(loadSavedNickname('Striker'));
    clearRoomCodeFromUrl();
    setInviteRoomCode(null);
    setMatchMode('practice');
    const info = practiceTransport.startPractice({
      nickname,
      playerSlot,
      difficulty,
      matchDurationMs: roomConfig?.matchDurationMs,
      tickRateHz: roomConfig?.tickRateHz,
      snapshotRateHz: roomConfig?.snapshotRateHz,
    });
    setSessionId(info.sessionId);
  };

  const handleCreateRoom = async (nickname: string, roomConfig?: RoomCreateConfig) => {
    setBusy(true);
    setError(null);
    sound.resetEventCache();
    saveNickname(nickname);
    setSavedNickname(loadSavedNickname('Striker'));
    clearRoomCodeFromUrl();
    setInviteRoomCode(null);
    setMatchMode('online');
    try {
      const info = await onlineTransport.createRoom(nickname, roomConfig);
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
    saveNickname(nickname);
    setSavedNickname(loadSavedNickname('Striker'));
    clearRoomCodeFromUrl();
    setInviteRoomCode(null);
    setMatchMode('online');
    try {
      const info = await onlineTransport.joinRoomByCode(code, nickname);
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
    setMatchMode('online');
    try {
      const info = await onlineTransport.reconnectStoredSession();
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
    await activeTransport.leave(true);
    setSessionId(null);
    setRoomState(null);
    lastHudSigRef.current = '';
    setHudSnapshot(null);
    setHudRttMs(null);
    setStoredReconnect(onlineTransport.hasStoredSession());
  };

  if (!sessionId || !roomState) {
    return (
      <HomeScreen
        initialNickname={savedNickname}
        inviteRoomCode={inviteRoomCode}
        busy={busy}
        error={error}
        storedReconnectCode={storedReconnect?.roomCode ?? null}
        clientConfig={clientConfig}
        onNicknameChange={handleNicknameChange}
        onUpdateClientConfig={(patch) => setClientConfig((prev) => ({ ...prev, ...patch }))}
        onStartPractice={handleStartPractice}
        onCreateRoom={handleCreateRoom}
        onJoinRoom={handleJoinRoom}
        onDismissInvite={() => {
          clearRoomCodeFromUrl();
          setInviteRoomCode(null);
        }}
        onReconnect={handleReconnect}
        onDismissReconnect={() => {
          onlineTransport.clearStoredSession();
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
        rttMs={hudRttMs}
        onToggleReady={(ready) => activeTransport.sendReady(ready)}
        onLeaveRoom={handleLeaveRoom}
      />
    );
  }

  return (
    <GameView
      transport={activeTransport}
      sound={sound}
      roomState={roomState}
      localSessionId={sessionId}
      hudSnapshot={hudSnapshot}
      hudRttMs={hudRttMs}
      clientConfig={clientConfig}
      onUpdateClientConfig={(patch) => setClientConfig((prev) => ({ ...prev, ...patch }))}
      realtimeSinkRef={realtimeSinkRef}
      onRequestRematch={(req) => activeTransport.sendRematch(req)}
      onLeaveRoom={handleLeaveRoom}
    />
  );
}
