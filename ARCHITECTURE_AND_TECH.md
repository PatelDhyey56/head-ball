# Underlying Technology & Architecture Guide — Head Ball Arena

This document explains how every technology and subsystem in **Head Ball Arena** works together to deliver deterministic, server-authoritative real-time 1v1 multiplayer gameplay.

---

## 1. Monorepo Structure & Responsibility Split

The repository uses **npm workspaces** (`package.json`) with three strictly decoupled TypeScript packages:

| Package | Path | Responsibility |
|---|---|---|
| `@headball/shared` | `shared/` | Single source of truth for arena geometry, physics constants, network protocol contracts (continuous `PlayerInputMessage` + discrete `PlayerActionMessage`), telemetry classification (`classifyNetworkProfile`), input/action validation, pure player kinematics (`stepPlayerKinematics`, `computeKickImpulse`), and the deterministic Rapier 2D `PhysicsWorld` shared across server, practice mode, and client rollback. |
| `@headball/server` | `server/` | Authoritative game server: Express HTTP room lookup, WebSocket `/ws` signaling & reliable lifecycle control, native `node:dgram` UDP socket (`NativeUdpServer`), `werift` browser WebRTC unreliable UDP bridge (`WebRtcUdpBridge`), `MatchRoom` fixed-step simulation loop, isolated Rapier 2D physics world per match, and reconnect grace handling. |
| `@headball/client` | `client/` | Responsive browser client: React 19 UI shell, `RealtimeSink` bridge, `UdpTransportAdapter` (`RTCPeerConnection` unreliable/unordered `RTCDataChannel` + `/ws` fallback), Phaser 3 renderer, hybrid local/ball `RollbackPredictor`, buffered opponent `SnapshotBuffer`, and Web Audio synthesizer. |

```mermaid
flowchart LR
    subgraph Client["Browser Client (React + Phaser 3)"]
        UI["React UI (Home / Lobby / HUD)"]
        Scene["Phaser 3 HeadBallScene"]
        Pred["RollbackPredictor (Local + Ball)"]
        Buf["SnapshotBuffer (Opponent + Pause)"]
        Adapter["UdpTransportAdapter (WebRTC UDP + /ws)"]
    end

    subgraph Shared["@headball/shared"]
        Const["constants.ts, protocol.ts, udpCodec.ts"]
        Kin["simulation.ts & PhysicsWorld.ts (Rapier 2D)"]
    end

    subgraph Server["Node.js Authoritative Server"]
        Express["Express + /ws Signaling"]
        Udp["NativeUdpServer (dgram) + WebRtcUdpBridge (werift)"]
        Room["MatchRoom + RoomManager"]
        Engine["MatchEngine (State Machine)"]
        Rapier["PhysicsWorld (Rapier 2D WASM)"]
    end

    UI <--> Adapter
    Scene --> Pred
    Scene --> Buf
    Pred -. uses .-> Kin
    Adapter <-- "Unreliable UDP (RTCDataChannel)" --> Udp
    Adapter <-- "WS Signaling & Reliable Control" --> Express
    Udp --> Room
    Express --> Room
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
- **Express** enables `trust proxy` for reverse-proxy hosting, configures CORS for `*`, comma-separated `CLIENT_ORIGIN` lists, and automatic same-host requests, and serves two HTTP endpoints alongside WebSocket `/ws` signaling and the `node:dgram` UDP server:
  - `GET /health` — reports `transport: 'udp+webrtc'`, `udpHost`, `udpPort`, active room count, and configured tick/snapshot rates.
  - `GET /api/rooms/:code` — validates the 6-character code via `RoomRegistry.resolve()` and maps it to an internal `roomId` (rejecting invalid, missing, expired, full, or already-started rooms with explicit status codes).
- In production (`npm run build && npm start`), Express serves the built Vite static bundle from `client/dist` (excluding `/api`, `/ws`, and `/health` from the SPA fallback) and registers `SIGTERM` / `SIGINT` graceful shutdown handlers.

### 2.3 Native UDP (`node:dgram`), WebRTC Unreliable UDP (`werift`) & Signaling (`server/src/network/`, `server/src/rooms/`)
- **Native `node:dgram` UDP Server (`NativeUdpServer.ts`):** Binds an OS UDP4 socket on `UDP_HOST:UDP_PORT` (default `0.0.0.0:2568`), authenticates clients via `HELLO` (`udpToken`), and exchanges binary-framed `[HB][v1][tag] + UTF-8` UDP datagrams (`udpCodec.ts`) for `INPUT`, `ACTION`, `PING`/`PONG`, `SNAPSHOT`, and frequent `EVENT` messages (exercised directly by Node/native clients via `NativeUdpClient.ts`).
- **Browser WebRTC Unreliable UDP Bridge (`WebRtcUdpBridge.ts`):** Uses `werift` (pure TypeScript WebRTC running on Node `dgram` UDP sockets) so browser clients (`UdpTransportAdapter.ts`) connect via `RTCPeerConnection` + `RTCDataChannel('udp', { ordered: false, maxRetransmits: 0 })`—achieving true zero-HOL-blocking unreliable UDP delivery over `localhost`, LAN `http://` IPs, and internet HTTPS hosts alike.
- **Lightweight `/ws` Signaling & Room Lifecycle (`RoomManager.ts`, `MatchRoom.ts`):** Handles `CREATE_ROOM`, `JOIN_ROOM`, `RECONNECT_ROOM`, `READY`, `REMATCH`, SDP/ICE negotiation (`RTC_OFFER`, `RTC_ANSWER`, `RTC_ICE`), `ROOM_STATE` updates, guaranteed delivery for critical lifecycle events (`MATCH_STARTED`, `GOAL_SCORED`, `MATCH_ENDED`), and automatic fallback only while UDP is handshaking or firewall-blocked.
- **Security boundary:** Reconnect credentials (`reconnectionToken`) and UDP tokens (`udpToken`) are issued privately to the owning client and stored only in that browser tab's `sessionStorage`. They are never broadcast to the opposing player.

