# Head Ball Arena — Frontend & Backend Gameplay, Communication & Internals

This document explains how **Head Ball Arena** works end-to-end across the frontend, backend, and shared package: how events and data flow between client and server, how both sides process gameplay internally, and why each technology in the stack was chosen.

---

## 1. High-Level Architecture & Dual-Mode Design

The project is an npm-workspaces monorepo split into three packages:

| Package | Path | Role |
|---|---|---|
| `@headball/shared` | `shared/` | Shared constants, TypeScript protocol contracts, input validation, room code utilities, deterministic player kinematics (`stepPlayerKinematics`, `computeKickImpulse`), and the shared Rapier 2D `PhysicsWorld`. |
| `@headball/server` | `server/` | Authoritative multiplayer backend: Express HTTP endpoints, `/ws` signaling & room lifecycle (`RoomManager` / `MatchRoom`), native `node:dgram` UDP server (`NativeUdpServer`), `werift` WebRTC UDP bridge (`WebRtcUdpBridge`), `MatchEngine`, and server-side `PhysicsWorld` (Rapier 2D WASM). |
| `@headball/client` | `client/` | Browser client: React 19 UI shell, `UdpTransportAdapter` (`RTCPeerConnection` unreliable/unordered UDP DataChannel + `/ws` signaling) / `LocalPracticeTransport`, Phaser 3 `HeadBallScene`, `RollbackPredictor`, `SnapshotBuffer`, `ClockSync`, and Web Audio `SoundSynthesizer`. |

```mermaid
flowchart LR
    subgraph Client["Frontend (Browser)"]
        React["React UI (Home / Lobby / GameView HUD)"]
        Sink["RealtimeSink Ref (Zero React Rerender)"]
        Scene["Phaser 3 HeadBallScene"]
        RB["RollbackPredictor (Local + Ball)"]
        SB["SnapshotBuffer (Opponent + Pause)"]
        Clock["ClockSync (NTP RTT / Tick Est.)"]
        Transport["GameTransport (UdpTransportAdapter / LocalPractice)"]
    end

    subgraph Shared["@headball/shared"]
        Proto["protocol.ts, udpCodec.ts, telemetry.ts"]
        Kin["simulation.ts & PhysicsWorld.ts"]
    end

    subgraph Server["Backend (Node.js)"]
        Express["Express HTTP + /ws Signaling"]
        Udp["NativeUdpServer (dgram) + WebRtcUdpBridge (werift)"]
        Room["MatchRoom + RoomManager"]
        Engine["MatchEngine (60 Hz Loop)"]
        ServerPhys["PhysicsWorld (Shared Rapier 2D)"]
    end

    React <--> Transport
    Transport -->|"Snapshots, Events, Pong"| Sink
    Sink --> Scene
    Scene --> RB
    Scene --> SB
    Scene --> Clock
    Transport <-- "Unreliable UDP (RTCDataChannel)" --> Udp
    Transport <-- "WS Signaling & Reliable Control" --> Express
    Udp --> Room
    Express --> Room
    React -->|"HTTP GET (Room Resolve)"| Express
    Room --> Engine
    Engine --> ServerPhys
    RB -. "Exact same physics" .-> Kin
    ServerPhys -. "Exact same physics" .-> Kin
```

### Dual-Mode Transport Boundary (`TransportAdapter.ts`)
All UI and Phaser game code communicate strictly through the `GameTransport` interface (`client/src/network/TransportAdapter.ts`):
* **Public / Online 1v1 (`UdpTransportAdapter`):** Connects via `/ws` signaling + browser WebRTC unreliable/unordered UDP (`RTCDataChannel('udp', { ordered: false, maxRetransmits: 0 })`) to the authoritative Node.js backend (`NativeUdpServer` also accepts raw `node:dgram` UDP clients).
* **Practice vs Bot (`LocalPracticeTransport`):** Runs 100% offline inside the browser with zero backend connection, using the exact same shared `PhysicsWorld` (Rapier 2D WASM) and an Easy/Medium/Hard AI bot.

---

## 2. How Frontend & Backend Communicate

