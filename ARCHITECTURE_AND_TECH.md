# Underlying Technology & Architecture Guide — Head Ball Arena

This document explains how every technology and subsystem in **Head Ball Arena** works together to deliver deterministic, server-authoritative real-time 1v1 multiplayer gameplay.

---

## 1. Monorepo Structure & Responsibility Split

The repository uses **npm workspaces** (`package.json`) with three strictly decoupled TypeScript packages:

| Package | Path | Responsibility |
|---|---|---|
| `@headball/shared` | `shared/` | Single source of truth for arena geometry, physics constants, network protocol contracts, room code validation, input validation, and pure player kinematics (`stepPlayerKinematics`, `computeKickImpulse`). Zero Node-only or browser-only dependencies. |
| `@headball/server` | `server/` | Authoritative game server: HTTP room code lookup, Colyseus WebSocket room lifecycle, fixed-timestep simulation loop, isolated Rapier 2D physics world per match, goal detection, and disconnect/reconnect grace handling. |
| `@headball/client` | `client/` | Browser client: React UI shell (Home, Lobby, HUD, Touch Controls, Debug Overlay), transport adapter boundary, Phaser 3 renderer, local input prediction + reconciliation, snapshot interpolation buffer, and Web Audio synthesizer. |

```mermaid
flowchart LR
    subgraph Client["Browser Client (React + Phaser 3)"]
        UI["React UI (Home / Lobby / HUD)"]
        Scene["Phaser 3 HeadBallScene"]
        Pred["InputPredictor (60 Hz)"]
        Buf["SnapshotBuffer (Interp)"]
        Adapter["ColyseusTransportAdapter"]
    end

    subgraph Shared["@headball/shared"]
        Const["constants.ts & protocol.ts"]
        Kin["simulation.ts (Shared Kinematics)"]
    end

    subgraph Server["Node.js Authoritative Server"]
        Express["Express HTTP (/health, /api/rooms/:code)"]
        Room["HeadBallRoom (Colyseus)"]
        Engine["MatchEngine (State Machine)"]
        Rapier["PhysicsWorld (Rapier 2D WASM)"]
    end

    UI <--> Adapter
    Scene --> Pred
    Scene --> Buf
    Pred -. uses .-> Kin
    Adapter <-- WebSocket --> Room
    UI -- HTTP GET --> Express
    Room --> Engine
    Engine --> Rapier
    Engine -. uses .-> Kin
    Client -. uses .-> Const
    Server -. uses .-> Const
```

---

## 2. Core Technologies & Why Each Is Used

### 2.1 TypeScript + npm Workspaces
- **`shared`**, **`server`**, and **`client`** all share strict TypeScript settings (`strict: true`, `noImplicitAny: true` in `tsconfig.base.json`).
- Sharing `PlayerInputMessage`, `WorldSnapshot`, `ServerEvent`, and `stepPlayerKinematics` eliminates protocol drift between client prediction and server authority.

### 2.2 Node.js + Express (`server/src/index.ts`)
- **Express** serves two lightweight HTTP endpoints alongside Colyseus on the same HTTP server:
  - `GET /health` — reports active room count and configured tick/snapshot rates.
  - `GET /api/rooms/:code` — validates the 6-character code via `RoomRegistry.resolve()` and maps it to an internal Colyseus `roomId` (rejecting invalid, missing, expired, full, or already-started rooms with explicit status codes).
- In production (`npm run build && npm start`), Express also serves the built Vite static bundle from `client/dist`.

### 2.3 Colyseus + WebSocketTransport + Schema (`server/src/rooms/`)
- **Colyseus** (`@colyseus/core` + `@colyseus/ws-transport`) manages multiplayer rooms (`HeadBallRoom`), seat limits (`maxClients = 2`), authentication (`onAuth`), room locking, and reconnection (`allowReconnection`).
- **Colyseus Schema** (`@colyseus/schema` in `HeadBallSchema.ts`) reliably synchronizes low-frequency room metadata (`roomCode`, `phase`, `countdownSeconds`, `timeRemainingMs`, `winnerSlot`, `endReason`, `pausedForDisconnect`, and `PlayerMetaSchema` map).
- **Security boundary:** Reconnect credentials (`room.reconnectionToken`) are managed natively by Colyseus per individual client and stored only in that browser tab's `sessionStorage`. They are never placed into `HeadBallSchema` or broadcast to the other player.
- **High-frequency snapshots (`SNAPSHOT`) & discrete events (`EVENT`)** bypass Schema diffing and are sent via `room.broadcast()` so 30 Hz physics frames stay compact and predictable.

