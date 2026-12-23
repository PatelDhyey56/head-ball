# Head Ball Arena — Frontend & Backend Gameplay, Communication & Internals

This document explains how **Head Ball Arena** works end-to-end across the frontend, backend, and shared package: how events and data flow between client and server, how both sides process gameplay internally, and why each technology in the stack was chosen.

---

## 1. High-Level Architecture & Dual-Mode Design

The project is an npm-workspaces monorepo split into three packages:

| Package | Path | Role |
|---|---|---|
| `@headball/shared` | `shared/` | Shared constants, TypeScript protocol contracts, input validation, room code utilities, deterministic player kinematics (`stepPlayerKinematics`, `computeKickImpulse`), and the shared Rapier 2D `PhysicsWorld`. |
| `@headball/server` | `server/` | Authoritative multiplayer backend: Express HTTP endpoints, Colyseus WebSocket room lifecycle, `RoomRegistry`, fixed-step `MatchEngine`, and server-side `PhysicsWorld` (Rapier 2D WASM). |
| `@headball/client` | `client/` | Browser client: React 19 UI shell, `ColyseusTransportAdapter` / `LocalPracticeTransport`, Phaser 3 `HeadBallScene`, `RollbackPredictor` (GGPO-style client rollback), `SnapshotBuffer`, `ClockSync`, and Web Audio `SoundSynthesizer`. |

```mermaid
flowchart LR
    subgraph Client["Frontend (Browser)"]
        React["React UI (Home / Lobby / GameView HUD)"]
        Sink["RealtimeSink Ref (Zero React Rerender)"]
        Scene["Phaser 3 HeadBallScene"]
        RB["RollbackPredictor (Shared Rapier 2D)"]
        SB["SnapshotBuffer (Non-PLAYING / Fallback)"]
        Clock["ClockSync (RTT / Tick Est.)"]
        Transport["GameTransport Interface"]
    end

    subgraph Shared["@headball/shared"]
        Proto["protocol.ts & constants.ts"]
        Kin["simulation.ts & PhysicsWorld.ts"]
    end

    subgraph Server["Backend (Node.js)"]
        Express["Express HTTP (/health, /api/rooms/:code)"]
        Room["HeadBallRoom (Colyseus)"]
        Engine["MatchEngine (60 Hz Loop)"]
        ServerPhys["PhysicsWorld (Shared Rapier 2D)"]
    end

    React <--> Transport
    Transport -->|"Snapshots, Events, Pong"| Sink
    Sink --> Scene
    Scene --> RB
    Scene --> SB
    Scene --> Clock
    Transport <-->|"WebSocket + Schema + Messages"| Room
    React -->|"HTTP GET (Room Resolve)"| Express
    Room --> Engine
    Engine --> ServerPhys
    RB -. "Exact same physics" .-> Kin
    ServerPhys -. "Exact same physics" .-> Kin
```

### Dual-Mode Transport Boundary (`TransportAdapter.ts`)
All UI and Phaser game code communicate strictly through the `GameTransport` interface (`client/src/network/TransportAdapter.ts`):
* **Public / Online 1v1 (`ColyseusTransportAdapter`):** Connects over HTTP + Colyseus WebSockets to the authoritative Node.js backend.
* **Practice vs Bot (`LocalPracticeTransport`):** Runs 100% offline inside the browser with zero backend connection, using the exact same shared `PhysicsWorld` (Rapier 2D WASM) and an Easy/Medium/Hard AI bot.

---

## 2. How Frontend & Backend Communicate

### 2.1 Endpoint Resolution & Environment Configuration
* **Configuration (`server/src/config.ts`, `client/vite.config.ts`, `client/src/network/ColyseusAdapter.ts`):**
  * Backend reads `BACKEND_HOST` (or `HOST`, default `0.0.0.0`) and `BACKEND_PORT` (or `PORT` / `SERVER_PORT`, default `2567`), prioritizing explicit shell env vars over root `.env`.
  * Vite loads root `.env` (`envDir: '..'`) for `FRONTEND_HOST`, `FRONTEND_PORT` (or `VITE_PORT`, default `5173`), `FRONTEND_PREVIEW_PORT` (default `4173`), and `BACKEND_HOST` / `BACKEND_PORT` / `BACKEND_PUBLIC_HOST`, proxying `/api`, `/health`, and `/matchmake`.
  * `ColyseusTransportAdapter.resolveEndpoints()` routes dev/preview HTTP & WebSocket connections to `VITE_BACKEND_HOST` (or active `window.location.hostname`) on `VITE_BACKEND_PORT`, and uses same-origin (`window.location.origin` / `ws(s)://window.location.host`) in production or HTTPS hosting.