### 2.4 Rapier 2D WebAssembly (`shared/src/PhysicsWorld.ts`)
- **Rapier 2D** (`@dimforge/rapier2d-compat`) runs an isolated `RAPIER.World` instance per match on the server, in offline Practice Mode (`LocalPracticeTransport`), and inside client-side `RollbackPredictor` (freed cleanly on dispose/shutdown) so all three share **identical deterministic 2D physics**.
- **Metric coordinate system (Y-down):** `16.0m × 9.0m` arena mapped at `PIXELS_PER_METER = 80` to a `1280 × 720` Phaser canvas. Using meters keeps Rapier's solver, restitution, damping, and CCD tolerances well-conditioned.
- **Colliders & Rigid Bodies:**
  - **Ball:** Dynamic rigid body with Continuous Collision Detection (`setCcdEnabled(true)`), `restitution = 0.76`, `linearDamping = 0.16`, `angularDamping = 0.32`, and a hard velocity cap (`BALL_MAX_SPEED = 20.4 m/s`).
  - **Players:** Dynamic rigid body with locked rotation (`lockRotations()`), `gravityScale = 0.0` (gravity is applied once inside `stepPlayerKinematics` to stay in lockstep with client prediction), and two colliders: an upper head circle (`PLAYER_RADIUS * 0.91`) and a lower body capsule. Zero friction (`friction = 0.0`) prevents players from sticking to walls or turf.
  - **Arena & Goals:** Ground, ceiling, upper walls above each crossbar, rounded crossbar circles (`CROSSBAR_RADIUS = 0.09m`), goal back nets, goal roofs, and **Rapier sensor colliders** (`setSensor(true)`) inside each goal mouth.
  - **Collision Groups:** 32-bit bitmasks (`COLLISION_GROUP_WORLD`, `COLLISION_GROUP_PLAYER`, `COLLISION_GROUP_BALL`, `COLLISION_GROUP_GOAL_SENSOR`) ensure goal sensors intersect only the ball while players and the ball collide properly with the arena and each other.

### 2.5 React 19 + Vite + Responsive / QR Shell (`client/src/`)
- **Vite** handles fast ESM development (`vite` on port `5173`, proxying `/api` and `/health` to the backend) and production bundling (`vite build`).
- **React** renders the hero Home lobby (with feature highlights, `LegoRivalryPoster` SVG artwork, live `localStorage`-persisted nickname profile, separate **Practice Mode** vs **Public / Online 1v1** Host/Join sections, and Match/FPS settings), the Match Lobby (3-step setup bar, QR invite, left/right goal side cards with `READY` / `NOT READY` state, and in-match feature strip), `QrScannerModal` (`qrcode` generation + `jsqr` camera/image scanning + `?room=<CODE>` invite deep links), scoreboard HUD with `YOU` team badge and countdown control hint, countdown/goal/disconnect/end-match overlays, rotation-aware multi-touch controls (`TouchControls.tsx`), and the `F3` Debug Overlay.
- **Zero-rerender real-time bridge (`RealtimeSink`):** `App.tsx` forwards `WorldSnapshot`, `ServerEvent`, and `RTT` samples directly to `HeadBallScene` via `realtimeSinkRef`, updating React HUD state only when phase, scores, pause state, or whole-second timer digits change (~1 Hz), while measuring live RTT via `PING`/`PONG` every `250 ms` (with throttled HUD pill updates so RTT jitter does not trigger frequent React re-renders).
- **Small-screen horizontal mode:** On portrait screens `<= 768px` wide, `GameView` automatically activates a CSS-rotated horizontal layout (`force-landscape`) with safe-area inset support and an `Upright`/`Horiz` toggle.

