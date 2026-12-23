import http from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { loadServerConfig, type ServerConfig } from './config.js';
import { logger } from './logger.js';
import { NativeUdpServer } from './network/NativeUdpServer.js';
import { WebRtcUdpBridge } from './network/WebRtcUdpBridge.js';
import { RoomManager } from './rooms/RoomManager.js';
import { roomRegistry } from './rooms/roomRegistry.js';
import { ensureRapierInitialized } from './simulation/PhysicsWorld.js';

function extractHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    return endBracket > 0 ? trimmed.slice(1, endBracket) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function isOriginAllowed(
  requestOrigin: string | undefined,
  hostHeader: string | undefined,
  allowedOrigins: string[] | null
): boolean {
  if (!requestOrigin || !allowedOrigins) {
    return true;
  }

  const normalizedOrigin = requestOrigin.replace(/\/+$/, '').toLowerCase();
  if (allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  try {
    const parsedOrigin = new URL(requestOrigin);
    if (allowedOrigins.includes(parsedOrigin.hostname.toLowerCase())) {
      return true;
    }
    if (hostHeader) {
      const reqHostname = extractHostname(hostHeader);
      if (parsedOrigin.hostname.toLowerCase() === reqHostname) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

export interface StartedServer {
  app: express.Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  udpServer: NativeUdpServer;
  webrtcBridge: WebRtcUdpBridge;
  roomManager: RoomManager;
  host: string;
  connectHost: string;
  port: number;
  udpPort: number;
  close: () => Promise<void>;
}

export async function startHeadBallServer(
  overrides: Partial<ServerConfig> = {}
): Promise<StartedServer> {
  const config = loadServerConfig(overrides);
  await ensureRapierInitialized();

  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins =
    config.clientOrigin === '*'
      ? null
      : config.clientOrigin
          .split(',')
          .map((item) => item.trim().replace(/\/+$/, '').toLowerCase())
          .filter(Boolean);

  const checkRequestOrigin = (req: {
    headers: http.IncomingHttpHeaders;
  }): { allow: boolean; origin?: string } => {
    const rawOrigin = req.headers.origin;
    const requestOrigin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    const forwardedHost = req.headers['x-forwarded-host'];
    const rawHost =
      (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || req.headers.host;
    const hostHeader = Array.isArray(rawHost) ? rawHost[0] : rawHost;
    return {
      allow: isOriginAllowed(requestOrigin, hostHeader, allowedOrigins),
      origin: requestOrigin,
    };
  };

  // Support Chrome Private Network Access (PNA) preflights when frontend accesses a LAN IP backend
  app.use((req, res, next) => {
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    next();
  });

  const corsMiddleware = cors((req, callback) => {
    const { allow } = checkRequestOrigin(req);
    callback(null, {
      origin: allow,
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: [
        'Origin',
        'X-Requested-With',
        'Content-Type',
        'Accept',
        'Authorization',
        'Cache-Control',
        'Pragma',
      ],
    });
  });

  app.use(corsMiddleware);
  app.options('*', corsMiddleware);
  app.use(express.json());

  const udpServer = new NativeUdpServer();
  const actualUdpPort = await udpServer.bind(config.udpHost, config.udpPort);
  const webrtcBridge = new WebRtcUdpBridge(config.iceServers);
  const roomManager = new RoomManager(config, udpServer, webrtcBridge);

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      transport: 'udp+webrtc',
      activeRooms: roomRegistry.size(),
      tickRateHz: config.tickRateHz,
      snapshotRateHz: config.snapshotRateHz,
      udpHost: config.udpHost,
      udpPort: actualUdpPort,
      matchDurationMs: config.matchDurationMs,
      reconnectGraceSeconds: config.reconnectGraceSeconds,
    });
  });

  app.get('/api/rooms/:code', (req, res) => {
    const resolved = roomRegistry.resolve(req.params.code);
    if (!resolved.ok) {
      res.status(resolved.status).json({
        code: resolved.code,
        message: resolved.message,
      });
      return;
    }

    res.json({
      roomId: resolved.entry.roomId,
      roomCode: resolved.entry.roomCode,
    });
  });

  // Serve built client static files in production if present
  const clientDistDir = path.resolve(
    fileURLToPath(new URL('../../client/dist', import.meta.url))
  );
  if (existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get('*', (req, res, next) => {
      if (
        req.path.startsWith('/api') ||
        req.path.startsWith('/ws') ||
        req.path === '/health'
      ) {
        next();
        return;
      }
      res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  httpServer.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    perMessageDeflate: false,
    verifyClient: (info, callback) => {
      const { allow } = checkRequestOrigin(info.req);
      callback(allow, allow ? undefined : 403, allow ? undefined : 'Origin not allowed');
    },
  });

  wss.on('connection', (ws) => {
    roomManager.handleWsConnection(ws);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    httpServer.once('error', onError);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', onError);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const connectHost =
    config.host === '0.0.0.0' || config.host === '::' || config.host === '[::]'
      ? '127.0.0.1'
      : config.host;

  logger.info('Server', 'Head Ball UDP/WebRTC server listening', {
    backendHost: config.host,
    backendPort: actualPort,
    udpHost: config.udpHost,
    udpPort: actualUdpPort,
    tickRateHz: config.tickRateHz,
    snapshotRateHz: config.snapshotRateHz,
  });

  return {
    app,
    httpServer,
    wss,
    udpServer,
    webrtcBridge,
    roomManager,
    host: config.host,
    connectHost,
    port: actualPort,
    udpPort: actualUdpPort,
    close: async () => {
      await roomManager.disposeAll();
      await webrtcBridge.closeAll();
      await udpServer.close();
      for (const wsClient of wss.clients) {
        wsClient.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  startHeadBallServer()
    .then((started) => {
      let shuttingDown = false;
      const shutdown = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('Server', `Received ${signal}, shutting down cleanly`);
        await started.close();
        process.exit(0);
      };
      process.once('SIGTERM', () => {
        void shutdown('SIGTERM');
      });
      process.once('SIGINT', () => {
        void shutdown('SIGINT');
      });
    })
    .catch((err) => {
      logger.error('Server', 'Failed to start server', {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    });
}