### 2.1 Endpoint Resolution & Environment Configuration
* **Configuration (`server/src/config.ts`, `client/vite.config.ts`, `client/src/network/UdpTransportAdapter.ts`):**
  * Backend reads `BACKEND_HOST` (default `0.0.0.0`), `BACKEND_PORT` (default `2567`), `UDP_HOST` (defaults to `BACKEND_HOST`), `UDP_PORT` (default `2568`), and optional `ICE_SERVERS`, prioritizing explicit shell env vars over root `.env`.
  * Vite loads root `.env` (`envDir: '..'`) for `FRONTEND_HOST`, `FRONTEND_PORT` (default `5173`), `FRONTEND_PREVIEW_PORT` (default `4173`), and `BACKEND_HOST` / `BACKEND_PORT`, proxying `/api`, `/health`, and `/ws`.
  * `UdpTransportAdapter.resolveEndpoints()` routes dev/preview HTTP & `/ws` connections to `VITE_BACKEND_HOST` (or active `window.location.hostname`) on `VITE_BACKEND_PORT`, and uses same-origin in production hosting.
* **CORS & Private Network Access (`server/src/index.ts`):**
  * Express routes (`/health`, `/api/rooms/:code`) and `/ws` origin checks enforce `CLIENT_ORIGIN`, allow same-hostname cross-port calls (e.g. `:5173` → `:2567`), and reply with `Access-Control-Allow-Private-Network: true` for Chromium LAN preflights.

### 2.2 Communication Channels & Payloads

Frontend and backend use **three complementary channels** so signaling/lifecycle, room metadata, and high-frequency physics never block each other:

#### Channel A — HTTP REST (`Express`)
| Endpoint | Direction | Purpose |
|---|---|---|
| `GET /health` | Client / Probe → Server | Returns `{ status: 'ok', transport: 'udp+webrtc', activeRooms, tickRateHz, snapshotRateHz, udpHost, udpPort, matchDurationMs, reconnectGraceSeconds }`. |
| `GET /api/rooms/:code` | Client → Server | Validates the 6-character code (`RoomRegistry.resolve`) and returns `{ roomId, roomCode }`, or `400/404/409/410` with `{ code, message }`. |

#### Channel B — Reliable `/ws` Signaling & Room Lifecycle (`RoomManager.ts`, `MatchRoom.ts`)
Handles `CREATE_ROOM`, `JOIN_ROOM`, `RECONNECT_ROOM`, `READY`, `REMATCH`, `RESYNC`, `CONFIG`, `LEAVE`, WebRTC SDP/ICE signaling (`RTC_OFFER`, `RTC_ANSWER`, `RTC_ICE`), `ROOM_STATE` broadcasts, and guaranteed delivery for critical events (`MATCH_STARTED`, `GOAL_SCORED`, `MATCH_ENDED`). Fallback UDP payloads flow here only until the UDP channel opens or if blocked by firewall.

#### Channel C — Unreliable Unordered UDP (`NativeUdpServer.ts` `node:dgram` & `WebRtcUdpBridge.ts` `RTCDataChannel`, `udpCodec.ts`)

**Client → Server (`UdpWirePacket` / `ControlClientMessage` fallback):**

| Message | Payload | When Sent |
|---|---|---|
| `input` | `{ seq, move (-1\|0\|1), jump, kick, clientTime, targetTick?, viewTick?, jumpActionId?, kickActionId?, recentActions? }` | Coalesced continuous control state sent during `PLAYING`, carrying optional discrete action IDs and up to 3 redundant recent actions (`recentActions`) for UDP loss tolerance. |
| `action` | `{ actionId, type ('KICK' \| 'JUMP_PRESS'), clientTime, clientTick?, viewTick? }` | Sent immediately on kick/jump rising edges; deduplicated by `actionId` on server. |
| `ready` | `{ ready: boolean }` | In `LobbyScreen` when toggling `READY` / `NOT READY`. |
| `rematch` | `{ request: boolean }` | On post-match `ENDED` modal to request/cancel rematch (`2/2`). |
| `ping` | `{ clientTime }` | Immediately on join and every `250 ms` while connected (`App.tsx`). |
| `resync` | *(empty)* | Requests an immediate authoritative `snapshot`. |
| `config` | `{ snapshotRateHz }` | Runtime tuning from the `F3` Debug Overlay (`10` to `tickRateHz`). |