* **CORS & Private Network Access (`server/src/index.ts`):**
  * Both Express routes (`/health`, `/api/rooms/:code`) and Colyseus matchmaking (`/matchmake/*` via `matchMaker.controller.getCorsHeaders`) enforce `CLIENT_ORIGIN`, automatically allow same-hostname cross-port calls (e.g. `:5173` → `:2567`), set `Vary: Origin` and `Access-Control-Allow-Credentials: true`, and reply with `Access-Control-Allow-Private-Network: true` for Chromium LAN preflights.

### 2.2 Communication Channels & Payloads

Frontend and backend use **three complementary channels** so low-frequency metadata, high-frequency physics, and discrete sound/goal events do not block each other:

#### Channel A — HTTP REST (`Express`)
| Endpoint | Direction | Purpose |
|---|---|---|
| `GET /health` | Client / Probe → Server | Returns `{ status: 'ok', activeRooms, tickRateHz, snapshotRateHz, matchDurationMs, reconnectGraceSeconds }`. |
| `GET /api/rooms/:code` | Client → Server | Validates the 6-character code (`RoomRegistry.resolve`) and returns `{ roomId, roomCode }`, or `400/404/409/410` with `{ code, message }`. |

#### Channel B — Colyseus Schema State (`HeadBallSchema.ts`)
Synchronized automatically by Colyseus **only when room metadata changes** (phase, whole-second timer, score, ready status, connection status):
* `HeadBallSchema`: `roomCode`, `phase` (`WAITING | COUNTDOWN | PLAYING | GOAL_PAUSE | ENDED`), `countdownSeconds`, `timeRemainingMs`, `winnerSlot` (`0 | 1 | -1`), `endReason` (`NONE | TIME_UP | FORFEIT`), `pausedForDisconnect`, `tickRateHz`, `snapshotRateHz`, `players` (`MapSchema<PlayerMetaSchema>`).
* `PlayerMetaSchema`: `sessionId`, `slot` (`0 | 1`), `score`, `nickname`, `ready`, `connected`, `rematchRequested`, `reconnectDeadlineMs`.
* *Security note:* Colyseus `reconnectionToken` is private per client connection and stored only in that browser tab's `sessionStorage` (`headball_reconnect_session_v1`); it is never placed into `HeadBallSchema`.

#### Channel C — Real-Time Colyseus Messages (`shared/src/protocol.ts`)

**Client → Server (`CLIENT_MESSAGES`):**

| Message | Payload | When Sent |
|---|---|---|
| `input` | `{ seq, move (-1\|0\|1), jump, kick, clientTime, targetTick?, viewTick? }` | Every fixed 60 Hz simulation step while `phase === 'PLAYING'` and unpaused. |
| `ready` | `{ ready: boolean }` | In `LobbyScreen` when toggling `READY` / `NOT READY`. |
| `rematch` | `{ request: boolean }` | On post-match `ENDED` modal to request/cancel rematch (`2/2`). |
| `ping` | `{ clientTime }` | Immediately on join and every `500 ms` while connected (`App.tsx`). |
| `resync` | *(empty)* | Requests an immediate authoritative `snapshot`. |
| `config` | `{ snapshotRateHz }` | Runtime tuning from the `F3` Debug Overlay (`10` to `tickRateHz`). |

**Server → Client (`SERVER_MESSAGES`):**

| Message | Payload | When Sent |
|---|---|---|
| `snapshot` | `{ tick, serverTime, phase, timeRemainingMs, countdownMs, scores, players, ball, pausedForDisconnect, tickDurationMs?, droppedTicks? }` | Tick-aligned at `SNAPSHOT_RATE_HZ` (`30 Hz` default) and immediately on critical transitions (kickoff, goal, disconnect pause, match end, reconnect). Each `PlayerSnapshot` includes `{ slot, sessionId, x, y, vx, vy, grounded, facing, move, kickCooldownMs, kickAnimMs, ackSeq, connected }`. |
| `event` | `MATCH_STARTED \| BALL_KICKED \| PLAYER_JUMPED \| GOAL_SCORED \| MATCH_ENDED` | Broadcast immediately on the tick the event occurs, each carrying a unique monotonic `id` for audio/VFX deduplication. |
| `pong` | `{ clientTime, serverTime, serverTick }` | Immediate reply to `ping` for RTT & `ClockSync` calibration. |