### 2.6 Phaser 3 (`client/src/game/HeadBallScene.ts`)
- **Phaser 3** (`Phaser.AUTO` WebGL/Canvas with `Phaser.Scale.NONE` and `ResizeObserver`-driven `16:9` `fitCanvas()` sizing) renders at the display refresh rate independently of the 60 Hz physics tick, ensuring exact scaling across mobile Safari/Chrome, `force-landscape` CSS rotation, tablets, and desktops.
- All visuals (stadium sky, stands, floodlights, striped turf, goalposts & nets, spinning soccer ball with high-speed motion trail, big-head characters with ball-tracking pupils, sprint lean, animated kicking boots, turf dust puffs, ground shadows, and goal particle bursts) are drawn procedurally with Phaser Graphics/Shapes—requiring zero external copyrighted artwork.

### 2.7 Web Audio API (`client/src/game/SoundSynthesizer.ts`)
- Synthesizes kick, jump, whistle, and goal fanfare sounds directly in the browser using `AudioContext` oscillators and gain envelopes.
- Tracks seen `ServerEvent.id` values in a bounded `Set<number>` so replaying inputs or duplicate notifications never trigger double audio.

---

## 3. Authoritative Simulation Loop & Anti-Cheat Flow

Inside `MatchRoom.ts`, the server runs a monotonic-clock loop (`performance.now()`):

1. **Fixed 60 Hz Physics Step (`16.67 ms`) with Debt Protection:**
   - Elapsed wall time accumulates into `accumulatorMs`.
   - Catch-up runs in bounded batches (`MAX_SIMULATION_STEPS_PER_FRAME = 5` steps per iteration) with a debt ceiling (`MAX_SIMULATION_DEBT_MS = 500 ms`) so transient Node event-loop spikes recover across 2–3 iterations instead of silently losing simulation time.
   - Records full server simulation metrics (`tickDurationMs`, `loopLatenessMs`, `debtMs`, `stepsPerIteration`, `overloadCount`, `droppedTicks`, `inputAgeMs`, `inputQueueDepth`, and kick acceptance/rejection stats) in `WorldSnapshot.simTelemetry`, and emits throttled overload warnings when debt reaches `SIMULATION_DEBT_WARN_MS = 85 ms`.
2. **Separated Continuous Input Coalescing & Discrete Action Pipeline (`MatchEngine.acceptInput`, `MatchEngine.acceptAction`):**
   - **Continuous state (`input`):** `validatePlayerInput()` checks `seq`, `move ∈ {-1, 0, 1}`, `jump`, and `clientTime`. When multiple `input` packets arrive in a TCP burst, `MatchEngine` **coalesces superseded movement states** to the newest valid `seq` instead of replaying obsolete moves on future ticks, while preserving rising-edge transitions and neutralizing held controls after `INPUT_TIMEOUT_MS = 500 ms` or disconnect.
   - **Discrete actions (`action`):** `validatePlayerAction()` checks `PlayerActionMessage` (`actionId`, `'KICK' | 'JUMP_PRESS'`, `clientTime`, optional `clientTick` and `viewTick`). Actions are deduplicated by `actionId` in a bounded per-player ring (`MAX_SEEN_ACTION_IDS = 128`), validated against `MAX_ACTION_AGE_MS = 260 ms` and active `PLAYING` phase bounds, and never erased by continuous movement coalescing.