### 2.4 Rapier 2D WebAssembly (`server/src/simulation/PhysicsWorld.ts`)
- **Rapier 2D** (`@dimforge/rapier2d-compat`) runs an isolated `RAPIER.World` instance inside server memory for every active match (and frees it in `onDispose()`).
- **Metric coordinate system (Y-down):** `16.0m × 9.0m` arena mapped at `PIXELS_PER_METER = 80` to a `1280 × 720` Phaser canvas. Using meters keeps Rapier's solver, restitution, damping, and CCD tolerances well-conditioned.
- **Colliders & Rigid Bodies:**
  - **Ball:** Dynamic rigid body with Continuous Collision Detection (`setCcdEnabled(true)`), `restitution = 0.8`, `linearDamping = 0.14`, `angularDamping = 0.32`, and a hard velocity cap (`BALL_MAX_SPEED = 24.0 m/s`).
  - **Players:** Dynamic rigid body with locked rotation (`lockRotations()`), `gravityScale = 0.0` (gravity is applied once inside `stepPlayerKinematics` to stay in lockstep with client prediction), and two colliders: an upper head circle (`PLAYER_RADIUS * 0.91`) and a lower body capsule. Zero friction (`friction = 0.0`) prevents players from sticking to walls or turf.
  - **Arena & Goals:** Ground, ceiling, upper walls above each crossbar, rounded crossbar circles (`CROSSBAR_RADIUS = 0.09m`), goal back nets, goal roofs, and **Rapier sensor colliders** (`setSensor(true)`) inside each goal mouth.
  - **Collision Groups:** 32-bit bitmasks (`COLLISION_GROUP_WORLD`, `COLLISION_GROUP_PLAYER`, `COLLISION_GROUP_BALL`, `COLLISION_GROUP_GOAL_SENSOR`) ensure goal sensors intersect only the ball while players and the ball collide properly with the arena and each other.

### 2.5 React 19 + Vite (`client/src/`)
- **Vite** handles fast ESM development (`vite` on port `5173`) and production bundling (`vite build`).
- **React** renders the UI screens (`HomeScreen`, `LobbyScreen`), scoreboard HUD, countdown/goal/disconnect/end-match overlays, mobile multi-touch controls, and the `F3` Debug Overlay without interfering with Phaser's `requestAnimationFrame` canvas loop.

### 2.6 Phaser 3 (`client/src/game/HeadBallScene.ts`)
- **Phaser 3** (`Phaser.AUTO` WebGL/Canvas with `Phaser.Scale.FIT` and `Phaser.Scale.CENTER_BOTH`) renders at the display refresh rate independently of the 60 Hz physics tick.
- All visuals (stadium sky, stands, floodlights, striped turf, goalposts & nets, spinning soccer ball, big-head characters with animated kicking boots, ground shadows, and goal particle bursts) are drawn procedurally with Phaser Graphics/Shapes—requiring zero external copyrighted artwork.

### 2.7 Web Audio API (`client/src/game/SoundSynthesizer.ts`)
- Synthesizes kick, jump, whistle, and goal fanfare sounds directly in the browser using `AudioContext` oscillators and gain envelopes.
- Tracks seen `ServerEvent.id` values in a bounded `Set<number>` so replaying inputs or duplicate notifications never trigger double audio.

---

## 3. Authoritative Simulation Loop & Anti-Cheat Flow

Inside `HeadBallRoom.ts`, the server runs a monotonic-clock loop (`performance.now()`):

1. **Fixed 60 Hz Physics Step (`16.67 ms`):**
   - Elapsed wall time accumulates into `accumulatorMs`.
   - Catch-up is bounded by `MAX_SIMULATION_STEPS_PER_FRAME = 5` to prevent a spiral of death under CPU spikes; overflow is tracked in `droppedTicks`, and step CPU time is recorded in `tickDurationMs`.
2. **Input Validation (`MatchEngine.acceptInput`):**
   - Every incoming `PlayerInputMessage` is checked by `validatePlayerInput()` (valid integer `seq`, `move ∈ {-1, 0, 1}`, boolean `jump` and `kick`, finite `clientTime`).
   - Enforces a per-player rate limit (`MAX_INPUT_RATE_PER_SEC = 140`), rejects stale/out-of-order `seq <= lastAckSeq`, and expires held inputs after `INPUT_TIMEOUT_MS = 250` ms if packets stop arriving.
   - Jump and kick use rising-edge detection (`input.jump && !prev.prevJumpInput`) so holding a key never auto-repeats jumps or kicks.