### 2.3 Full Match Lifecycle Flow

```mermaid
sequenceDiagram
    participant P1 as Player 1 (Browser)
    participant S as Backend (Express + HeadBallRoom)
    participant P2 as Player 2 (Browser)

    P1->>S: Colyseus create("head_ball", { nickname })
    S-->>P1: RoomState { roomCode: "ABC234", slot: 0 }
    Note over P1: Displays QR Invite + Room Code

    P2->>S: GET /api/rooms/ABC234
    S-->>P2: { roomId, roomCode }
    P2->>S: Colyseus joinById(roomId, { nickname, roomCode })
    S-->>P1: Schema update (2/2 players)
    S-->>P2: Schema update (2/2 players)

    P1->>S: ready { ready: true }
    P2->>S: ready { ready: true }
    Note over S: Both ready -> lock room, start 3s COUNTDOWN
    S-->>P1: Schema + SNAPSHOT (COUNTDOWN)
    S-->>P2: Schema + SNAPSHOT (COUNTDOWN)

    Note over S: Countdown hits 0 -> phase = PLAYING
    S-->>P1: EVENT MATCH_STARTED + SNAPSHOT
    S-->>P2: EVENT MATCH_STARTED + SNAPSHOT

    loop 60 Hz Simulation / 30 Hz Snapshots
        P1->>S: input { seq, move, jump, kick, targetTick, viewTick }
        P2->>S: input { seq, move, jump, kick, targetTick, viewTick }
        S-->>P1: snapshot { tick, ackSeq, players (incl. move), ball }
        S-->>P2: snapshot { tick, ackSeq, players (incl. move), ball }
    end

    Note over S: Ball crosses goal line inside sensor
    S-->>P1: EVENT GOAL_SCORED + SNAPSHOT (GOAL_PAUSE 2s)
    S-->>P2: EVENT GOAL_SCORED + SNAPSHOT (GOAL_PAUSE 2s)
    Note over S: After 2s pause -> reset positions, resume PLAYING

    Note over S: Match clock reaches 0 (or disconnect grace expires)
    S-->>P1: EVENT MATCH_ENDED + Schema/SNAPSHOT (ENDED)
    S-->>P2: EVENT MATCH_ENDED + Schema/SNAPSHOT (ENDED)
```

---

## 3. How the Backend Works Internally

### 3.1 Room Lifecycle & Reconnect Grace (`HeadBallRoom.ts`, `roomRegistry.ts`)
1. **Creation & Auth:** `HeadBallRoom.onCreate()` allocates a 6-character unambiguous room code in `roomRegistry` (excluding confusing chars like `0/O/1/I`), locks `maxClients = 2`, initializes Rapier 2D WASM, and creates a `MatchEngine`.
2. **Joining:** `onAuth()` ensures the room is still `WAITING`, not expired (`waitingRoomTtlMs`), under 2 players, and matches `roomCode`. `onJoin()` assigns Slot `0` (Messi Blue, left goal) or Slot `1` (Ronaldo Red, right goal).
3. **Disconnect vs. Forfeit (`onLeave`):**
   * **Waiting room:** Removes player and resets remaining player's `ready` flag.
   * **Intentional leave (`consented = true`) during match:** Immediately calls `engine.forfeit()`, broadcasts `MATCH_ENDED` (`reason: 'FORFEIT'`), and ends the match.
   * **Unexpected drop (`consented = false`):** Pauses the match (`pausedForDisconnect = true`), starts a `15s` grace window (`allowReconnection`), and if the client reconnects using its `reconnectionToken`, resumes seamlessly with an immediate full `snapshot`; otherwise awards `FORFEIT` victory when grace expires.