3. **Simultaneous Deterministic Contact, Lag-Compensated Kick Window & Goal Detection (`PhysicsWorld.step`, `MatchEngine.stepTick`):**
   - Evaluates kick impulses for both players symmetrically against the same pre-step ball state and combines simultaneous same-tick kicks deterministically without slot-order priority.
   - When a high-ping player's kick misses the current ball position by a fraction of a second due to transit delay, `MatchEngine` checks the validated `viewTick` against the bounded `stateHistory` ring (`MAX_KICK_REWIND_MS = 180 ms`), gated by `resetGeneration` segment boundaries (never rewinding across goals, kickoffs, pauses, or resets) and blocked if the opponent touched or kicked the ball after `viewTick` (`POST_TOUCH_INVALIDATED`).
   - Records a bounded `stateHistory` ring (`MAX_STATE_HISTORY = 32` ticks) and supports `CLIENT_MESSAGES.RESYNC` for immediate full snapshot recovery.
   - Goals are checked only during `PLAYING` (`!goalAwardedThisRound`) when **both** the Rapier goal sensor intersects the ball **and** the entire ball has crossed the goal line (`ball.x + BALL_RADIUS <= PITCH_LEFT_X` or `ball.x - BALL_RADIUS >= PITCH_RIGHT_X`) below the crossbar.
   - Immediately transitions to `GOAL_PAUSE` (`2,000 ms`) so duplicate goals cannot occur, broadcasts `GOAL_SCORED`, and resets player/ball positions and `resetGeneration` after the pause.
4. **Tick-Aligned & UDP Snapshot Broadcast (`DEFAULT_SNAPSHOT_RATE_HZ = 30`):**
   - Runs in lockstep with the 60 Hz simulation ticks via `ticksPerSnapshot` (configurable via `SNAPSHOT_RATE_HZ` in `.env` or runtime `CONFIG`), streams per-tick (60 Hz) UDP-only snapshots (`broadcastUdpOnlySnapshot`) to connected UDP/WebRTC peers when no manual snapshot override is active, and emits immediate snapshots on phase transitions (kickoff, goal, match end).

---

## 4. Client Rollback Prediction, Reconciliation & Interpolation

```mermaid
sequenceDiagram
    participant C as Client (HeadBallScene + RollbackPredictor + SnapshotBuffer)
    participant S as Server (MatchRoom + NativeUdpServer / WebRtcUdpBridge)

    Note over C: Every 16.67ms (60 Hz)
    C->>C: stepLocalInput(seq=N) -> immediate local player + ball step
    C->>S: ACTION { actionId, type: KICK/JUMP_PRESS, viewTick } (on edges)
    C->>S: INPUT { seq: N, move, jump, clientTime, targetTick, viewTick }

    Note over S: Authoritative 60 Hz tick + Rapier step
    S-->>C: SNAPSHOT { tick, ackSeq: N, players, ball, phase, simTelemetry }

    Note over C: On Frame Render (PLAYING)
    C->>C: Coalesced RollbackPredictor.reconcile (once/frame, <= 48 ticks)
    C->>C: SnapshotBuffer interpolates remote opponent monotonically
```

- **NTP 4-Timestamp Clock Estimation & Network Profiles (`ClockSync.ts`, `telemetry.ts`):**
  - `ClockSync` uses NTP-style 4-timestamp exchanges (`T1` client send, `T2` server recv, `T3` server send, `T4` client recv) polled every `250 ms` with outlier filtering to compute `RTT`, `minRttMs`, `jitterMs`, `rttVarianceMs`, `clockOffsetMs`, and `offsetConfidence`.
  - `classifyNetworkProfile()` classifies live connections (`STABLE`, `MODERATE_LATENCY`, `HIGH_LATENCY`, `UNSTABLE`, `SEVERE`) from RTT, jitter, missing intervals, and buffer underruns, dynamically tuning extrapolation ceilings without letting clients alter server physics.
  - Fixed-step simulation catch-up supports up to `8` steps per render frame (`clampedDelta <= 120 ms`, clamping leftover debt on 8-step catch-up frames) so `15 FPS` clients maintain `1.0x` real-time speed while automatically shedding decorative trail/dust effects below `25 FPS`.
- **Hybrid Local/Ball Rollback + Buffered Remote Opponent Interpolation (`RollbackPredictor.ts`, `SnapshotBuffer.ts`):**
  - Runs the exact same `PhysicsWorld` (Rapier 2D WASM) locally at 60 Hz during `PLAYING` for **immediate local player movement and hybrid ball kick prediction** at frame 0, while **rendering the remote opponent from `SnapshotBuffer`** (interpolated between two authoritative snapshots with conservative extrapolation caps) so stale opponent `move` predictions never cause phantom collisions.
  - `HeadBallScene.onSnapshot()` pushes into `SnapshotBuffer` immediately for accurate arrival timestamps and coalesces reconciliation to **at most once per rendered `update()` frame** (before the fixed-step simulation loop, using `lastRenderAlpha`), preventing burst Rapier WASM CPU spikes and mid-frame interpolation resets; `> 60`-tick gaps reset the predictor cleanly.
  - During reconciliation, `RollbackPredictor` restores world state to `snapshot.tick`, discards inputs `<= ackSeq`, fast-forwards up to `MAX_ROLLBACK_REPLAY_TICKS = 48` unacknowledged local inputs while preserving the final `N-1 -> N` sub-tick trajectory for `renderAlpha` continuity, smooths residual deltas via exponential `visualOffsets` (decay rates `13` player / `12` ball, `4.8 m` ball snap threshold), and snaps cleanly on goal/kickoff resets while tracking `ballCorrectionDistance` and `replayDepth`.
  - Triggers local kick/jump audio & flash immediately on predicted local actions, sends redundant recent discrete actions (`recentActions` up to 3 sends) with continuous `INPUT` packets for packet-loss resilience, and suppresses duplicate server confirmations via `SoundSynthesizer.markEventHandled()`.