**Server → Client (`SERVER_MESSAGES`):**

| Message | Payload | When Sent |
|---|---|---|
| `snapshot` | `{ tick, serverTime, phase, timeRemainingMs, countdownMs, scores, players, ball, pausedForDisconnect, simTelemetry? }` | Tick-aligned at `SNAPSHOT_RATE_HZ` (`30 Hz` default, or `60 Hz` UDP-only between intervals when no manual override is set) and immediately on critical transitions (kickoff, goal, disconnect pause, match end, reconnect). Includes server simulation debt, overload, and kick fairness counters in `simTelemetry`. |
| `event` | `MATCH_STARTED \| BALL_KICKED \| PLAYER_JUMPED \| GOAL_SCORED \| MATCH_ENDED` | Broadcast immediately on the tick the event occurs, each carrying a unique monotonic `id` for audio/VFX deduplication. |
| `pong` | `{ clientTime, serverReceiveTime, serverTime, serverTick }` | NTP-style 4-timestamp reply to `ping` for `ClockSync` RTT, variance, and clock offset calibration. |

### 2.3 Full Match Lifecycle Flow

```mermaid
sequenceDiagram
    participant P1 as Player 1 (Browser)
    participant S as Backend (Express + MatchRoom + UDP)
    participant P2 as Player 2 (Browser)

    P1->>S: WS CREATE_ROOM { nickname }
    S-->>P1: WS ROOM_JOINED { roomCode: "ABC234", udpToken, udpPort, iceServers }
    P1<-->S: WS RTC_OFFER / RTC_ANSWER / RTC_ICE -> WebRTC Unreliable UDP Open

    P2->>S: GET /api/rooms/ABC234 -> { roomId, roomCode }
    P2->>S: WS JOIN_ROOM { roomCode, nickname }
    P2<-->S: WS RTC_OFFER / RTC_ANSWER / RTC_ICE -> WebRTC Unreliable UDP Open

    P1->>S: WS READY { ready: true }
    P2->>S: WS READY { ready: true }
    Note over S: Both ready -> start 3s COUNTDOWN
    S-->>P1: WS ROOM_STATE + UDP SNAPSHOT (COUNTDOWN)
    S-->>P2: WS ROOM_STATE + UDP SNAPSHOT (COUNTDOWN)

    Note over S: Countdown hits 0 -> phase = PLAYING
    S-->>P1: WS EVENT MATCH_STARTED + UDP SNAPSHOT
    S-->>P2: WS EVENT MATCH_STARTED + UDP SNAPSHOT

    loop 60 Hz Simulation / 30 Hz Snapshots (UDP)
        P1->>S: UDP INPUT / ACTION { seq, actionId, move, jump, viewTick }
        P2->>S: UDP INPUT / ACTION { seq, actionId, move, jump, viewTick }
        S-->>P1: UDP SNAPSHOT { tick, ackSeq, players, ball, simTelemetry }
        S-->>P2: UDP SNAPSHOT { tick, ackSeq, players, ball, simTelemetry }
    end

    Note over S: Ball crosses goal line inside sensor
    S-->>P1: WS Reliable EVENT GOAL_SCORED + UDP SNAPSHOT (GOAL_PAUSE 2s)
    S-->>P2: WS Reliable EVENT GOAL_SCORED + UDP SNAPSHOT (GOAL_PAUSE 2s)
    Note over S: After 2s pause -> reset positions, resume PLAYING

    Note over S: Match clock reaches 0 (or disconnect grace expires)
    S-->>P1: WS Reliable EVENT MATCH_ENDED + UDP SNAPSHOT (ENDED)
    S-->>P2: WS Reliable EVENT MATCH_ENDED + UDP SNAPSHOT (ENDED)
```

---

## 3. How the Backend Works Internally