### 3.2 Authoritative Simulation Loop (`HeadBallRoom.ts`, `MatchEngine.ts`)
1. **Fixed 60 Hz Accumulator:** `HeadBallRoom.startSimulationLoop()` runs on a high-frequency interval (`~8 ms` at 60 Hz) accumulating `performance.now()` wall time and stepping `engine.stepTick()` in exact `16.67 ms` increments, capped at `MAX_SIMULATION_STEPS_PER_FRAME = 5` to prevent CPU spirals (`droppedTicks` and `tickDurationMs` are reported in snapshots).
2. **Sequential Input Queue & Rate Protection (`MatchEngine.acceptInput`):**
   * Validates every `PlayerInputMessage` via `validatePlayerInput()`.
   * Enforces burst-tolerant rate limiting (`MAX_INPUT_RATE_PER_SEC = 240`) and rejects duplicate/stale `seq <= lastAckSeq`.
   * Schedules `targetTick` into `[tick + 1, tick + MAX_INPUT_LEAD_TICKS]` (`6` ticks). When the queue is empty, inputs run immediately on `tick + 1` (minimum latency); when TCP jitter causes multiple inputs to arrive in one burst, they are placed sequentially on `nextTick, nextTick + 1, ...` instead of overwriting each other.
   * Expires stale held inputs after `INPUT_TIMEOUT_MS = 500 ms` so a stalled/disconnected client does not run endlessly.
3. **Physics, Simultaneous Kicks & Lag Compensation (`PhysicsWorld.ts`, `MatchEngine.ts`):**
   * Uses a bounded `stateHistory` ring (`MAX_STATE_HISTORY = 32` ticks).
   * Calls `stepPlayerKinematics()` for both players, evaluates kicks symmetrically against the pre-step ball position, and combines simultaneous same-tick kicks deterministically without slot-order bias.
   * **Bounded Kick Lag Compensation:** If a high-ping player's kick misses the current ball by a narrow margin, `resolveLagCompensatedBall(viewTick)` checks `stateHistory` up to `MAX_KICK_REWIND_MS = 180 ms` back—allowed only when the ball is still within `2.2 × KICK_RANGE`, no goal/reset occurred since `viewTick`, and the opponent has not already kicked the ball after `viewTick`.
   * **Authoritative Goals:** Triggered only during `PLAYING` when both the Rapier goal sensor intersects the ball and the full ball radius has crossed the goal line (`PITCH_LEFT_X` / `PITCH_RIGHT_X`) below `GOAL_TOP_Y + CROSSBAR_RADIUS`.

---

## 4. How the Frontend Works Internally

### 4.1 React UI & Zero-Rerender Real-Time Bridge (`App.tsx`, `GameView.tsx`)
* **UI Screens:**
  * `HomeScreen`: Immediately persists nickname edits to `localStorage` (`headball_nickname_v1`), separates **Practice Mode** (star selector + Easy/Medium/Hard bot) from **Public / Online 1v1** (Host + Match/FPS Settings + Join via 6-char code or `QrScannerModal` camera/image scan).
  * `LobbyScreen`: Shows 3-step readiness progress, QR invite + copy code/link, player cards with `Defends Left/Right Goal` and `READY` / `NOT READY` badges, and live `PING` indicator.
  * `GameView`: Hosts the Phaser canvas inside a `ResizeObserver`-fitted 16:9 container, renders the scoreboard (`YOU` badge on local team), touch controls (`TouchControls.tsx`), automatic CSS horizontal rotation (`force-landscape`) on small portrait screens, and `F3` `DebugOverlay`.
* **Zero-Rerender Bridge (`RealtimeSink`):**
  * High-frequency `snapshot` (30 Hz) and `event` messages bypass React state via `realtimeSinkRef.current`, going straight into `HeadBallScene`.
  * React HUD state (`hudSnapshot`) updates only when `getHudSignature()` changes (phase, pause, score, or whole-second clock digit ~1 Hz).

### 4.2 Client Simulation, Rollback & Rendering (`HeadBallScene.ts`, `RollbackPredictor.ts`, `SnapshotBuffer.ts`, `ClockSync.ts`)
1. **Clock Calibration (`ClockSync.ts`):**
   * Polls `ping`/`pong` every `500 ms` and blends `WorldSnapshot.tick` to estimate both current server tick (`estimateServerTick`) and expected arrival tick (`estimateArrivalTick = serverTick + RTT/2`).
