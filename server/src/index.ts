import http from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { HEAD_BALL_ROOM_NAME } from '@headball/shared';
import { loadServerConfig, type ServerConfig } from './config.js';
import { logger } from './logger.js';
import { HeadBallRoom } from './rooms/HeadBallRoom.js';
import { roomRegistry } from './rooms/roomRegistry.js';
import { ensureRapierInitialized } from './simulation/PhysicsWorld.js';

export interface StartedServer {
  app: express.Express;
  httpServer: http.Server;
  gameServer: Server;
  host: string;
  connectHost: string;
  port: number;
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
          .map((item) => item.trim())
          .filter(Boolean);

  app.use(
    cors((req, callback) => {
      const requestOrigin = req.headers.origin;
      const forwardedHost = req.headers['x-forwarded-host'];
      const hostHeader =
        (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || req.headers.host;

      let isSameHost = false;
      if (requestOrigin && hostHeader) {
        try {
          isSameHost = new URL(requestOrigin).host === hostHeader;
        } catch {
          isSameHost = false;
        }
      }

      const allow =
        !requestOrigin ||
        !allowedOrigins ||
        isSameHost ||
        allowedOrigins.includes(requestOrigin);

      callback(null, {
        origin: allow,
        credentials: true,
      });
    })
  );
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      activeRooms: roomRegistry.size(),
      tickRateHz: config.tickRateHz,
      snapshotRateHz: config.snapshotRateHz,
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
        req.path.startsWith('/matchmake') ||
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

  const gameServer = new Server({
    transport: new WebSocketTransport({
      server: httpServer,
      perMessageDeflate: false,
    }),
  });

  gameServer.define(HEAD_BALL_ROOM_NAME, HeadBallRoom, {
    configOverrides: config,
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(config.port, config.host, () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const actualHost = typeof addr === 'object' && addr && addr.address ? addr.address : config.host;
  const connectHost =
    actualHost === '0.0.0.0' || actualHost === '::' || actualHost === '::1'
      ? process.env.BACKEND_PUBLIC_HOST || '127.0.0.1'
      : actualHost;

  logger.info('Server', 'Head Ball backend server listening', {
    backendHost: actualHost,
    backendPort: actualPort,
    tickRateHz: config.tickRateHz,
    snapshotRateHz: config.snapshotRateHz,
  });

  return {
    app,
    httpServer,
    gameServer,
    host: actualHost,
    connectHost,
    port: actualPort,
    close: async () => {
      await gameServer.gracefullyShutdown(false);
    },
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  startHeadBallServer()
    .then((started) => {
      const shutdown = (signal: string) => {
        logger.info('Server', `Received ${signal}, shutting down gracefully`);
        started
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.once('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((err) => {
      logger.error('Server', 'Fatal startup error', {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    });
}