### 3.1 Room Lifecycle & Reconnect Grace (`RoomManager.ts`, `MatchRoom.ts`, `roomRegistry.ts`)
1. **Creation & Auth:** `MatchRoom` allocates a 6-character unambiguous room code in `roomRegistry` (excluding confusing chars like `0/O/1/I`), enforces a 2-player cap, initializes Rapier 2D WASM, registers both `NativeUdpServer` (`udpToken`) and `WebRtcUdpBridge` handlers, and creates a `MatchEngine`.
2. **Joining:** `joinPlayer()` ensures the room is `WAITING`, not expired (`waitingRoomTtlMs`), under 2 players, and matches `roomCode`. It assigns Slot `0` (Messi Blue) or Slot `1` (Ronaldo Red) and returns private `reconnectionToken` and `udpToken` credentials.
3. **Disconnect vs. Forfeit (`handlePlayerDisconnect`):**
   * **Waiting room:** Removes player and resets remaining player's `ready` flag.
   * **Intentional leave (`consented = true`) during match:** Immediately calls `engine.forfeit()`, reliably broadcasts `MATCH_ENDED` (`reason: 'FORFEIT'`), and ends the match.
   * **Unexpected drop (`consented = false`):** Pauses the match (`pausedForDisconnect = true`), starts a `15s` grace timer, and if the client reconnects using its `reconnectionToken`, rebinds UDP and resumes seamlessly with an immediate full `snapshot`; otherwise awards `FORFEIT` victory when grace expires.

### 3.2 Authoritative Simulation Loop (`MatchRoom.ts`, `MatchEngine.ts`)
1. **Fixed 60 Hz Accumulator with Debt Protection:** `MatchRoom.startSimulationLoop()` runs on a high-frequency interval (`~8 ms` at 60 Hz) accumulating `performance.now()` wall time and stepping `engine.stepTick()` in exact `16.67 ms` increments, bounded to `MAX_SIMULATION_STEPS_PER_FRAME = 5` steps per cycle while retaining bounded debt up to `MAX_SIMULATION_DEBT_MS = 500 ms` so transient spikes catch up across 2–3 iterations instead of losing simulation time. Sustained debt >= `SIMULATION_DEBT_WARN_MS` (`85 ms`) increments `overloadCount`, logs warnings, and exports `tickDurationMs`, `loopLatenessMs`, `debtMs`, `stepsPerIteration`, and `droppedTicks` via `simTelemetry`.
2. **Coalesced Continuous Input & Deduplicated Discrete Actions (`MatchEngine.acceptInput`, `MatchEngine.acceptAction`):**
   * Continuous `PLAYER_INPUT` validates via `validatePlayerInput()`, enforces burst-tolerant rate limiting (`MAX_INPUT_RATE_PER_SEC = 240`), rejects duplicate/stale `seq <= lastAckSeq`, and **coalesces superseded movement states** to the newest valid intent without replaying obsolete movements on delayed TCP bursts, expiring held controls after `INPUT_TIMEOUT_MS = 500 ms`.
   * Discrete `PLAYER_ACTION` (`KICK` / `JUMP_PRESS`) validates via `validatePlayerAction()`, deduplicates `actionId` against a bounded `MAX_SEEN_ACTION_IDS = 128` window, enforces `MAX_ACTION_AGE_MS = 260 ms` and active `PLAYING` phase bounds, and cannot be overwritten by trailing movement packets.
3. **Physics, Simultaneous Kicks & Lag Compensation (`PhysicsWorld.ts`, `MatchEngine.ts`):**
   * Uses a bounded `stateHistory` ring (`MAX_STATE_HISTORY = 32` ticks) tagged with `resetGeneration` segment boundaries.
   * Calls `stepPlayerKinematics()` for both players, evaluates kicks symmetrically against the pre-step ball position, and combines simultaneous same-tick kicks deterministically without slot-order bias.
   * **Bounded Kick Lag Compensation:** If a high-ping player's kick misses the current ball by a narrow margin, `resolveLagCompensatedBall(viewTick, slot)` checks `stateHistory` up to `MAX_KICK_REWIND_MS = 180 ms` back—allowed only when the ball is still within `2.2 × KICK_RANGE`, within the same `resetGeneration` segment (never across goals/kickoffs/resets), and not invalidated by an opponent touch or kick after `viewTick` (`POST_TOUCH_INVALIDATED`).
   * **Authoritative Goals:** Triggered only during `PLAYING` when both the Rapier goal sensor intersects the ball and the full ball radius has crossed the goal line (`PITCH_LEFT_X` / `PITCH_RIGHT_X`) below `GOAL_TOP_Y + CROSSBAR_RADIUS`.