2. **Full-World Rollback & Client Ball Prediction (`RollbackPredictor.ts`):**
   * During active `PLAYING` (unpaused), `HeadBallScene` runs fixed `60 Hz` steps via `RollbackPredictor.stepLocalInput()`:
     * Predicts **local player + ball + opponent** (using opponent's latest `move` from `PlayerSnapshot`) through the exact same Rapier 2D `PhysicsWorld` used on the server.
     * Local kicks and jumps launch the ball and play audio/VFX at **frame 0** (0 ms perceived delay), while `SoundSynthesizer.markEventHandled()` suppresses duplicate server confirmations.
     * Stamps `targetTick` and `viewTick` on outgoing `PlayerInputMessage`.
   * When an authoritative `WorldSnapshot` arrives:
     * Restores `PhysicsWorld` to `snapshot.tick`, removes acknowledged inputs `<= ackSeq`, updates opponent `move`, and fast-forwards up to `MAX_ROLLBACK_REPLAY_TICKS = 32` unacknowledged inputs.
     * Smooths any misprediction deltas on local player, remote player, and ball using exponential `visualOffsets` (filtering sub-`1.5 cm` noise and snapping cleanly on `>= 2.8–3.5 m` goal/kickoff resets).
   * **Sub-Step Render Interpolation (`renderAlpha`):** `HeadBallScene.update()` computes `renderAlpha = inputAccumulatorMs / fixedStepMs` and calls `RollbackPredictor.getRenderState(renderAlpha)` to blend `prevState → currState`, eliminating 0-step / 2-step 60 Hz VSync micro-judder.
3. **Non-`PLAYING` Interpolation (`SnapshotBuffer.ts`):**
   * During `COUNTDOWN`, `GOAL_PAUSE`, `ENDED`, `pausedForDisconnect`, or before WASM finishes warming up, `SnapshotBuffer` smoothly interpolates snapshots using an adaptive delay (`45–220 ms`) scaled by snapshot interval, RTT (`>= 80 ms`), and jitter, re-spaces timestamps after >220 ms stalls, and applies physics-aware bounded extrapolation (`MAX_EXTRAPOLATION_MS = 150 ms`).
4. **Offline Practice Mode (`LocalPracticeTransport.ts`):**
   * Runs on `requestAnimationFrame` (with `setInterval` fallback if backgrounded), processes 1 queued local input per tick with honest `ackSeq` and bot `move`, and delegates physics to the shared Rapier 2D `PhysicsWorld`.

---

## 5. Why These Technologies Were Chosen (Advantages)

| Technology | Advantages for Head Ball Arena |
|---|---|
| **TypeScript Monorepo (`shared` / `server` / `client`)** | Single source of truth for protocol types, constants, validation, and physics. Eliminates client/server schema drift and catches breaking payload changes at compile time (`strict: true`, `noImplicitAny: true`). |
| **Colyseus + WebSocketTransport + Schema** | Built-in room lifecycle, seat reservations, automatic `reconnectionToken` handling, and delta-compressed `Schema` sync for low-frequency lobby/match metadata, while raw `broadcast()` carries high-frequency `30 Hz` snapshots without Schema overhead. Disabling `perMessageDeflate` and enabling `TCP_NODELAY` minimizes packet flush latency. |
| **Rapier 2D WebAssembly (`@dimforge/rapier2d-compat`)** | Compiled Rust 2D rigid-body physics with Continuous Collision Detection (`CCD`) so high-speed shots never tunnel through thin crossbars, goal nets, or players. Running the exact same WASM engine on server, offline practice, and client `RollbackPredictor` gives deterministic 1:1 physics parity for GGPO-style rollback. |
| **Phaser 3 (Procedural Graphics)** | Smooth `requestAnimationFrame` rendering decoupled from 60 Hz physics ticks, crisp 16:9 responsive scaling, fast WebGL/Canvas batching, and zero external image/sprite copyright or asset-loading latency. |
| **React 19 + Vite** | Fast HMR dev workflow, flexible responsive/mobile UI (QR code generation/camera scanning, touch controls, debug overlay, `localStorage` persistence), isolated from Phaser's 60+ FPS render loop via `RealtimeSink` so UI never throttles gameplay. |
| **Web Audio API (`SoundSynthesizer`)** | Zero audio file downloads; instant procedural kicks, jumps, whistles, and stadium goal roars synthesized locally with `ServerEvent.id` deduplication. |