- **Interpolation & Extrapolation Telemetry (`SnapshotBuffer.ts`, `HeadBallScene.ts`):**
  - `SnapshotBuffer` samples using an adaptive RTT-, snapshot-interval-, and jitter-aware buffer (`28–220 ms`, `45 ms` base at 30 Hz) with monotonic `targetRenderTime` progression and gradual downward delay slewing (so jitter spikes never rewind or skip frames), velocity- and `dtSeconds`-scaled discontinuity thresholds (preventing false rubber-banding on fast shots/jumps), clamped `>220 ms` post-stall re-spacing, and conservative bounded extrapolation (`MAX_EXTRAPOLATION_MS = 150 ms` ceiling, `<= 95 ms` for players) while recording `underrunCount`, `missingIntervals`, and `maxExtrapCeilingHits`.
  - Queues discrete gameplay events (`BALL_KICKED`, `PLAYER_JUMPED`, `GOAL_SCORED`) until `SnapshotBuffer`'s interpolated `renderTick` reaches `event.tick` when using the non-rollback path.
- **Transport Adapter & Endpoint Resolution (`UdpTransportAdapter.ts`, `NetworkImpairment.ts`, `vite.config.ts`):**
  - All UI and game code talk only to the `GameTransport` interface (`TransportAdapter.ts`), keeping networking cleanly decoupled from UI/rendering.
  - `vite.config.ts` loads the root `.env` (and shell overrides) for `BACKEND_HOST` / `BACKEND_PUBLIC_HOST`, `BACKEND_PORT` (or `PORT`), `FRONTEND_HOST`, `FRONTEND_PORT` (or `VITE_PORT`), and `FRONTEND_PREVIEW_PORT` (or `VITE_PREVIEW_PORT`), configures `/api`, `/health`, and WebSocket `/ws` proxies, and exposes the resolved host/ports via `import.meta.env`.
  - `resolveEndpoints()` dynamically uses `window.location.origin` and `ws(s)://window.location.host` in production/HTTPS, routes dev/preview HTTP traffic to the configured `VITE_BACKEND_HOST` (or active `window.location.hostname`) and `VITE_BACKEND_PORT` (default `2567`), and automatically ignores loopback (`localhost` / `127.0.0.1`) `VITE_*` env values when accessed from a non-loopback host.
  - In dev mode (`import.meta.env.DEV`), the `F3` Debug Overlay exposes live `FPS`, `RTT`, `Server Tick`, `Snapshot Age`, `Reconcile Err`, `Tick Duration`, `Dropped Ticks`, and a **Network Impairment Simulator** (artificial latency, jitter, and snapshot drop percentage) to verify sync resilience.

---

## 5. Tunable Latency & Physics Parameters

| Setting | Location | Default | Effect |
|---|---|---|---|
| `TICK_RATE_HZ` | `.env` / `shared/src/constants.ts` | `60` | Server physics simulation frequency (Hz) |
| `SNAPSHOT_RATE_HZ` | `.env` / `shared/src/constants.ts` | `30` | Tick-aligned world state broadcast frequency (Hz) |
| `SNAPSHOT_INTERPOLATION_DELAY_MS` | `shared/src/constants.ts` | `45` ms | Base client render buffer (scales adaptively up to `220 ms` under high RTT/jitter) |
| `MAX_EXTRAPOLATION_MS` | `shared/src/constants.ts` | `150` ms | Upper bound on physics-aware forward prediction when a snapshot is late |
| `MAX_KICK_REWIND_MS` | `shared/src/constants.ts` | `180` ms | Bounded server kick lag-compensation window via `viewTick` |
| `MATCH_DURATION_MS` | `.env` / `shared/src/constants.ts` | `90000` ms | Regulation match time |
| `RECONNECT_GRACE_SECONDS` | `.env` / `shared/src/constants.ts` | `15` s | Grace window before an unexpected disconnect forfeits |
