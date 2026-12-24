# Head Ball Arena — Real-Time 1v1 Multiplayer

A real-time, server-authoritative 2D 1v1 Head Ball football game built with **TypeScript**, **Phaser 3**, **Native UDP (`node:dgram`) + WebRTC Unreliable DataChannels**, and **Rapier 2D**.

## Architecture

- **`shared/` (`@headball/shared`)**: Protocol types (`UdpWirePacket`, `ControlClientMessage`, `ControlServerMessage`), binary UDP datagram codec (`udpCodec.ts`), network profile telemetry (`telemetry.ts`), physics/arena constants, room code utilities, input/action validation, and shared deterministic kinematics + `PhysicsWorld` (Rapier 2D WASM).
- **`server/` (`@headball/server`)**: Express + WebSocket `/ws` signaling server paired with a **Native `node:dgram` UDP server (`NativeUdpServer`)** and **`werift` WebRTC unreliable UDP bridge (`WebRtcUdpBridge`)**, running isolated 60 Hz `MatchRoom` simulations with **30 Hz** UDP snapshots, bounded debt catch-up, fair kick lag compensation, reconnect grace windows, and `NativeUdpClient` test/loadtest tooling.
- **`client/` (`@headball/client`)**: Responsive React + Vite UI shell (Home, Lobby with QR Invite, QR Scanner Modal, Horizontal Small-Screen Match Mode, HUD, Multi-Touch Controls, Debug Overlay, Dev Network Impairment Simulator) paired with a Phaser 3 renderer, local input prediction + reconciliation, snapshot interpolation buffer, and Web Audio synthesizer.

## Prerequisites

- **Node.js 20+ LTS** (verified on Node v24.22.1)
- **npm 10+** (verified on npm 11.19.1)

## Install & Run Locally

```bash
npm install
npm run build:shared
npm run dev
```

This starts (using `BACKEND_HOST`, `BACKEND_PORT`, `UDP_HOST`, `UDP_PORT`, `FRONTEND_HOST`, `FRONTEND_PORT` from root `.env` or your shell environment):
- **Backend** (HTTP + `/ws` signaling + WebRTC UDP bridge) on `http://<BACKEND_HOST>:<BACKEND_PORT>` (default `0.0.0.0:2567`) and native `dgram` UDP on `<UDP_HOST>:<UDP_PORT>` (default `2568`)
- **Frontend** (Vite dev server) on `http://<FRONTEND_HOST>:<FRONTEND_PORT>` (default `0.0.0.0:5173`)

You can pass custom IPs and ports directly via `.env` or command line:
```bash
BACKEND_HOST=192.168.1.42 BACKEND_PORT=3001 FRONTEND_HOST=192.168.1.42 FRONTEND_PORT=5180 npm run dev
```

### Playing with Two Browser Tabs or Devices

1. Open the app in **Tab / Device 1**, enter a nickname, and click **Create Room**.
2. Share the **QR code**, **Invite Link** (`Copy Link`), or 6-character **Room Code** displayed in the Lobby.
3. On **Tab / Device 2**, join via any of:
   - Scanning the Lobby QR code with your phone camera (opens `/?room=<CODE>` with a one-tap **Join Now** invite banner),
   - Clicking **Scan QR Code** in **Join Match** (live camera scanner or **Upload QR Image** fallback), or
   - Entering the 6-character room code manually and clicking **Join Room**.
4. Click **Ready Up** in both clients. After the 3-second countdown, play!

### Controls & Cross-Device Support

- **Move:** `A` / `D` or `←` / `→`
- **Jump:** `W` / `↑`
- **Kick:** `Space` / `K` / `J`
- **Debug & Tuning Overlay (FPS, Tick Rate, Snapshot Rate, RTT, Interp Delay + Dev Network Impairment):** `F3` or **Debug** button
- **Practice Mode (Offline vs AI Bot):** Choose **Messi #10** or **Ronaldo #7** and **Easy / Medium / Hard** bot difficulty right on the Home screen.
- **Mobile & Tablet Touch Controls:** Ergonomic multi-touch D-pad (supports thumb sliding) + `JUMP` / `KICK` buttons (auto-enabled on touch devices and small portrait screens, or toggled via the **Touch** HUD button).
- **Small-Screen Horizontal Mode:** Portrait screens `<= 768px` wide automatically switch the match view into a full-screen horizontal layout (`Upright` / `Horiz` HUD toggle) with safe-area padding and fullscreen support (`Full` / `Exit`).

## LAN Play (Two Devices on the Same Wi-Fi)

> **Important:** `localhost` on a phone or second laptop always refers to *that device itself*, not your host computer.

1. Find your host machine's LAN IP address (e.g. `192.168.1.42`).
2. Start the server and Vite dev client (by default both bind `0.0.0.0`, or set `BACKEND_HOST=192.168.1.42` / `BACKEND_PUBLIC_HOST=192.168.1.42` and `FRONTEND_HOST=192.168.1.42` in `.env`).
3. On the second device / phone browser, open:
   ```text
   http://192.168.1.42:5173   # replace 5173 with your FRONTEND_PORT if customized
   ```
   The client automatically routes WebSocket and HTTP API calls to `BACKEND_HOST` / `BACKEND_PUBLIC_HOST` (or `window.location.hostname` when `BACKEND_HOST=0.0.0.0`) on `<BACKEND_PORT>`. Alternatively, set `VITE_SERVER_URL=http://192.168.1.42:<BACKEND_PORT>` and `VITE_WS_URL=ws://192.168.1.42:<BACKEND_PORT>` in `.env` before building.

## Testing, Typechecking & Load Test

```bash
# Build shared, server, and client production bundles
npm run build

# Typecheck all workspaces
npm run typecheck

# Run unit + Native UDP / WebRTC multiplayer integration tests
npm test

# Run multi-room load test over native node:dgram UDP (default: 10 rooms / 20 clients)
npm run loadtest
```

## Production Deployment & Hosting (No `localhost` Required)

Build and run the single production server (serves HTTP/WS signaling, WebRTC UDP bridge, native `dgram` UDP port, and `client/dist`):

```bash
npm run build
npm start
```

Or via Docker:

```bash
docker compose up --build
```

### Environment & Origin Resolution

- **Single-server hosting (recommended):** Leave `VITE_SERVER_URL` and `VITE_WS_URL` unset (empty), and set `CLIENT_ORIGIN=*` (or your domain, e.g. `https://headball.example.com`). The client automatically resolves `http(s)` and `ws(s)` endpoints from `window.location.origin` and `window.location.host` (and ignores any leftover `localhost` env values when accessed from a non-loopback host).
- **Split frontend/backend hosting:** Set `VITE_SERVER_URL=https://api.example.com` (and optionally `VITE_WS_URL=wss://api.example.com`) when building the client, and set `CLIENT_ORIGIN=https://game.example.com` (comma-separated for multiple origins) on the server.

When deploying behind **Nginx** or **Caddy**, ensure WebSocket upgrade and proxy headers are forwarded to the server port (`2567` by default):

```nginx
location / {
    proxy_pass http://127.0.0.1:2567;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;
}
```