---

## 4. How the Frontend Works Internally

### 4.1 React UI & Zero-Rerender Real-Time Bridge (`App.tsx`, `GameView.tsx`)
* **UI Screens:**
  * `HomeScreen`: Immediately persists nickname edits to `localStorage` (`headball_nickname_v1`), separates **Practice Mode** (star selector + Easy/Medium/Hard bot) from **Public / Online 1v1** (Host + Match/FPS Settings + Join via 6-char code or `QrScannerModal` camera/image scan).
  * `LobbyScreen`: Shows 3-step readiness progress, QR invite + copy code/link, player cards with `Defends Left/Right Goal` and `READY` / `NOT READY` badges, and live `PING` indicator.
  * `GameView`: Hosts the Phaser canvas inside a `ResizeObserver`-fitted 16:9 container, renders the scoreboard (`YOU` badge on local team), touch controls (`TouchControls.tsx`), automatic CSS horizontal rotation (`force-landscape`) on small portrait screens, and `F3` `DebugOverlay`.
* **Zero-Rerender Bridge (`RealtimeSink`):**
  * High-frequency `snapshot` (30–60 Hz) and `event` messages bypass React state via `realtimeSinkRef.current`, going straight into `HeadBallScene`.
  * React HUD state (`hudSnapshot`) updates only when `getHudSignature()` changes (phase, pause, score, or whole-second clock digit ~1 Hz), and `hudRttMs` updates are throttled (`>= 8 ms` delta or `>= 750 ms` interval) to avoid jitter-induced React re-renders.

### 4.2 Client Simulation, Rollback & Rendering (`HeadBallScene.ts`, `RollbackPredictor.ts`, `SnapshotBuffer.ts`, `ClockSync.ts`)
1. **NTP 4-Timestamp Clock Calibration & Network Profiles (`ClockSync.ts`, `telemetry.ts`):**
   * Polls `ping`/`pong` every `250 ms` using NTP-style 4 timestamps (`T1`, `T2 = serverReceiveTime`, `T3 = serverTime`, `T4`) with outlier filtering to track `rttMs`, `minRttMs`, `jitterMs`, `rttVarianceMs`, `clockOffsetMs`, and `offsetConfidence`, and classifies live connections (`STABLE` to `SEVERE`) via `classifyNetworkProfile()`.
2. **Hybrid Local/Ball Prediction + Coalesced Per-Frame Rollback (`RollbackPredictor.ts`, `SnapshotBuffer.ts`, `HeadBallScene.ts`):**
   * During active `PLAYING` (unpaused), `HeadBallScene` runs fixed `60 Hz` steps via `RollbackPredictor.stepLocalInput()` (bounded to `8` steps/frame with spiral-of-death accumulator clamping):
     * Dispatches discrete `PLAYER_ACTION` messages (`KICK`, `JUMP_PRESS` with unique `actionId`) on rising edges alongside continuous `PLAYER_INPUT` state and redundant `recentActions` (up to 3 sends) for UDP packet-loss resilience.
     * Predicts **local player + ball** at **frame 0** through the exact same Rapier 2D `PhysicsWorld` used on the server, while **rendering the remote opponent from `SnapshotBuffer`** (interpolated between two buffered authoritative snapshots with conservative caps) instead of extrapolating stale opponent `move` predictions.
     * Local kicks and jumps launch the ball and play audio/VFX immediately, while `SoundSynthesizer.markEventHandled()` suppresses duplicate server confirmations.
   * `HeadBallScene.onSnapshot()` pushes incoming snapshots into `SnapshotBuffer` immediately (preserving exact arrival timestamps) and queues `pendingReconcileSnapshot`; `HeadBallScene.update()` coalesces `RollbackPredictor.reconcile()` to **at most once per rendered frame** right before the fixed-step simulation loop (and resets cleanly on `> 60`-tick gaps).
   * Inside `reconcile()`, `RollbackPredictor` restores `PhysicsWorld` to `snapshot.tick`, removes acknowledged inputs `<= ackSeq`, fast-forwards up to `MAX_ROLLBACK_REPLAY_TICKS = 48` unacknowledged local inputs while preserving the final `N-1 → N` tick delta for sub-tick `renderAlpha` continuity, and aligns smooth exponential `visualOffsets` (decay rates `13` / `12`, `4.8 m` ball snap threshold) to `renderAlpha` so `steps === 0` frames never stall or hard-snap on high-ping rebounds.
   * **Sub-Step Render Interpolation (`renderAlpha`):** `HeadBallScene.update()` computes `renderAlpha = inputAccumulatorMs / fixedStepMs` and calls `RollbackPredictor.getRenderState(renderAlpha)` to blend `prevState → currState`, eliminating 0-step / 2-step VSync micro-judder.
