# Head Ball Arena — Real-Time 1v1 Multiplayer

A real-time, server-authoritative 2D 1v1 Head Ball football game built with **TypeScript**, **Phaser 3**, **Colyseus**, and **Rapier 2D**.

## Architecture

- **`shared/` (`@headball/shared`)**: Protocol types, physics/arena constants, unambiguous 6-character room code utilities, input validation, and shared deterministic player kinematics (`stepPlayerKinematics`) used by both the authoritative server and client-side prediction.
- **`server/` (`@headball/server`)**: Express + Colyseus WebSocket server running an isolated Rapier 2D world per match at a fixed **60 Hz** simulation tick with bounded catch-up, **30 Hz** configurable snapshot broadcasting, goal sensor detection, reconnect grace window, and room code lifecycle management.
- **`client/` (`@headball/client`)**: React + Vite UI shell (Home, Lobby, HUD, Touch Controls, Debug Overlay, Dev Network Impairment Simulator) paired with a Phaser 3 renderer, input predictor/reconciler, snapshot interpolation buffer, and deduplicated Web Audio synthesizer.

## Prerequisites

- **Node.js 20+ LTS** (verified on Node v24.22.1)
- **npm 10+** (verified on npm 11.19.1)

## Install & Run Locally

```bash
npm install
npm run build:shared
npm run dev
```

This starts:
- Colyseus + HTTP server on `http://localhost:2567`
- Vite dev client on `http://localhost:5173`

### Playing with Two Browser Tabs (Localhost)

1. Open `http://localhost:5173` in **Tab 1**. Enter a nickname and click **Create Room**.
2. Copy the 6-character room code displayed in the Lobby.
3. Open `http://localhost:5173` in **Tab 2** (session tokens are isolated per tab via `sessionStorage`).
4. Paste the 6-character room code in **Join Match** and click **Join Room**.
5. Click **Ready Up** in both tabs. After the 3-second countdown, play!

### Controls

- **Move:** `A` / `D` or `←` / `→`
- **Jump:** `W` / `↑` / `Space`
- **Kick:** `K` (or `J`)
- **Debug Overlay (FPS, RTT, Tick, Snapshot Age, Reconcile Error + Dev Network Impairment):** `F3` or **Debug** button
- **Mobile:** On-screen Left / Right / Jump / Kick touch buttons (auto-enabled on touch devices or toggled via the **Touch** HUD button)

## LAN Play (Two Devices on the Same Wi-Fi)

> **Important:** `localhost` on a phone or second laptop always refers to *that device itself*, not your host computer.

1. Find your host machine's LAN IP address (e.g. `192.168.1.42`).
2. Start the server and Vite dev client with LAN access enabled (`vite` already passes `host: true`, and the server binds `0.0.0.0:2567`).
3. On the second device / phone browser, open:
   ```text
   http://192.168.1.42:5173
   ```
   The client automatically routes WebSocket and HTTP API calls to `window.location.hostname:2567` in dev mode. Alternatively, set `VITE_SERVER_URL=http://192.168.1.42:2567` and `VITE_WS_URL=ws://192.168.1.42:2567` in `.env` before building.

## Testing, Typechecking & Load Test

```bash
# Typecheck all workspaces
npm run typecheck

# Run unit + Colyseus multiplayer integration tests
npm test

# Build shared, server, and client production bundles
npm run build

# Run multi-room load test (default: 10 rooms / 20 concurrent clients)
npm run loadtest
```

## Production Deployment & WebSocket Proxy Notes

Build and run the single production server (serves both Colyseus WebSockets and `client/dist`):

```bash
npm run build
npm start
```

Or via Docker:

```bash
docker compose up --build
```

When deploying behind **Nginx** or **Caddy**, ensure WebSocket upgrade headers are forwarded to port `2567` with sufficient read timeouts:

```nginx
location / {
    proxy_pass http://127.0.0.1:2567;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
}
```