3. **Authoritative Goal Detection:**
   - Goals are checked only during `PLAYING` (`!goalAwardedThisRound`) when **both** the Rapier goal sensor intersects the ball **and** the entire ball has crossed the goal line (`ball.x + BALL_RADIUS <= PITCH_LEFT_X` or `ball.x - BALL_RADIUS >= PITCH_RIGHT_X`) below the crossbar.
   - Immediately transitions to `GOAL_PAUSE` (`2,000 ms`) so duplicate goals cannot occur, broadcasts `GOAL_SCORED`, and resets player/ball positions after the pause.
4. **Configurable Snapshot Broadcast (`DEFAULT_SNAPSHOT_RATE_HZ = 30`):**
   - Runs independently of the 60 Hz simulation ticks (and can be overridden via `SNAPSHOT_RATE_HZ` in `.env`), plus emits immediate snapshots on phase transitions (kickoff, goal, match end).

---

## 4. Client Prediction, Reconciliation & Interpolation

```mermaid
sequenceDiagram
    participant C as Client (HeadBallScene + InputPredictor)
    participant S as Server (HeadBallRoom + Rapier 2D)

    Note over C: Every 16.67ms (60 Hz)
    C->>C: stepLocalInput(seq=N) -> immediate local move
    C->>S: INPUT { seq: N, move, jump, kick }

    Note over S: Authoritative 60 Hz tick + Rapier step
    S-->>C: SNAPSHOT { tick, ackSeq: N, players, ball, phase }

    Note over C: On Snapshot Arrival
    C->>C: Local player: drop inputs <= ackSeq, replay > ackSeq
    C->>C: Smooth residual visualOffset over frames
    C->>C: Remote player & ball: push into SnapshotBuffer
    C->>C: Render at display FPS (interpolated at now - 45ms)
```

- **Local Player Prediction (`InputPredictor.ts`):**
  - Runs the exact same `stepPlayerKinematics()` function from `@headball/shared` locally at 60 Hz so your character responds instantaneously to keypresses.
  - Keeps a bounded history (`MAX_INPUT_HISTORY = 120`) of unacknowledged inputs.
  - When a snapshot arrives with `ackSeq`, inputs `<= ackSeq` are discarded, state is reset to the server's authoritative player state, and remaining inputs `> ackSeq` are replayed. Any small discrepancy (e.g., from colliding with the opponent) is smoothly damped visually rather than snapped harshly, unless the error exceeds `RECONCILIATION_SNAP_THRESHOLD` (`1.6 m`) or a goal/respawn occurred.
- **Remote Player & Ball Interpolation (`SnapshotBuffer.ts`):**
  - Rejects out-of-order snapshots (`tick < lastAcceptedTick`) and clears buffers cleanly on goals, respawns, and reconnects.
  - Samples the ball and opponent at `nowPerfMs - SNAPSHOT_INTERPOLATION_DELAY_MS` (`45 ms`), linearly interpolating positions/velocities (and shortest-arc angle for ball spin) between two bracketing snapshots, with bounded extrapolation (`MAX_EXTRAPOLATION_MS = 100 ms`) if a packet is briefly delayed.
- **Transport Adapter & Dev Network Impairment (`ColyseusAdapter.ts`, `NetworkImpairment.ts`):**
  - All UI and game code talk only to the `GameTransport` interface (`TransportAdapter.ts`), keeping Colyseus swappable.
  - In dev mode (`import.meta.env.DEV`), the `F3` Debug Overlay exposes live `FPS`, `RTT`, `Server Tick`, `Snapshot Age`, `Reconcile Err`, `Tick Duration`, `Dropped Ticks`, and a **Network Impairment Simulator** (artificial latency, jitter, and snapshot drop percentage) to verify sync resilience.

---

## 5. Tunable Latency & Physics Parameters

| Setting | Location | Default | Effect |
|---|---|---|---|
| `TICK_RATE_HZ` | `.env` / `shared/src/constants.ts` | `60` | Server physics simulation frequency (Hz) |
| `SNAPSHOT_RATE_HZ` | `.env` / `shared/src/constants.ts` | `30` | World state broadcast frequency (Hz). Set `60` in `.env` for ultra-low-latency LAN |
| `SNAPSHOT_INTERPOLATION_DELAY_MS` | `shared/src/constants.ts` | `45` ms | Client render buffer behind latest snapshot for ball & opponent |
| `MAX_EXTRAPOLATION_MS` | `shared/src/constants.ts` | `100` ms | Upper bound on forward velocity prediction when a snapshot is late |
| `MATCH_DURATION_MS` | `.env` / `shared/src/constants.ts` | `90000` ms | Regulation match time |
| `RECONNECT_GRACE_SECONDS` | `.env` / `shared/src/constants.ts` | `15` s | Grace window before an unexpected disconnect forfeits |