3. **Monotonic Adaptive Interpolation & Extrapolation Telemetry (`SnapshotBuffer.ts`, `HeadBallScene.ts`):**
   * Continuously samples remote opponents during play and the full world outside `PLAYING` (`COUNTDOWN`, `GOAL_PAUSE`, `ENDED`, `pausedForDisconnect`) using an adaptive RTT-, snapshot-interval-, and jitter-aware buffer (`28–220 ms`, `45 ms` base at 30 Hz) with monotonic `targetRenderTime` progression and gradual downward delay slewing (preventing backward time jumps on jitter spikes).
   * Uses velocity- and `dtSeconds`-scaled discontinuity thresholds so fast shots and jumps do not trigger false rubber-banding, clamps `>220 ms` post-stall buffer shifts so `buffer[0]` stays behind `targetRenderTime`, caps player extrapolation conservatively (`<= 95 ms`, ball `<= 150 ms`), and tracks `underrunCount`, `missingIntervals`, and `maxExtrapCeilingHits`.
4. **Offline Practice Mode (`LocalPracticeTransport.ts`):**
   * Runs on `requestAnimationFrame` (with `setInterval` fallback if backgrounded), processes 1 queued local input per tick with honest `ackSeq` and bot `move`, and delegates physics to the shared Rapier 2D `PhysicsWorld`.

---

## 5. Why These Technologies Were Chosen (Advantages)

| Technology | Advantages for Head Ball Arena |
|---|---|
| **TypeScript Monorepo (`shared` / `server` / `client`)** | Single source of truth for protocol types, constants, validation, and physics. Eliminates client/server schema drift and catches breaking payload changes at compile time (`strict: true`, `noImplicitAny: true`). |
| **Native `dgram` UDP + WebRTC Unreliable DataChannel (`werift` + `ws`)** | Eliminates TCP head-of-line blocking for 60 Hz inputs, discrete actions, NTP pings, and 30 Hz snapshots. Browsers communicate over WebRTC unreliable/unordered UDP (`ordered: false, maxRetransmits: 0`) backed by pure-TS `werift` over Node `dgram`, while native Node clients talk directly over `node:dgram` UDP and `/ws` guarantees delivery for room state and goal/match-end events. |
| **Rapier 2D WebAssembly (`@dimforge/rapier2d-compat`)** | Compiled Rust 2D rigid-body physics with Continuous Collision Detection (`CCD`) so high-speed shots never tunnel through thin crossbars, goal nets, or players. Running the exact same WASM engine on server, offline practice, and client `RollbackPredictor` gives deterministic 1:1 physics parity for GGPO-style rollback. |
| **Phaser 3 (Procedural Graphics)** | Smooth `requestAnimationFrame` rendering decoupled from 60 Hz physics ticks, crisp 16:9 responsive scaling, fast WebGL/Canvas batching, and zero external image/sprite copyright or asset-loading latency. |
| **React 19 + Vite** | Fast HMR dev workflow, flexible responsive/mobile UI (QR code generation/camera scanning, touch controls, debug overlay, `localStorage` persistence), isolated from Phaser's 60+ FPS render loop via `RealtimeSink` so UI never throttles gameplay. |
| **Web Audio API (`SoundSynthesizer`)** | Zero audio file downloads; instant procedural kicks, jumps, whistles, and stadium goal roars synthesized locally with `ServerEvent.id` deduplication. |
